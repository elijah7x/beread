import { create } from 'zustand';
import type {
  ColorMode,
  DiskChangeEvent,
  ExternalFileEntry,
  GitStatusInfo,
  GitSyncResult,
  InPageFindState,
  PageWidth,
  PendingScrollTarget,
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
  if (!path) return undefined;
  return tabEditorViewStateByPath.get(path);
}

export function setTabEditorViewState(
  path: string,
  viewState: { scrollTop: number; selectionAnchor: number; selectionHead: number }
): void {
  if (!path) return;
  tabEditorViewStateByPath.set(path, {
    scrollTop: viewState.scrollTop,
    selectionAnchor: viewState.selectionAnchor,
    selectionHead: viewState.selectionHead,
  });
}

export function clearTabEditorViewState(path: string): void {
  if (!path) return;
  tabEditorViewStateByPath.delete(path);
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
    if (viewportSamplersByPane.get(pane) === sampler) {
      viewportSamplersByPane.delete(pane);
    }
  };
}

export function markViewportPaneInteracted(pane: ViewportSamplerPane): void {
  lastInteractedViewportPane = pane;
}

function sampleActiveViewportForPath(
  activePath: string
): ModeSwitchViewportAnchor | null {
  if (!activePath || viewportSamplersByPane.size === 0) {
    return null;
  }

  const tryPane = (
    pane: ViewportSamplerPane
  ): ModeSwitchViewportAnchor | null => {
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

  if (
    lastInteractedViewportPane &&
    viewportSamplersByPane.has(lastInteractedViewportPane)
  ) {
    const preferred = tryPane(lastInteractedViewportPane);
    if (preferred) return preferred;
  }

  let fallbackAtTop: ModeSwitchViewportAnchor | null = null;
  for (const pane of ['reading', 'live-preview', 'source'] as const) {
    const candidate = tryPane(pane);
    if (!candidate) continue;
    if (!candidate.atTop) {
      return candidate;
    }
    if (!fallbackAtTop) {
      fallbackAtTop = candidate;
    }
  }
  return fallbackAtTop;
}

export function peekModeSwitchViewportAnchor(
  path: string
): ModeSwitchViewportAnchor | null {
  if (
    !path ||
    !modeSwitchViewportAnchor ||
    modeSwitchViewportAnchor.path !== path
  ) {
    return null;
  }
  return modeSwitchViewportAnchor;
}

export function consumeModeSwitchViewportAnchor(
  path: string
): ModeSwitchViewportAnchor | null {
  if (
    !path ||
    !modeSwitchViewportAnchor ||
    modeSwitchViewportAnchor.path !== path
  ) {
    return null;
  }
  const anchor = modeSwitchViewportAnchor;
  modeSwitchViewportAnchor = null;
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

function storeReplacedTabHistory(
  path: string,
  snapshot: ReplacedTabHistorySnapshot
): void {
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
    if (oldestKey !== undefined) {
      replacedTabHistoryByPath.delete(oldestKey);
    }
  }
  replacedTabHistoryByPath.set(path, snapshot);
}

function touchTabAccess(path: string | null | undefined): void {
  if (!path) return;
  tabAccessSeq += 1;
  tabAccessOrder.set(path, tabAccessSeq);
}

function evictExcessCleanBackgroundTabs(
  tabDocs: Record<string, TabDocumentState>,
  activePath: string | null,
  pinnedTabs: readonly string[] = []
): Record<string, TabDocumentState> {
  const pinnedSet = new Set(pinnedTabs);
  const cleanLoadedBg: Array<{ path: string; lastUsed: number }> = [];
  for (const [path, tab] of Object.entries(tabDocs)) {
    if (
      path === activePath ||
      pinnedSet.has(path) ||
      !tab.loaded ||
      tab.isDirty ||
      tab.externalConflict !== null
    ) {
      continue;
    }
    cleanLoadedBg.push({
      path,
      lastUsed: tabAccessOrder.get(path) ?? 0,
    });
  }
  if (cleanLoadedBg.length <= MAX_LOADED_CLEAN_BACKGROUND_TABS) {
    return tabDocs;
  }
  cleanLoadedBg.sort((a, b) => a.lastUsed - b.lastUsed);
  const evictCount = cleanLoadedBg.length - MAX_LOADED_CLEAN_BACKGROUND_TABS;
  const nextTabDocs: Record<string, TabDocumentState> = { ...tabDocs };
  for (let i = 0; i < evictCount; i += 1) {
    const evictPath = cleanLoadedBg[i].path;
    const prevTab = tabDocs[evictPath];
    nextTabDocs[evictPath] = {
      ...createUnloadedTabDoc(evictPath),
      undoStack: prevTab?.undoStack ?? [],
      redoStack: prevTab?.redoStack ?? [],
      ...(prevTab?.pageWidth !== undefined
        ? { pageWidth: prevTab.pageWidth }
        : {}),
      ...(prevTab?.viewMode !== undefined
        ? { viewMode: prevTab.viewMode }
        : {}),
    };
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

function pushUndoEntry(
  stack: UndoTransaction[],
  tx: UndoTransaction
): UndoTransaction[] {
  if (stack.length >= MAX_UNDO_STACK_SIZE) {
    return [...stack.slice(stack.length - MAX_UNDO_STACK_SIZE + 1), tx];
  }
  return [...stack, tx];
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

export function registerBeforeVaultSwitchHook(
  fn: BeforeVaultSwitchHook
): () => void {
  beforeVaultSwitchHooks.add(fn);
  return () => {
    beforeVaultSwitchHooks.delete(fn);
  };
}

export function registerBeforeVaultLeaveGuard(
  fn: BeforeVaultLeaveGuard
): () => void {
  beforeVaultLeaveGuards.add(fn);
  return () => {
    beforeVaultLeaveGuards.delete(fn);
  };
}

export function registerEntryPathChangedHook(
  fn: EntryPathChangedHook
): () => void {
  entryPathChangedHooks.add(fn);
  return () => {
    entryPathChangedHooks.delete(fn);
  };
}

export function registerBeforeEntryRenameHook(
  fn: BeforeEntryRenameHook
): () => void {
  beforeEntryRenameHooks.add(fn);
  return () => {
    beforeEntryRenameHooks.delete(fn);
  };
}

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

function parseVaultSessions(
  value: unknown
): Record<string, VaultSessionSnapshot> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, VaultSessionSnapshot> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const openTabs = parseUniqueNonEmptyStrings(obj.openTabs) ?? [];
    const openSet = new Set(openTabs);
    const pinnedTabs = (parseUniqueNonEmptyStrings(obj.pinnedTabs) ?? []).filter(
      (p) => openSet.has(p)
    );
    const normalizedOpen = normalizeTabOrder(openTabs, pinnedTabs);
    const activePath =
      typeof obj.activePath === 'string' && obj.activePath.length > 0
        ? obj.activePath
        : null;
    const lastOpenedAt =
      typeof obj.lastOpenedAt === 'number' && Number.isFinite(obj.lastOpenedAt)
        ? obj.lastOpenedAt
        : 0;
    result[key] = {
      activePath,
      openTabs: normalizedOpen,
      pinnedTabs,
      lastOpenedAt,
    };
  }
  return pruneVaultSessions(result);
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
  pinnedTabs: string[]
): string[] {
  const pinnedSet = new Set(pinnedTabs);
  const seen = new Set<string>();
  const pinned: string[] = [];
  const unpinned: string[] = [];

  for (const path of openTabs) {
    if (!path || seen.has(path)) continue;
    seen.add(path);
    if (pinnedSet.has(path)) {
      pinned.push(path);
    } else {
      unpinned.push(path);
    }
  }

  return [...pinned, ...unpinned];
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

function normalizeVaultKey(path: string): string {
  const trimmed = path.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return trimmed || path.trim();
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path.trim());
}

function isPathInsideVault(path: string, vaultPath: string): boolean {
  const normVault = normalizeVaultKey(vaultPath);
  const normPath = path.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normVault || !normPath) return false;
  if (!normPath.startsWith('/')) return true;
  return normPath === normVault || normPath.startsWith(`${normVault}/`);
}

function pruneFileViewModes(
  map: Record<string, ViewMode>
): Record<string, ViewMode> {
  const entries = Object.entries(map);
  if (entries.length <= MAX_FILE_VIEW_MODES) {
    return map;
  }
  return Object.fromEntries(entries.slice(entries.length - MAX_FILE_VIEW_MODES));
}

function setFileViewModeEntry(
  map: Record<string, ViewMode>,
  path: string,
  mode: ViewMode
): Record<string, ViewMode> {
  const next: Record<string, ViewMode> = {};
  for (const [k, v] of Object.entries(map)) {
    if (k !== path) {
      next[k] = v;
    }
  }
  next[path] = mode;
  return pruneFileViewModes(next);
}

function parseFileViewModes(
  value: unknown
): Record<string, ViewMode> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, ViewMode> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key && isViewMode(raw)) {
      result[key] = raw;
    }
  }
  return pruneFileViewModes(result);
}

function parseVaultSyncConfigs(
  value: unknown
): Record<string, VaultSyncConfig> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, VaultSyncConfig> = {};
  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    const key = normalizeVaultKey(rawKey);
    if (!key || !rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
      continue;
    }
    const obj = rawVal as Record<string, unknown>;
    if (!isVaultSyncMode(obj.mode) || obj.mode === 's3') {
      continue;
    }
    result[key] = {
      mode: obj.mode,
      ...(typeof obj.autoCommitMessage === 'string' && obj.autoCommitMessage.length > 0
        ? { autoCommitMessage: obj.autoCommitMessage }
        : {}),
    };
  }
  return result;
}

function resolvePageViewMode(
  targetPath: string | null,
  tab: TabDocumentState | undefined,
  fileViewModes: Record<string, ViewMode>,
  fallback?: ViewMode
): ViewMode {
  if (!targetPath) return 'read';
  return tab?.viewMode ?? fileViewModes[targetPath] ?? fallback ?? 'read';
}

function isTreeSortOrder(v: unknown): v is TreeSortOrder {
  return v === 'name-asc' || v === 'name-desc' || v === 'modified-desc';
}

function loadPrefs(): PersistedPrefs {
  if (typeof window === 'undefined' || !window.localStorage) {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const prefs: PersistedPrefs = {};
    if (typeof parsed.vaultPath === 'string') prefs.vaultPath = parsed.vaultPath;
    if (typeof parsed.activePath === 'string' || parsed.activePath === null) {
      prefs.activePath = parsed.activePath;
    }
    const openTabs = parseUniqueNonEmptyStrings(parsed.openTabs);
    if (openTabs !== undefined) {
      prefs.openTabs = openTabs;
    }
    const pinnedTabs = parseUniqueNonEmptyStrings(parsed.pinnedTabs);
    if (pinnedTabs !== undefined) {
      prefs.pinnedTabs = pinnedTabs;
    }
    // Legacy themePreset field is intentionally ignored.
    if (isColorMode(parsed.colorMode)) prefs.colorMode = parsed.colorMode;
    if (isPageWidth(parsed.pageWidth)) prefs.pageWidth = parsed.pageWidth;
    if (typeof parsed.leftSidebarOpen === 'boolean') {
      prefs.leftSidebarOpen = parsed.leftSidebarOpen;
    }
    if (typeof parsed.sidebarWidth === 'number' && Number.isFinite(parsed.sidebarWidth)) {
      prefs.sidebarWidth = clampSidebarWidth(parsed.sidebarWidth);
    }
    if (typeof parsed.panelOpacity === 'number' && Number.isFinite(parsed.panelOpacity)) {
      prefs.panelOpacity = clampPanelOpacity(parsed.panelOpacity);
    }
    if (typeof parsed.topBarAutoHide === 'boolean') {
      prefs.topBarAutoHide = parsed.topBarAutoHide;
    }
    if (isTreeSortOrder(parsed.treeSortOrder)) {
      prefs.treeSortOrder = parsed.treeSortOrder;
    }
    // Legacy rightSidebarOpen field is intentionally ignored.
    const recentPaths = parseUniqueNonEmptyStrings(parsed.recentPaths);
    if (recentPaths !== undefined) {
      prefs.recentPaths = recentPaths.slice(0, MAX_RECENT_PATHS);
    }
    const pinnedVaults = parseUniqueNonEmptyStrings(parsed.pinnedVaults);
    if (pinnedVaults !== undefined) {
      prefs.pinnedVaults = pinnedVaults.slice(0, MAX_PINNED_VAULTS);
    }
    const vaultSessions = parseVaultSessions(parsed.vaultSessions);
    if (vaultSessions !== undefined) {
      prefs.vaultSessions = vaultSessions;
    }
    const fileViewModes = parseFileViewModes(parsed.fileViewModes);
    if (fileViewModes !== undefined) {
      prefs.fileViewModes = fileViewModes;
    }
    const vaultSyncConfigs = parseVaultSyncConfigs(parsed.vaultSyncConfigs);
    if (vaultSyncConfigs !== undefined) {
      prefs.vaultSyncConfigs = vaultSyncConfigs;
    }
    const scratchFiles = parseUniqueNonEmptyStrings(parsed.scratchFiles);
    if (scratchFiles !== undefined) {
      prefs.scratchFiles = scratchFiles.filter((p) => isMarkdownPath(p));
    }
    return prefs;
  } catch {
    return {};
  }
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
}

const PREFS_SAVE_DEBOUNCE_MS = 150;
let prefsSaveTimer: ReturnType<typeof setTimeout> | null = null;
let prefsSavePending = false;
let prefsStateReader: (() => PrefsStateSnapshot) | null = null;
let prefsFlushListenersRegistered = false;

function writePrefsNow(state: PrefsStateSnapshot): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    const nextSessions: Record<string, VaultSessionSnapshot> = {
      ...state.vaultSessions,
    };
    if (state.vaultPath) {
      const existing = nextSessions[state.vaultPath];
      nextSessions[state.vaultPath] = {
        activePath: state.activePath,
        openTabs: state.openTabs,
        pinnedTabs: state.pinnedTabs,
        lastOpenedAt: existing?.lastOpenedAt ?? Date.now(),
      };
    }
    const payload: PersistedPrefs = {
      vaultPath: state.vaultPath,
      activePath: state.activePath,
      openTabs: state.openTabs,
      pinnedTabs: state.pinnedTabs,
      colorMode: state.colorMode,
      pageWidth: state.pageWidth,
      leftSidebarOpen: state.leftSidebarOpen,
      sidebarWidth: state.sidebarWidth,
      panelOpacity: state.panelOpacity,
      topBarAutoHide: state.topBarAutoHide,
      treeSortOrder: state.treeSortOrder,
      recentPaths: state.recentPaths,
      pinnedVaults: state.pinnedVaults,
      vaultSessions: pruneVaultSessions(nextSessions),
      fileViewModes: pruneFileViewModes(state.fileViewModes),
      vaultSyncConfigs: state.vaultSyncConfigs,
      scratchFiles: state.scratchFiles,
    };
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
  const latestState = prefsStateReader
    ? prefsStateReader()
    : useVaultStore.getState();
  writePrefsNow(latestState);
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
  prefsSaveTimer = setTimeout(() => {
    prefsSaveTimer = null;
    if (!prefsSavePending) {
      return;
    }
    prefsSavePending = false;
    const latestState = prefsStateReader
      ? prefsStateReader()
      : useVaultStore.getState();
    writePrefsNow(latestState);
  }, PREFS_SAVE_DEBOUNCE_MS);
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

export function clearLocalTreeMutationsForTest(): void {
  recentLocalTreeMutations.clear();
  replacedTabHistoryByPath.clear();
  clearModeSwitchViewportAnchor();
  hasDrainedPendingOpenedFiles = false;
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
  const evAbs = ev.path ? ev.path.replace(/\/+$/, '') : '';
  const evRelAbs =
    ev.relPath && normalizedRoot
      ? `${normalizedRoot}/${ev.relPath.replace(/^\/+/, '')}`.replace(/\/+$/, '')
      : '';
  const mutationKind =
    findRecentLocalTreeMutation(evAbs, now) ??
    (evRelAbs && evRelAbs !== evAbs
      ? findRecentLocalTreeMutation(evRelAbs, now)
      : null);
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

export function syncDirtyTabMeta(
  prevDirtyTabPaths: string[],
  tabDocs: Record<string, TabDocumentState>
): { dirtyTabPaths: string[]; hasAnyDirtyTab: boolean } {
  const prev = prevDirtyTabPaths ?? [];
  const nextDirty: string[] = [];
  for (const [path, tab] of Object.entries(tabDocs)) {
    if (tab?.isDirty) {
      nextDirty.push(path);
    }
  }
  nextDirty.sort();
  if (
    nextDirty.length === prev.length &&
    nextDirty.every((p, idx) => p === prev[idx])
  ) {
    return {
      dirtyTabPaths: prev,
      hasAnyDirtyTab: prev.length > 0,
    };
  }
  return {
    dirtyTabPaths: nextDirty,
    hasAnyDirtyTab: nextDirty.length > 0,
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
  if (treeIndex.has(ev.path)) {
    return true;
  }
  if (ev.relPath) {
    const normalizedRel = ev.relPath.replace(/^\/+/, '');
    if (normalizedRoot && normalizedRel) {
      if (treeIndex.has(`${normalizedRoot}/${normalizedRel}`)) {
        return true;
      }
    }
  }
  return false;
}

function shouldRefreshTreeForEvents(
  events: DiskChangeEvent[],
  tree: TreeNode[],
  vaultPath: string
): boolean {
  const treeIndex = getTreeNodeIndex(tree);
  const normalizedRoot = vaultPath.replace(/\/+$/, '');
  const now = Date.now();
  return events.some((ev) => {
    if (ev.vaultRoot === SCRATCH_VAULT_ROOT) {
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

export function formatSurgicalPatchError(err: unknown): string {
  const { code, message, combined } = extractErrorCodeAndMessage(err);
  if (/CONFLICT/i.test(code) || /CONFLICT/i.test(combined)) {
    return '保存失败：文件已在外部被修改（CONFLICT），已保留你的输入以便重试';
  }
  if (
    /PATCH_MISMATCH/i.test(code) ||
    /PATCH_MISMATCH/i.test(combined) ||
    /Optimistic lock mismatch/i.test(combined)
  ) {
    return '保存失败：块内容与磁盘不一致（PATCH_MISMATCH），已保留你的输入以便重试';
  }
  if (
    /STALE_OFFSET/i.test(code) ||
    /STALE_OFFSET/i.test(combined) ||
    /Invalid byte range/i.test(combined)
  ) {
    return '保存失败：块位置已过期（STALE_OFFSET），已保留你的输入以便重试';
  }
  return `保存失败：${message || combined}`;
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
  fileViewModes: Record<string, ViewMode>;
  scratchFiles: string[];
  scratchFileEntries: Record<string, ExternalFileEntry>;
  sidebarWorkspaceMode: 'vault' | 'scratch';
  isVaultSwitcherOpen: boolean;
  isSwitchingVault: boolean;
  tree: TreeNode[];
  openTabs: string[];
  pinnedTabs: string[];
  tabDocs: Record<string, TabDocumentState>;
  dirtyTabPaths: string[];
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
  navHistory: string[];
  navIndex: number;
  focusMode: boolean;
  preFocusLeftSidebarOpen: boolean | null;
  pendingScrollTarget: PendingScrollTarget | null;
  inPageFind: InPageFindState;
  statusMessage: string | null;
  statusMessageSeq: number;
  fileRevisionSeq: number;

  initVault: (path?: string) => Promise<boolean>;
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
  closeUnpinnedTabs: () => Promise<void>;
  closeOtherTabs: (keepPath: string) => Promise<void>;
  togglePinTab: (path: string) => void;
  reorderTabs: (fromPath: string, toPath: string, placeAfter?: boolean) => void;
  activateTabByIndex: (index: number) => Promise<void>;
  cycleTab: (direction: 1 | -1) => Promise<void>;
  updateContentFromEditor: (nextContent: string) => void;
  updateTabContent: (targetPath: string, nextContent: string) => void;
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
  syncGit: (message?: string) => Promise<GitSyncResult>;
  setColorMode: (mode: ColorMode) => void;
  toggleColorMode: () => void;
  setPageWidth: (width: PageWidth) => void;
  setViewMode: (mode: ViewMode) => void;
  toggleLeftSidebar: () => void;
  setLeftSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setPanelOpacity: (opacity: number) => void;
  setTopBarAutoHide: (enabled: boolean) => void;
  setTreeSortOrder: (order: TreeSortOrder) => void;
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
      !('dirtyTabPaths' in patch)
    ) {
      const meta = syncDirtyTabMeta(state.dirtyTabPaths, patch.tabDocs);
      return {
        ...patch,
        dirtyTabPaths: meta.dirtyTabPaths,
        hasAnyDirtyTab: meta.hasAnyDirtyTab,
      };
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
    if (typeof partial === 'function') {
      if (replace) {
        return rawSet(
          (state) => applyDirtyTabMeta(state, partial(state)) as VaultState,
          true
        );
      }
      return rawSet((state) => applyDirtyTabMeta(state, partial(state)));
    }
    if (
      partial &&
      typeof partial === 'object' &&
      'tabDocs' in partial &&
      partial.tabDocs !== undefined &&
      !('dirtyTabPaths' in partial)
    ) {
      if (replace) {
        return rawSet(
          (state) => applyDirtyTabMeta(state, partial) as VaultState,
          true
        );
      }
      return rawSet((state) => applyDirtyTabMeta(state, partial));
    }
    if (replace) {
      return rawSet(partial as VaultState, true);
    }
    return rawSet(partial);
  }) as typeof rawSet;

  store.setState = set;
  prefsStateReader = get;

  let vaultInitSeq = 0;
  let selectFileSeq = 0;
  let navHistoryDepth = 0;
  let scrollTargetSeq = 0;
  let externalTreeRefreshInFlight: Promise<void> | null = null;
  const surgicalSaveQueueByPath = new Map<string, Promise<boolean>>();
  let externalTreeRefreshPendingVault: string | null = null;

  const enqueueFileWrite = async <T>(
    path: string,
    task: () => Promise<T>
  ): Promise<T> => {
    const prevInFlight = surgicalSaveQueueByPath.get(path);
    let result!: T;
    let caughtError: unknown;
    let hasError = false;

    const tail = (
      prevInFlight ? prevInFlight.catch(() => false) : Promise.resolve(true)
    ).then(async () => {
      try {
        result = await task();
        return result === false ? false : true;
      } catch (err) {
        caughtError = err;
        hasError = true;
        return false;
      }
    });

    surgicalSaveQueueByPath.set(path, tail);
    try {
      await tail;
      if (hasError) {
        throw caughtError;
      }
      return result;
    } finally {
      if (surgicalSaveQueueByPath.get(path) === tail) {
        surgicalSaveQueueByPath.delete(path);
      }
    }
  };

  const drainQueuedFileWrites = async (
    matches: (path: string) => boolean
  ): Promise<void> => {
    const awaited = new Set<Promise<boolean>>();
    for (;;) {
      const pending: Promise<boolean>[] = [];
      for (const [key, promise] of surgicalSaveQueueByPath.entries()) {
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
          if (get().vaultPath !== currentTarget) {
            break;
          }
          try {
            const nextTree = await bridge.listVaultTree(currentTarget);
            if (get().vaultPath === currentTarget) {
              set({ tree: nextTree });
            }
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

  const isTabCurrentlyDirty = (state: VaultState, path: string): boolean => {
    if (state.activePath === path) return state.isDirty;
    return Boolean(state.tabDocs[path]?.isDirty);
  };

  const saveTabIfDirty = async (
    path: string,
    options?: { recordUndo?: boolean }
  ): Promise<string | null> => {
    const recordUndo = Boolean(options?.recordUndo);
    await get().runBeforeFlushHooks(path);
    return enqueueFileWrite(path, async () => {
      const MAX_FLUSH_PASSES = 5;
      for (let pass = 0; pass < MAX_FLUSH_PASSES; pass += 1) {
        const state = get();
        const liveTab =
          state.activePath === path
            ? snapshotActiveTabDoc(state)
            : state.tabDocs[path];
        if (!liveTab?.isDirty) return null;
        const baseSavedContent = liveTab.savedContent;
        const contentToWrite = liveTab.content;
        const patch =
          recordUndo && baseSavedContent !== contentToWrite
            ? computeMinimalBytePatch(baseSavedContent, contentToWrite)
            : null;
        try {
          const result = await bridge.writeDocumentAtomic(
            path,
            contentToWrite,
            liveTab.sha256 || undefined
          );
          const tx: UndoTransaction | null = patch
            ? {
                id: `tx-autosave-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                filePath: path,
                startByte: patch.startByte,
                oldUtf8: patch.oldText,
                newUtf8: patch.newText,
                beforeHash: fingerprintContent(baseSavedContent),
                afterHash: fingerprintContent(contentToWrite),
                timestamp: Date.now(),
                label: '自动保存',
              }
            : null;
          set((current) => {
            if (current.activePath === path) {
              const stillDirty = current.content !== contentToWrite;
              const nextUndo = tx
                ? pushUndoEntry(current.undoStack, tx)
                : current.undoStack;
              const nextRedo = tx ? [] : current.redoStack;
              return {
                savedContent: contentToWrite,
                lastDiskContent: contentToWrite,
                sha256: result.sha256,
                isDirty: stillDirty,
                externalConflict: null,
                undoStack: nextUndo,
                redoStack: nextRedo,
                tabDocs: withSyncedActiveTab(current, {
                  savedContent: contentToWrite,
                  lastDiskContent: contentToWrite,
                  sha256: result.sha256,
                  isDirty: stillDirty,
                  externalConflict: null,
                  undoStack: nextUndo,
                  redoStack: nextRedo,
                }),
              };
            }
            const bgTab = current.tabDocs[path];
            if (!bgTab) return {};
            const stillDirty = bgTab.content !== contentToWrite;
            const nextUndo = tx
              ? pushUndoEntry(bgTab.undoStack, tx)
              : bgTab.undoStack;
            const nextRedo = tx ? [] : bgTab.redoStack;
            return {
              tabDocs: {
                ...current.tabDocs,
                [path]: {
                  ...bgTab,
                  savedContent: contentToWrite,
                  lastDiskContent: contentToWrite,
                  sha256: result.sha256,
                  isDirty: stillDirty,
                  externalConflict: null,
                  undoStack: nextUndo,
                  redoStack: nextRedo,
                },
              },
            };
          });
          if (!isTabCurrentlyDirty(get(), path)) {
            return null;
          }
        } catch (err) {
          return extractErrorCodeAndMessage(err).combined;
        }
      }
      return isTabCurrentlyDirty(get(), path)
        ? 'Tab was modified continuously while saving'
        : null;
    });
  };

  const runSaveDocumentSurgicalLocked = async (
    originPath: string,
    options?: { recordUndo?: boolean }
  ): Promise<boolean> => {
    const recordUndo = options?.recordUndo ?? true;
    const MAX_PASSES = 6;
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const stateNow = get();
      const isTargetActive = stateNow.activePath === originPath;
      const tabDoc = isTargetActive
        ? snapshotActiveTabDoc(stateNow)
        : stateNow.tabDocs[originPath];
      if (!tabDoc) return true;
      if (tabDoc.externalConflict) return false;

      if (!tabDoc.isDirty || tabDoc.content === tabDoc.savedContent) {
        if (tabDoc.isDirty) {
          set((state) => {
            if (state.activePath === originPath) {
              return {
                isDirty: false,
                tabDocs: withSyncedActiveTab(state, { isDirty: false }),
              };
            }
            const bgTab = state.tabDocs[originPath];
            if (!bgTab) return {};
            return {
              tabDocs: {
                ...state.tabDocs,
                [originPath]: { ...bgTab, isDirty: false },
              },
            };
          });
        }
        return true;
      }

      const baseSavedContent = tabDoc.savedContent;
      const contentSnapshot = tabDoc.content;
      const baseSha256 = tabDoc.sha256;
      const patch = computeMinimalBytePatch(
        baseSavedContent,
        contentSnapshot
      );
      if (!patch) {
        set((state) => {
          if (state.activePath === originPath) {
            return {
              isDirty: false,
              tabDocs: withSyncedActiveTab(state, { isDirty: false }),
            };
          }
          const bgTab = state.tabDocs[originPath];
          if (!bgTab) return {};
          return {
            tabDocs: {
              ...state.tabDocs,
              [originPath]: { ...bgTab, isDirty: false },
            },
          };
        });
        return true;
      }

      const makeUndoTx = (): UndoTransaction => ({
        id: `tx-lp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        filePath: originPath,
        startByte: patch.startByte,
        oldUtf8: patch.oldText,
        newUtf8: patch.newText,
        beforeHash: fingerprintContent(baseSavedContent),
        afterHash: fingerprintContent(contentSnapshot),
        timestamp: Date.now(),
        label: '可视化编辑',
      });

      const applySuccessState = (
        nextSha256: string,
        clearConflict = false
      ) => {
        const nextMeta =
          patch.startByte <= 3 || contentSnapshot.startsWith('---')
            ? extractFrontmatterMeta(contentSnapshot)
            : null;
        const docPageWidth =
          nextMeta && isPageWidth(nextMeta.width)
            ? nextMeta.width
            : undefined;
        const tx = recordUndo ? makeUndoTx() : null;

        set((state) => {
          if (state.activePath !== originPath) {
            const bgTab = state.tabDocs[originPath];
            if (!bgTab) return {};
            const nextUndo = tx
              ? [...bgTab.undoStack, tx].slice(-MAX_UNDO_STACK_SIZE)
              : bgTab.undoStack;
            const nextRedo = tx ? [] : bgTab.redoStack;
            return {
              tabDocs: {
                ...state.tabDocs,
                [originPath]: {
                  ...bgTab,
                  savedContent: contentSnapshot,
                  lastDiskContent: contentSnapshot,
                  sha256: nextSha256,
                  isDirty: bgTab.content !== contentSnapshot,
                  undoStack: nextUndo,
                  redoStack: nextRedo,
                  ...(clearConflict ? { externalConflict: null } : {}),
                  ...(docPageWidth !== undefined
                    ? { pageWidth: docPageWidth }
                    : {}),
                },
              },
            };
          }
          const stillDirty = state.content !== contentSnapshot;
          const nextWidth = docPageWidth ?? state.pageWidth;
          const nextUndo = tx
            ? [...state.undoStack, tx].slice(-MAX_UNDO_STACK_SIZE)
            : state.undoStack;
          const nextRedo = tx ? [] : state.redoStack;
          return {
            savedContent: contentSnapshot,
            lastDiskContent: contentSnapshot,
            sha256: nextSha256,
            isDirty: stillDirty,
            pageWidth: nextWidth,
            undoStack: nextUndo,
            redoStack: nextRedo,
            ...(clearConflict ? { externalConflict: null } : {}),
            tabDocs: withSyncedActiveTab(state, {
              savedContent: contentSnapshot,
              lastDiskContent: contentSnapshot,
              sha256: nextSha256,
              isDirty: stillDirty,
              undoStack: nextUndo,
              redoStack: nextRedo,
              ...(clearConflict ? { externalConflict: null } : {}),
              ...(docPageWidth !== undefined
                ? { pageWidth: docPageWidth }
                : {}),
            }),
            fileRevisionSeq: state.fileRevisionSeq + 1,
          };
        });
      };

      try {
        const result = await bridge.patchDocumentBytes(
          {
            filePath: originPath,
            startByte: patch.startByte,
            endByte: patch.endByte,
            expectedOldUtf8: patch.oldText,
            newUtf8: patch.newText,
          },
          baseSha256 || undefined
        );
        applySuccessState(result.sha256, false);

        const latest = get();
        const stillNeedsSave =
          latest.activePath === originPath
            ? latest.isDirty && latest.content !== latest.savedContent
            : Boolean(
                latest.tabDocs[originPath]?.isDirty &&
                  latest.tabDocs[originPath].content !==
                    latest.tabDocs[originPath].savedContent
              );
        if (!stillNeedsSave) {
          return true;
        }
      } catch (err) {
        const { code, combined } = extractErrorCodeAndMessage(err);

        if (/CONFLICT/i.test(code) || /CONFLICT/i.test(combined)) {
          let diskContent: string | null = null;
          try {
            const diskDoc = await bridge.readDocument(originPath);
            diskContent = diskDoc.content;
          } catch {
            // Fall back to last known disk content if re-read fails.
          }
          const message = formatSurgicalPatchError(err);
          set((state) => {
            if (state.activePath !== originPath) {
              const bgTab = state.tabDocs[originPath];
              if (!bgTab) return {};
              const conflictContent = diskContent ?? bgTab.lastDiskContent;
              return {
                tabDocs: {
                  ...state.tabDocs,
                  [originPath]: {
                    ...bgTab,
                    lastDiskContent: conflictContent,
                    externalConflict: { diskContent: conflictContent },
                  },
                },
              };
            }
            const conflictContent = diskContent ?? state.lastDiskContent;
            return {
              lastDiskContent: conflictContent,
              externalConflict: { diskContent: conflictContent },
              tabDocs: withSyncedActiveTab(state, {
                lastDiskContent: conflictContent,
                externalConflict: { diskContent: conflictContent },
              }),
              statusMessage: message,
              statusMessageSeq: state.statusMessageSeq + 1,
            };
          });
          return false;
        }

        if (
          /STALE_OFFSET/i.test(code) ||
          /STALE_OFFSET/i.test(combined) ||
          /PATCH_MISMATCH/i.test(code) ||
          /PATCH_MISMATCH/i.test(combined) ||
          /Invalid byte range/i.test(combined)
        ) {
          const current = get();
          const curTab =
            current.activePath === originPath
              ? snapshotActiveTabDoc(current)
              : current.tabDocs[originPath];
          if (
            curTab &&
            curTab.sha256 === baseSha256 &&
            !curTab.externalConflict
          ) {
            try {
              const atomicResult = await bridge.writeDocumentAtomic(
                originPath,
                contentSnapshot,
                baseSha256 || undefined
              );
              applySuccessState(atomicResult.sha256, true);
              const latest = get();
              const stillNeedsSave =
                latest.activePath === originPath
                  ? latest.isDirty && latest.content !== latest.savedContent
                  : Boolean(
                      latest.tabDocs[originPath]?.isDirty &&
                        latest.tabDocs[originPath].content !==
                          latest.tabDocs[originPath].savedContent
                    );
              if (!stillNeedsSave) {
                return true;
              }
              continue;
            } catch (fallbackErr) {
              const message = formatSurgicalPatchError(fallbackErr);
              set((state) => ({
                statusMessage: message,
                statusMessageSeq: state.statusMessageSeq + 1,
              }));
              return false;
            }
          }
          return false;
        }

        const message = formatSurgicalPatchError(err);
        set((state) => ({
          statusMessage: message,
          statusMessageSeq: state.statusMessageSeq + 1,
        }));
        return false;
      }
    }
    return !isTabCurrentlyDirty(get(), originPath);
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
      set({
        openTabs: nextOpenTabs,
        pinnedTabs: nextPinnedTabs,
        tabDocs: nextTabDocs,
        ...emptyActiveDocFields(),
        ...(statusMessage !== undefined ? { statusMessage } : {}),
      });
      savePrefs(get());
      return;
    }

    const targetTab = nextTabDocs[targetPath];
    if (targetTab?.loaded) {
      set((state) => ({
        openTabs: nextOpenTabs,
        pinnedTabs: nextPinnedTabs,
        tabDocs: nextTabDocs,
        activePath: targetTab.path,
        content: targetTab.content,
        savedContent: targetTab.savedContent,
        lastDiskContent: targetTab.lastDiskContent,
        sha256: targetTab.sha256,
        isDirty: targetTab.isDirty,
        externalConflict: targetTab.externalConflict,
        undoStack: targetTab.undoStack,
        redoStack: targetTab.redoStack,
        pageWidth: targetTab.pageWidth ?? state.pageWidth,
        viewMode: resolvePageViewMode(
          targetTab.path,
          targetTab,
          state.fileViewModes
        ),
        ...pushNavHistory(state, targetTab.path, navHistoryDepth > 0),
        ...(statusMessage !== undefined
          ? { statusMessage }
          : { statusMessage: null }),
      }));
      savePrefs(get());
      return;
    }

    set({
      openTabs: nextOpenTabs,
      pinnedTabs: nextPinnedTabs,
      tabDocs: nextTabDocs,
      ...emptyActiveDocFields(),
    });
    savePrefs(get());
    await get().selectFile(targetPath);
    if (statusMessage && !get().statusMessage) {
      set({ statusMessage });
    }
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
    fileViewModes: initialPrefs.fileViewModes ?? {},
    scratchFiles: initialPrefs.scratchFiles ?? [],
    scratchFileEntries: {},
    sidebarWorkspaceMode: 'vault',
    isVaultSwitcherOpen: false,
    isSwitchingVault: false,
    tree: [],
    openTabs: initialOpenTabs,
    pinnedTabs: initialPinnedTabs,
    tabDocs: {},
    dirtyTabPaths: [],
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

    initVault: async (path?: string) => {
      if (get().isSwitchingVault) {
        return false;
      }
      set({ isSwitchingVault: true });
      try {
        if (beforeFlushHooks.size > 0) {
          await get().runBeforeFlushHooks();
        }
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
          }));
        }

        const prevState = get();
        const prevVaultPath = prevState.vaultPath;
        const targetPath =
          path ?? (prefs.vaultPath || prevVaultPath || DEMO_VAULT_ROOT);
        const isColdLaunch =
          !prevVaultPath || (path === undefined && !prevState.vaultName);
        const isSwitchingToDifferentVault =
          Boolean(prevVaultPath) && targetPath !== prevVaultPath;

        // Run pre-leave guards (e.g., commit visual block editor drafts) before flushing store tabs.
        if (isSwitchingToDifferentVault) {
          replacedTabHistoryByPath.clear();
          for (const guard of Array.from(beforeVaultLeaveGuards)) {
            let canLeave = true;
            try {
              canLeave = await guard(prevVaultPath, targetPath);
            } catch {
              canLeave = false;
            }
            if (!canLeave) {
              return false;
            }
          }
        }

        const flushAllDirtyTabs = async (): Promise<number | null> => {
          const cur = get();
          const dirtyPaths = new Set<string>();
          if (cur.activePath && cur.isDirty) {
            dirtyPaths.add(cur.activePath);
          }
          for (const tabPath of cur.openTabs) {
            if (cur.tabDocs[tabPath]?.isDirty) {
              dirtyPaths.add(tabPath);
            }
          }
          if (dirtyPaths.size === 0) return 0;
          let count = 0;
          const flushErrors: string[] = [];
          for (const dirtyPath of dirtyPaths) {
            const err = await saveTabIfDirty(dirtyPath);
            if (err) {
              flushErrors.push(`${dirtyPath}: ${err}`);
            } else {
              count += 1;
            }
          }
          if (flushErrors.length > 0) {
            set({
              statusMessage: `切换前自动保存失败：${flushErrors.join('; ')}`,
            });
            return null;
          }
          return count;
        };

        // Flush every dirty tab (active and background) before locking mutations and switching.
        let savedDirtyCount = 0;
        const firstFlush = await flushAllDirtyTabs();
        if (firstFlush === null) {
          return false;
        }
        savedDirtyCount += firstFlush;

        if (isSwitchingToDifferentVault) {
          switchCommitLocked = true;
          if (
            typeof document !== 'undefined' &&
            document.activeElement instanceof HTMLElement
          ) {
            const el = document.activeElement;
            if (
              el.isContentEditable ||
              el.tagName === 'TEXTAREA' ||
              el.tagName === 'INPUT' ||
              el.closest('.cm-editor') ||
              el.closest('.beread-block-editor')
            ) {
              el.blur();
            }
          }
          const finalFlush = await flushAllDirtyTabs();
          if (finalFlush === null) {
            return false;
          }
          savedDirtyCount += finalFlush;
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
          const msg = err instanceof Error ? err.message : String(err);
          if (!isColdLaunch) {
            const trimmed = targetPath.replace(/\/+$/, '') || targetPath;
            const fallbackName =
              trimmed.split('/').filter(Boolean).pop() || trimmed;
            const existingSummary = get().vaultSummaries[targetPath];
            const failedSummary: VaultSummary = {
              path: targetPath,
              rootPath: existingSummary?.rootPath ?? targetPath,
              name: existingSummary?.name ?? fallbackName,
              exists: false,
              isIcloudDrive:
                existingSummary?.isIcloudDrive ??
                targetPath.includes('com~apple~CloudDocs'),
              gitStatus: existingSummary?.gitStatus ?? null,
            };
            set((state) => ({
              vaultSummaries: {
                ...state.vaultSummaries,
                [targetPath]: failedSummary,
              },
              statusMessage: `无法打开仓库「${failedSummary.name}」：${msg}`,
            }));
            return false;
          }
          if (targetPath === DEMO_VAULT_ROOT) {
            throw err;
          }
          fallbackMessage = `Could not open saved vault (${msg}); opened DemoVault`;
          vaultInfo = await bridge.openVault(DEMO_VAULT_ROOT);
        }

        const requestSeq = ++vaultInitSeq;
        const isStaleVaultRequest = () => requestSeq !== vaultInitSeq;

        if (activeWatchUnlisten) {
          activeWatchUnlisten();
          activeWatchUnlisten = null;
        }

        // Re-register persisted scratch files before reading documents so scratch tabs remain readable.
        const currentScratchFiles = get().scratchFiles;
        const persistedScratchPaths =
          currentScratchFiles.length > 0
            ? currentScratchFiles
            : (prefs.scratchFiles ?? []);
        const mergedFileViewModes: Record<string, ViewMode> = pruneFileViewModes({
          ...(prefs.fileViewModes ?? {}),
          ...get().fileViewModes,
        });
        const mergedVaultSyncConfigs: Record<string, VaultSyncConfig> = {
          ...(prefs.vaultSyncConfigs ?? {}),
          ...get().vaultSyncConfigs,
        };
        let registeredScratchPaths: string[] = [];
        let registeredScratchEntries: Record<string, ExternalFileEntry> = {};
        if (
          persistedScratchPaths.length > 0 &&
          typeof bridge.registerExternalFiles === 'function'
        ) {
          try {
            const entries = await bridge.registerExternalFiles(
              persistedScratchPaths
            );
            if (Array.isArray(entries)) {
              for (const entry of entries) {
                if (entry?.path && !registeredScratchEntries[entry.path]) {
                  registeredScratchPaths.push(entry.path);
                  registeredScratchEntries[entry.path] = entry;
                }
              }
            }
          } catch {
            registeredScratchPaths = [...persistedScratchPaths];
            registeredScratchEntries = { ...get().scratchFileEntries };
          }
          if (
            registeredScratchPaths.length > 0 &&
            typeof bridge.watchExternalFiles === 'function'
          ) {
            void bridge
              .watchExternalFiles(registeredScratchPaths)
              .catch(() => {});
          }
        } else {
          registeredScratchPaths = [...persistedScratchPaths];
          registeredScratchEntries = { ...get().scratchFileEntries };
        }
        const registeredScratchSet = new Set(registeredScratchPaths);

        const sessionSnapshot = workingSessions[vaultInfo.rootPath];
        const useLegacyPrefs =
          !sessionSnapshot &&
          Boolean(prefs.vaultPath) &&
          vaultInfo.rootPath === prefs.vaultPath;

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

        const normalizedSourceTabs = normalizeTabOrder(
          sourceOpenTabs,
          sourcePinnedTabs
        );
        const speculativeInitialFile =
          sourceActivePath || normalizedSourceTabs[0] || null;
        const canSpeculateRead =
          Boolean(speculativeInitialFile) &&
          !/\.icloud$/i.test(speculativeInitialFile!);

        type SpeculativeReadResult =
          | { status: 'skipped' }
          | { status: 'ok'; doc: bridge.DocumentReadResult }
          | { status: 'error'; error: unknown };

        const treePromise = bridge.listVaultTree(vaultInfo.rootPath);
        const docPromise: Promise<SpeculativeReadResult> = canSpeculateRead
          ? bridge
              .readDocument(speculativeInitialFile!)
              .then((doc): SpeculativeReadResult => ({ status: 'ok', doc }))
              .catch(
                (error): SpeculativeReadResult => ({ status: 'error', error })
              )
          : Promise.resolve({ status: 'skipped' });

        const [tree, speculativeResult] = await Promise.all([
          treePromise,
          docPromise,
        ]);

        if (isStaleVaultRequest()) {
          return false;
        }

        // Run vault-switch hooks (e.g., reset AI chat) only after the target vault is confirmed open.
        if (isSwitchingToDifferentVault && vaultInfo.rootPath !== prevVaultPath) {
          for (const hook of Array.from(beforeVaultSwitchHooks)) {
            try {
              await hook(prevVaultPath, vaultInfo.rootPath);
            } catch {
              // Hook errors must not abort or wedge vault switching.
            }
          }
          if (isStaleVaultRequest()) {
            return false;
          }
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
        const validOpenTabs = sourceOpenTabs.filter((tabPath) => {
          if (registeredScratchSet.has(tabPath)) {
            return true;
          }
          const node = treeIndex.get(tabPath);
          return Boolean(node && !node.isDir);
        });
        const validOpenSet = new Set(validOpenTabs);
        const restoredPinnedTabs = sourcePinnedTabs.filter((tabPath) =>
          validOpenSet.has(tabPath)
        );
        const restoredOpenTabs = normalizeTabOrder(
          validOpenTabs,
          restoredPinnedTabs
        );
        const restoredTabDocs: Record<string, TabDocumentState> = {};
        for (const tabPath of restoredOpenTabs) {
          restoredTabDocs[tabPath] = createUnloadedTabDoc(tabPath);
        }

        const savedNode = sourceActivePath
          ? (treeIndex.get(sourceActivePath) ?? null)
          : null;
        const savedIsScratch = Boolean(
          sourceActivePath && registeredScratchSet.has(sourceActivePath)
        );
        const initialFile =
          savedIsScratch && sourceActivePath
            ? sourceActivePath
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
            ? `已自动保存 ${savedDirtyCount} 篇更改并切换至 ${vaultInfo.name}`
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
        const effectiveFileViewModes = mergedFileViewModes;

        if (commitPrefetchedDoc && initialFile) {
          const finalPath = commitPrefetchedDoc.path || initialFile;
          const meta = extractFrontmatterMeta(commitPrefetchedDoc.content);
          committedDocPageWidth = isPageWidth(meta?.width)
            ? meta.width
            : undefined;
          committedViewMode = resolvePageViewMode(
            finalPath,
            restoredTabDocs[finalPath],
            effectiveFileViewModes
          );

          let rawOpenTabs = [...restoredOpenTabs];
          let nextPinnedTabs = [...restoredPinnedTabs];
          const nextTabDocs: Record<string, TabDocumentState> = {
            ...restoredTabDocs,
          };

          if (initialFile !== finalPath) {
            if (rawOpenTabs.includes(initialFile)) {
              rawOpenTabs = rawOpenTabs.map((p) =>
                p === initialFile ? finalPath : p
              );
            }
            if (nextPinnedTabs.includes(initialFile)) {
              nextPinnedTabs = Array.from(
                new Set(
                  nextPinnedTabs.map((p) => (p === initialFile ? finalPath : p))
                )
              );
            }
            delete nextTabDocs[initialFile];
          }

          if (!rawOpenTabs.includes(finalPath)) {
            rawOpenTabs.push(finalPath);
          }

          committedOpenTabs = normalizeTabOrder(rawOpenTabs, nextPinnedTabs);
          committedPinnedTabs = nextPinnedTabs;
          nextTabDocs[finalPath] = {
            path: finalPath,
            content: commitPrefetchedDoc.content,
            savedContent: commitPrefetchedDoc.content,
            lastDiskContent: commitPrefetchedDoc.content,
            sha256: commitPrefetchedDoc.sha256,
            isDirty: false,
            externalConflict: null,
            undoStack: [],
            redoStack: [],
            ...(committedDocPageWidth !== undefined
              ? { pageWidth: committedDocPageWidth }
              : {}),
            viewMode: committedViewMode,
            loaded: true,
          };
          committedTabDocs = nextTabDocs;
          committedActivePath = finalPath;
        } else if (
          matchedSpeculativeRead &&
          speculativeResult.status === 'error'
        ) {
          const msg =
            speculativeResult.error instanceof Error
              ? speculativeResult.error.message
              : String(speculativeResult.error);
          committedStatusMessage = `Cannot open file: ${msg}`;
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
        if (commitPrefetchedDoc && committedActivePath) {
          touchTabAccess(committedActivePath);
        }

        set((state) => ({
          vaultPath: vaultInfo.rootPath,
          vaultName: vaultInfo.name,
          isIcloudDrive: vaultInfo.isIcloudDrive,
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
            : {
                ...emptyActiveDocFields(),
                viewMode: 'read' as ViewMode,
              }),
          statusMessage: committedStatusMessage,
        }));
        savePrefs(get());

        // Start file watcher without blocking initial document display.
        void bridge
          .watchVault(vaultInfo.rootPath, (events) => {
            if (isStaleVaultRequest()) return;
            const currentState = get();
            const activeVaultPath = currentState.vaultPath;
            if (!activeVaultPath || activeVaultPath !== vaultInfo.rootPath) {
              return;
            }
            const normalizedPrefix = activeVaultPath.endsWith('/')
              ? activeVaultPath
              : `${activeVaultPath}/`;
            const scratchSet = new Set(currentState.scratchFiles);
            const filtered = events.filter((ev) => {
              if (ev.vaultRoot === SCRATCH_VAULT_ROOT) {
                return (
                  scratchSet.has(ev.path) ||
                  currentState.openTabs.includes(ev.path) ||
                  currentState.activePath === ev.path
                );
              }
              if (ev.vaultRoot !== undefined && ev.vaultRoot !== activeVaultPath) {
                return false;
              }
              if (
                ev.path !== activeVaultPath &&
                !ev.path.startsWith(normalizedPrefix)
              ) {
                return false;
              }
              return true;
            });
            if (filtered.length > 0) {
              void get().handleExternalFileChange(filtered);
            }
          })
          .then((unlisten) => {
            if (
              isStaleVaultRequest() ||
              get().vaultPath !== vaultInfo.rootPath
            ) {
              unlisten();
              return;
            }
            if (activeWatchUnlisten) {
              activeWatchUnlisten();
            }
            activeWatchUnlisten = unlisten;
            // The speculative read ran before this listener existed, so an
            // external edit in between would have been missed. Check lightweight
            // stat metadata first (if available) and only trigger a full reread
            // via handleExternalFileChange when the on-disk file actually changed.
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
                  if (stat === null) {
                    void get().handleExternalFileChange([
                      {
                        kind: 'deleted',
                        path: revalidatePath,
                        vaultRoot: vaultInfo.rootPath,
                      },
                    ]);
                    return;
                  }
                  if (stat.isIcloudPlaceholder) {
                    void get().handleExternalFileChange([
                      {
                        kind: 'icloud_placeholder',
                        path: revalidatePath,
                        vaultRoot: vaultInfo.rootPath,
                      },
                    ]);
                    return;
                  }
                  const knownSha = get().sha256 || commitPrefetchedDoc.sha256;
                  const shaChanged =
                    Boolean(stat.sha256) &&
                    Boolean(knownSha) &&
                    stat.sha256 !== knownSha;
                  const mtimeChanged =
                    !stat.sha256 &&
                    stat.modifiedMs != null &&
                    commitPrefetchedDoc.modifiedMs != null &&
                    stat.modifiedMs !== commitPrefetchedDoc.modifiedMs;
                  if (shaChanged || mtimeChanged) {
                    void get().handleExternalFileChange([
                      {
                        kind: 'modified',
                        path: revalidatePath,
                        vaultRoot: vaultInfo.rootPath,
                      },
                    ]);
                  }
                })
                .catch(() => {
                  // Ignore transient startup stat errors; live watcher is already bound.
                });
            }
          })
          .catch((err) => {
            console.error('[vaultStore] watchVault failed:', err);
            if (
              isStaleVaultRequest() ||
              get().vaultPath !== vaultInfo.rootPath
            ) {
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            set((state) =>
              state.statusMessage
                ? {}
                : { statusMessage: `文件监听启动失败：${msg}` }
            );
          });

        void get().refreshGitStatus();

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
            if (
              !isStaleVaultRequest() &&
              Array.isArray(pendingOpened) &&
              pendingOpened.length > 0
            ) {
              await get().addScratchFiles(pendingOpened, {
                activateFirst: true,
                openInTab: true,
              });
            }
          } catch {
            // Non-fatal startup drain error.
          }
        }

        return true;
      } finally {
        switchCommitLocked = false;
        set({ isSwitchingVault: false });
      }
    },

    setVaultSwitcherOpen: (isVaultSwitcherOpen: boolean) => {
      set({ isVaultSwitcherOpen });
    },

    toggleVaultSwitcher: () => {
      set((state) => ({ isVaultSwitcherOpen: !state.isVaultSwitcherOpen }));
    },

    switchVault: async (path: string) => {
      if (!path) return false;
      const current = get();
      if (path === current.vaultPath) {
        if (current.isVaultSwitcherOpen || current.sidebarWorkspaceMode !== 'vault') {
          set({
            isVaultSwitcherOpen: false,
            sidebarWorkspaceMode: 'vault',
          });
        }
        return true;
      }
      const ok = await get().initVault(path);
      if (!ok) return false;
      if (get().sidebarWorkspaceMode !== 'vault') {
        set({ sidebarWorkspaceMode: 'vault' });
      }
      const after = get();
      return (
        after.vaultPath === path ||
        after.vaultSummaries[path]?.rootPath === after.vaultPath
      );
    },

    togglePinVault: (path: string) => {
      if (!path) return;
      const { pinnedVaults, recentPaths } = get();
      const isPinned = pinnedVaults.includes(path);
      let nextPinnedVaults: string[];
      if (isPinned) {
        nextPinnedVaults = pinnedVaults.filter((p) => p !== path);
      } else {
        if (pinnedVaults.length >= MAX_PINNED_VAULTS) {
          return;
        }
        nextPinnedVaults = [...pinnedVaults, path];
      }
      const nextRecentPaths = recentPaths.includes(path)
        ? recentPaths
        : [path, ...recentPaths].slice(0, MAX_RECENT_PATHS);
      set({
        pinnedVaults: nextPinnedVaults,
        recentPaths: nextRecentPaths,
      });
      savePrefs(get());
    },

    removeRecentVault: (path: string) => {
      const state = get();
      if (!path || path === state.vaultPath) return;
      const nextRecentPaths = state.recentPaths.filter((p) => p !== path);
      const nextPinnedVaults = state.pinnedVaults.filter((p) => p !== path);
      const nextVaultSessions = { ...state.vaultSessions };
      delete nextVaultSessions[path];
      const nextVaultSummaries = { ...state.vaultSummaries };
      for (const [k, summary] of Object.entries(nextVaultSummaries)) {
        if (k === path || summary.path === path || summary.rootPath === path) {
          delete nextVaultSummaries[k];
        }
      }
      const nextVaultSyncConfigs = { ...state.vaultSyncConfigs };
      delete nextVaultSyncConfigs[path];
      delete nextVaultSyncConfigs[normalizeVaultKey(path)];
      set({
        recentPaths: nextRecentPaths,
        pinnedVaults: nextPinnedVaults,
        vaultSessions: nextVaultSessions,
        vaultSummaries: nextVaultSummaries,
        vaultSyncConfigs: nextVaultSyncConfigs,
      });
      savePrefs(get());
    },

    refreshVaultSummaries: async () => {
      const { vaultPath, pinnedVaults, recentPaths } = get();
      const seen = new Set<string>();
      const targets: string[] = [];
      for (const candidate of [vaultPath, ...pinnedVaults, ...recentPaths]) {
        if (candidate && !seen.has(candidate)) {
          seen.add(candidate);
          targets.push(candidate);
        }
      }
      if (targets.length === 0) return;

      try {
        const summaries = await bridge.inspectVaults(targets);
        set((state) => {
          const nextSummaries: Record<string, VaultSummary> = {
            ...state.vaultSummaries,
          };
          let matchedActiveGitStatus: GitStatusInfo | null | undefined;
          for (const summary of summaries) {
            if (summary.path) {
              nextSummaries[summary.path] = summary;
            }
            if (summary.rootPath) {
              nextSummaries[summary.rootPath] = summary;
            }
            if (
              state.vaultPath &&
              (summary.path === state.vaultPath ||
                summary.rootPath === state.vaultPath)
            ) {
              matchedActiveGitStatus = summary.gitStatus;
            }
          }
          return {
            vaultSummaries: nextSummaries,
            ...(matchedActiveGitStatus !== undefined
              ? { gitStatus: matchedActiveGitStatus }
              : {}),
          };
        });
      } catch {
        // Ignore transient inspection errors.
      }
    },

    openFolderPicker: async () => {
      const picked = await bridge.pickVaultFolder();
      if (picked) {
        await get().switchVault(picked);
      }
    },

    getVaultSyncConfig: (targetVaultPath?: string): VaultSyncConfig => {
      const state = get();
      const rawTarget = targetVaultPath ?? state.vaultPath;
      const normTarget = rawTarget ? normalizeVaultKey(rawTarget) : '';
      if (normTarget && state.vaultSyncConfigs[normTarget]) {
        return state.vaultSyncConfigs[normTarget];
      }
      if (rawTarget && state.vaultSyncConfigs[rawTarget]) {
        return state.vaultSyncConfigs[rawTarget];
      }
      let isKnownGitRepo = false;
      if (
        normTarget &&
        state.vaultPath &&
        normalizeVaultKey(state.vaultPath) === normTarget &&
        state.gitStatus?.isRepo
      ) {
        isKnownGitRepo = true;
      } else if (normTarget) {
        const directSummary =
          state.vaultSummaries[rawTarget] ?? state.vaultSummaries[normTarget];
        if (directSummary?.gitStatus?.isRepo) {
          isKnownGitRepo = true;
        } else {
          for (const summary of Object.values(state.vaultSummaries)) {
            if (
              normalizeVaultKey(summary.path) === normTarget ||
              normalizeVaultKey(summary.rootPath) === normTarget
            ) {
              if (summary.gitStatus?.isRepo) {
                isKnownGitRepo = true;
              }
              break;
            }
          }
        }
      }
      return { mode: isKnownGitRepo ? 'git' : 'local' };
    },

    setVaultSyncMode: (targetVaultPath: string, mode: VaultSyncMode) => {
      if (mode === 's3') return;
      const normTarget = normalizeVaultKey(targetVaultPath);
      if (!normTarget) return;
      set((state) => {
        const prev = state.vaultSyncConfigs[normTarget];
        return {
          vaultSyncConfigs: {
            ...state.vaultSyncConfigs,
            [normTarget]: {
              ...(prev ?? {}),
              mode,
            },
          },
        };
      });
      savePrefs(get());
      if (
        mode === 'git' &&
        get().vaultPath &&
        normalizeVaultKey(get().vaultPath) === normTarget
      ) {
        void get().refreshGitStatus();
      }
    },

    addVaultFromPicker: async (options?: {
      switchTo?: boolean;
    }): Promise<string | null> => {
      const picked = await bridge.pickVaultFolder();
      if (!picked) return null;
      if (options?.switchTo === false) {
        set((state) => {
          const nextRecent = [
            picked,
            ...state.recentPaths.filter((p) => p !== picked),
          ].slice(0, MAX_RECENT_PATHS);
          return { recentPaths: nextRecent };
        });
        savePrefs(get());
        await get().refreshVaultSummaries();
        return picked;
      }
      const ok = await get().initVault(picked);
      return ok ? get().vaultPath || picked : null;
    },

    syncVaultGit: async (
      targetVaultPath?: string,
      message?: string
    ): Promise<GitSyncResult | null> => {
      const state = get();
      const resolvedVault = targetVaultPath ?? (state.vaultPath || undefined);
      const normResolved = resolvedVault ? normalizeVaultKey(resolvedVault) : '';
      const isActiveVault =
        !resolvedVault ||
        (Boolean(state.vaultPath) &&
          normalizeVaultKey(state.vaultPath) === normResolved);

      try {
        const result = await bridge.gitSync(message, resolvedVault);
        if (isActiveVault) {
          await get().refreshGitStatus();
          const { vaultPath, activePath, isDirty } = get();
          if (vaultPath) {
            try {
              const nextTree = await bridge.listVaultTree(vaultPath);
              set({ tree: nextTree });
            } catch {
              // Ignore transient tree refresh failures
            }
          }
          if (activePath && !isDirty) {
            try {
              const diskDoc = await bridge.readDocument(activePath);
              const meta = extractFrontmatterMeta(diskDoc.content);
              const docPageWidth = isPageWidth(meta?.width)
                ? meta.width
                : undefined;
              set((cur) => ({
                content: diskDoc.content,
                savedContent: diskDoc.content,
                lastDiskContent: diskDoc.content,
                sha256: diskDoc.sha256,
                isDirty: false,
                externalConflict: null,
                ...(docPageWidth !== undefined ? { pageWidth: docPageWidth } : {}),
                tabDocs: withSyncedActiveTab(cur, {
                  content: diskDoc.content,
                  savedContent: diskDoc.content,
                  lastDiskContent: diskDoc.content,
                  sha256: diskDoc.sha256,
                  isDirty: false,
                  externalConflict: null,
                  ...(docPageWidth !== undefined
                    ? { pageWidth: docPageWidth }
                    : {}),
                }),
              }));
            } catch {
              // Active file may have been removed by sync
            }
          }
          set((cur) => {
            let changed = false;
            const nextTabDocs: Record<string, TabDocumentState> = {
              ...cur.tabDocs,
            };
            for (const tabPath of cur.openTabs) {
              if (tabPath === cur.activePath) continue;
              const tab = nextTabDocs[tabPath];
              if (tab && !tab.isDirty && tab.loaded) {
                nextTabDocs[tabPath] = {
                  ...tab,
                  content: '',
                  savedContent: '',
                  lastDiskContent: '',
                  sha256: '',
                  loaded: false,
                };
                tabAccessOrder.delete(tabPath);
                changed = true;
              }
            }
            return changed ? { tabDocs: nextTabDocs } : {};
          });
        }
        await get().refreshVaultSummaries();
        const resultMsg =
          result.summary ||
          (result as { message?: string } | undefined)?.message ||
          'Git sync complete';
        set({ statusMessage: resultMsg });
        return result;
      } catch (err) {
        const { message: errMsg, combined } = extractErrorCodeAndMessage(err);
        get().notifyStatus(`Git 同步失败：${errMsg || combined}`);
        return null;
      }
    },

    setSidebarWorkspaceMode: (sidebarWorkspaceMode: 'vault' | 'scratch') => {
      set({ sidebarWorkspaceMode });
    },

    isScratchFile: (path: string | null | undefined): boolean => {
      if (!path) return false;
      const state = get();
      return (
        state.scratchFiles.includes(path) ||
        Boolean(state.scratchFileEntries[path])
      );
    },

    addScratchFiles: async (
      paths: string[],
      options?: { activateFirst?: boolean; openInTab?: boolean }
    ): Promise<string[]> => {
      const cleaned = Array.from(
        new Set(paths.map((p) => p.trim()).filter(Boolean))
      );
      if (cleaned.length === 0) return [];

      const { vaultPath } = get();
      const inVaultPaths: string[] = [];
      const externalCandidates: string[] = [];

      for (const candidate of cleaned) {
        if (vaultPath && isPathInsideVault(candidate, vaultPath)) {
          inVaultPaths.push(candidate);
        } else if (isMarkdownPath(candidate)) {
          externalCandidates.push(candidate);
        }
      }

      const addedPaths: string[] = [];
      if (externalCandidates.length > 0) {
        const registered =
          typeof bridge.registerExternalFiles === 'function'
            ? await bridge.registerExternalFiles(externalCandidates)
            : [];
        if (registered.length > 0) {
          set((state) => {
            const nextScratchFiles = [...state.scratchFiles];
            const existingSet = new Set(nextScratchFiles);
            const nextEntries: Record<string, ExternalFileEntry> = {
              ...state.scratchFileEntries,
            };
            for (const entry of registered) {
              if (!entry?.path) continue;
              nextEntries[entry.path] = entry;
              if (!existingSet.has(entry.path)) {
                existingSet.add(entry.path);
                nextScratchFiles.push(entry.path);
              }
            }
            return {
              scratchFiles: nextScratchFiles,
              scratchFileEntries: nextEntries,
            };
          });
          savePrefs(get());
          if (typeof bridge.watchExternalFiles === 'function') {
            try {
              await bridge.watchExternalFiles(get().scratchFiles);
            } catch {
              // Non-fatal external watch failure.
            }
          }
          for (const entry of registered) {
            if (entry?.path) {
              addedPaths.push(entry.path);
            }
          }
        }
      }

      for (const vaultFile of inVaultPaths) {
        addedPaths.push(vaultFile);
      }

      if (options?.activateFirst !== false && addedPaths.length > 0) {
        await get().selectFile(
          addedPaths[0],
          options?.openInTab ? { newTab: true } : undefined
        );
      }

      return addedPaths;
    },

    openScratchFilesFromPicker: async () => {
      if (!bridge.isTauriRuntime()) {
        get().notifyStatus('打开外部 Markdown 文件仅支持桌面端');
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
        const selectedPaths = Array.isArray(picked) ? picked : [picked];
        const validPaths = selectedPaths.filter(
          (item): item is string => typeof item === 'string' && item.length > 0
        );
        if (validPaths.length > 0) {
          const added = await get().addScratchFiles(validPaths, {
            activateFirst: true,
            openInTab: true,
          });
          const stateAfter = get();
          if (added.some((p) => stateAfter.isScratchFile(p))) {
            set({ sidebarWorkspaceMode: 'scratch' });
          }
        }
      } catch (err) {
        const { message, combined } = extractErrorCodeAndMessage(err);
        get().notifyStatus(`打开外部文件失败：${message || combined}`);
      }
    },

    removeScratchFile: async (path: string) => {
      if (!path) return;
      if (get().openTabs.includes(path)) {
        await get().closeTab(path);
        if (get().openTabs.includes(path)) {
          return;
        }
      }
      set((state) => {
        const nextScratchFiles = state.scratchFiles.filter((p) => p !== path);
        const nextEntries = { ...state.scratchFileEntries };
        delete nextEntries[path];
        const nextFileViewModes = { ...state.fileViewModes };
        delete nextFileViewModes[path];
        return {
          scratchFiles: nextScratchFiles,
          scratchFileEntries: nextEntries,
          fileViewModes: nextFileViewModes,
        };
      });
      savePrefs(get());
      if (typeof bridge.unregisterExternalFile === 'function') {
        try {
          await bridge.unregisterExternalFile(path);
        } catch {
          // Non-fatal unregister failure.
        }
      }
      if (typeof bridge.watchExternalFiles === 'function') {
        try {
          await bridge.watchExternalFiles(get().scratchFiles);
        } catch {
          // Non-fatal watch update failure.
        }
      }
    },

    clearScratchFiles: async () => {
      const paths = [...get().scratchFiles];
      for (const path of paths) {
        await get().removeScratchFile(path);
        if (get().scratchFiles.includes(path)) {
          break;
        }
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
        if (initial.statusMessage !== null) {
          set({ statusMessage: null });
        }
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
          {
            ...tabDocs,
            ...(snapshotA ? { [activePath]: snapshotA } : {}),
          },
          targetTab.path,
          initial.pinnedTabs
        );
        clearModeSwitchViewportAnchor();
        const nextViewMode = resolvePageViewMode(
          targetTab.path,
          targetTab,
          initial.fileViewModes
        );
        set({
          tabDocs: mergedTabDocs,
          activePath: targetTab.path,
          content: targetTab.content,
          savedContent: targetTab.savedContent,
          lastDiskContent: targetTab.lastDiskContent,
          sha256: targetTab.sha256,
          isDirty: targetTab.isDirty,
          externalConflict: targetTab.externalConflict,
          undoStack: targetTab.undoStack,
          redoStack: targetTab.redoStack,
          pageWidth: targetTab.pageWidth ?? initial.pageWidth,
          viewMode: nextViewMode,
          ...pushNavHistory(initial, targetTab.path, navHistoryDepth > 0),
          statusMessage: null,
        });
        savePrefs(get());
        return;
      }

      // Obsidian-style replace-tab semantics:
      // - If the active tab is unpinned, replace it in-place.
      // - If the active tab is pinned, reuse the first existing conflict-free
      //   unpinned tab to the right of the pinned group (or open a new unpinned
      //   tab when no replaceable unpinned tab exists).
      const openInNewTab = Boolean(options?.newTab);
      const isAlreadyOpen = openTabs.includes(path);
      let replaceTargetPath: string | null = null;
      if (!openInNewTab && !isAlreadyOpen) {
        if (
          preSwitchActivePath !== null &&
          openTabs.includes(preSwitchActivePath) &&
          !initial.pinnedTabs.includes(preSwitchActivePath)
        ) {
          replaceTargetPath = preSwitchActivePath;
        } else {
          replaceTargetPath =
            openTabs.find(
              (p) =>
                !initial.pinnedTabs.includes(p) &&
                !initial.tabDocs[p]?.externalConflict
            ) ?? null;
        }
      }

      if (replaceTargetPath !== null) {
        if (replaceTargetPath !== preSwitchActivePath) {
          await get().runBeforeFlushHooks(replaceTargetPath);
          if (isStaleSelect()) return;
          initial = get();
        }
        const targetConflict =
          initial.activePath === replaceTargetPath
            ? initial.externalConflict
            : (initial.tabDocs[replaceTargetPath]?.externalConflict ?? null);
        const targetDirty = isTabCurrentlyDirty(initial, replaceTargetPath);

        if (
          !initial.openTabs.includes(replaceTargetPath) ||
          initial.pinnedTabs.includes(replaceTargetPath) ||
          targetConflict !== null
        ) {
          replaceTargetPath = null;
        } else if (targetDirty) {
          const saveErr = await saveTabIfDirty(replaceTargetPath, {
            recordUndo: true,
          });
          if (isStaleSelect()) return;
          if (saveErr !== null) {
            set({ statusMessage: `无法自动保存当前文档: ${saveErr}` });
            return;
          }
          initial = get();
          const postConflict =
            initial.activePath === replaceTargetPath
              ? initial.externalConflict
              : (initial.tabDocs[replaceTargetPath]?.externalConflict ?? null);
          if (
            postConflict !== null ||
            isTabCurrentlyDirty(initial, replaceTargetPath) ||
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
      const isSameActiveReload =
        currentActivePath !== null && path === currentActivePath;
      const pendingPrevSnapshot =
        currentActivePath !== null && !isSameActiveReload
          ? snapshotActiveTabDoc(initial)
          : null;

      const mergePendingSnapshotOnFailure = (
        state: VaultState
      ): Partial<VaultState> => {
        if (!pendingPrevSnapshot) return {};
        if (state.activePath === pendingPrevSnapshot.path) {
          const fresh = snapshotActiveTabDoc(state) ?? pendingPrevSnapshot;
          return {
            tabDocs: {
              ...state.tabDocs,
              [pendingPrevSnapshot.path]: fresh,
            },
          };
        }
        if (!state.tabDocs[pendingPrevSnapshot.path]) {
          return {
            tabDocs: {
              ...state.tabDocs,
              [pendingPrevSnapshot.path]: pendingPrevSnapshot,
            },
          };
        }
        return {};
      };

      let readTarget = path;
      const node = findTreeNode(get().tree, path);
      if (node?.isIcloudPlaceholder) {
        set({ statusMessage: `Downloading ${node.name} from iCloud…` });
        try {
          await bridge.downloadIcloudFile(path);
          if (isStaleSelect()) return;
          const logicalPath = toLogicalIcloudPath(path);
          const currentVaultPath = get().vaultPath;
          if (currentVaultPath) {
            const nextTree = await bridge.listVaultTree(currentVaultPath);
            if (isStaleSelect()) return;
            set({ tree: nextTree });
            const downloadedNode = findTreeNode(nextTree, logicalPath);
            readTarget = downloadedNode ? downloadedNode.path : logicalPath;
          } else {
            readTarget = logicalPath;
          }
        } catch (err) {
          if (isStaleSelect()) return;
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            ...mergePendingSnapshotOnFailure(state),
            statusMessage: `Failed to download iCloud file: ${msg}`,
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
          const added = await get().addScratchFiles([readTarget], {
            activateFirst: false,
          });
          if (isStaleSelect()) return;
          if (added.length > 0) {
            readTarget = added[0];
          }
        }

        const doc = await bridge.readDocument(readTarget);
        if (isStaleSelect()) return;
        const finalPath = doc.path || readTarget;
        const meta = extractFrontmatterMeta(doc.content);
        const docPageWidth = isPageWidth(meta?.width) ? meta.width : undefined;

        set((state) => {
          if (isStaleSelect()) return {};
          const existingUnloadedTab =
            state.tabDocs[finalPath]?.loaded === false
              ? state.tabDocs[finalPath]
              : undefined;
          const cachedReplaced = !existingUnloadedTab
            ? replacedTabHistoryByPath.get(finalPath)
            : undefined;
          const validReplaced =
            cachedReplaced &&
            ((Boolean(doc.sha256) && cachedReplaced.sha256 === doc.sha256) ||
              cachedReplaced.contentHash === fingerprintContent(doc.content))
              ? cachedReplaced
              : undefined;
          if (cachedReplaced) {
            replacedTabHistoryByPath.delete(finalPath);
          }
          const preservedUndoStack =
            existingUnloadedTab?.undoStack ?? validReplaced?.undoStack ?? [];
          const preservedRedoStack =
            existingUnloadedTab?.redoStack ?? validReplaced?.redoStack ?? [];
          const resolvedPageWidth =
            docPageWidth ??
            existingUnloadedTab?.pageWidth ??
            validReplaced?.pageWidth;
          const nextWidth = resolvedPageWidth ?? state.pageWidth;
          const resolvedViewMode = resolvePageViewMode(
            finalPath,
            existingUnloadedTab,
            state.fileViewModes,
            validReplaced?.viewMode
          );
          const nextTabDocs: Record<string, TabDocumentState> = {
            ...state.tabDocs,
          };

          let rawOpenTabs = [...state.openTabs];
          let nextPinnedTabs = [...state.pinnedTabs];

          if (path !== finalPath) {
            if (rawOpenTabs.includes(path)) {
              rawOpenTabs = rawOpenTabs.map((p) =>
                p === path ? finalPath : p
              );
            }
            if (nextPinnedTabs.includes(path)) {
              nextPinnedTabs = Array.from(
                new Set(
                  nextPinnedTabs.map((p) => (p === path ? finalPath : p))
                )
              );
            }
            delete nextTabDocs[path];
            tabAccessOrder.delete(path);
            const prevViewState = tabEditorViewStateByPath.get(path);
            if (prevViewState) {
              tabEditorViewStateByPath.delete(path);
              tabEditorViewStateByPath.set(finalPath, prevViewState);
            }
          }

          const targetSlotConflict =
            replaceTargetPath !== null
              ? state.activePath === replaceTargetPath
                ? state.externalConflict
                : (state.tabDocs[replaceTargetPath]?.externalConflict ?? null)
              : null;

          const willReplaceSlot =
            replaceTargetPath !== null &&
            !state.pinnedTabs.includes(replaceTargetPath) &&
            !nextPinnedTabs.includes(replaceTargetPath) &&
            !isTabCurrentlyDirty(state, replaceTargetPath) &&
            targetSlotConflict === null &&
            rawOpenTabs.includes(replaceTargetPath) &&
            !rawOpenTabs.includes(finalPath);

          if (willReplaceSlot && replaceTargetPath !== null) {
            // If we are navigating from a pinned active tab while replacing a
            // background unpinned slot, keep the pinned tab's warm snapshot intact.
            if (
              state.activePath &&
              state.activePath !== finalPath &&
              state.activePath !== replaceTargetPath
            ) {
              const freshSnapshot = snapshotActiveTabDoc(state);
              if (freshSnapshot) {
                nextTabDocs[state.activePath] = freshSnapshot;
              }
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

            rawOpenTabs = rawOpenTabs.map((p) =>
              p === replaceTargetPath ? finalPath : p
            );
            delete nextTabDocs[replaceTargetPath];
            tabAccessOrder.delete(replaceTargetPath);
            tabEditorViewStateByPath.delete(replaceTargetPath);
          } else {
            if (state.activePath && state.activePath !== finalPath) {
              const freshSnapshot = snapshotActiveTabDoc(state);
              if (freshSnapshot) {
                nextTabDocs[state.activePath] = freshSnapshot;
              }
              touchTabAccess(state.activePath);
            }
            if (
              pendingPrevSnapshot &&
              pendingPrevSnapshot.path !== finalPath &&
              pendingPrevSnapshot.path !== state.activePath &&
              !nextTabDocs[pendingPrevSnapshot.path]
            ) {
              nextTabDocs[pendingPrevSnapshot.path] = pendingPrevSnapshot;
              touchTabAccess(pendingPrevSnapshot.path);
            }
            if (!rawOpenTabs.includes(finalPath)) {
              rawOpenTabs.push(finalPath);
            }
          }

          const nextOpenTabs = normalizeTabOrder(rawOpenTabs, nextPinnedTabs);
          touchTabAccess(finalPath);
          nextTabDocs[finalPath] = {
            path: finalPath,
            content: doc.content,
            savedContent: doc.content,
            lastDiskContent: doc.content,
            sha256: doc.sha256,
            isDirty: false,
            externalConflict: null,
            undoStack: preservedUndoStack,
            redoStack: preservedRedoStack,
            ...(resolvedPageWidth !== undefined
              ? { pageWidth: resolvedPageWidth }
              : {}),
            viewMode: resolvedViewMode,
            loaded: true,
          };

          const prunedTabDocs = evictExcessCleanBackgroundTabs(
            nextTabDocs,
            finalPath,
            nextPinnedTabs
          );

          clearModeSwitchViewportAnchor();
          return {
            openTabs: nextOpenTabs,
            pinnedTabs: nextPinnedTabs,
            tabDocs: prunedTabDocs,
            activePath: finalPath,
            content: doc.content,
            savedContent: doc.content,
            lastDiskContent: doc.content,
            sha256: doc.sha256,
            isDirty: false,
            externalConflict: null,
            undoStack: preservedUndoStack,
            redoStack: preservedRedoStack,
            pageWidth: nextWidth,
            viewMode: resolvedViewMode,
            ...pushNavHistory(state, finalPath, navHistoryDepth > 0),
            statusMessage: null,
          };
        });
        savePrefs(get());
      } catch (err) {
        if (isStaleSelect()) return;
        const msg = err instanceof Error ? err.message : String(err);
        set((state) => ({
          ...mergePendingSnapshotOnFailure(state),
          statusMessage: `Cannot open file: ${msg}`,
        }));
      }
    },

    closeTab: async (path: string) => {
      if (!get().openTabs.includes(path)) return;
      await get().runBeforeFlushHooks(path);
      if (!get().openTabs.includes(path)) return;

      const saveError = await saveTabIfDirty(path);
      if (saveError) {
        set({ statusMessage: `Auto-save failed before closing: ${saveError}` });
        return;
      }

      const latest = get();
      const closedIndex = latest.openTabs.indexOf(path);
      if (closedIndex === -1) return;
      if (isTabCurrentlyDirty(latest, path)) {
        set({
          statusMessage: 'Tab was modified while saving; kept open with your latest edits',
        });
        return;
      }

      const nextOpenTabs = latest.openTabs.filter((p) => p !== path);
      const nextPinnedTabs = latest.pinnedTabs.filter((p) => p !== path);
      const nextTabDocs = { ...latest.tabDocs };
      delete nextTabDocs[path];
      tabAccessOrder.delete(path);
      clearTabEditorViewState(path);
      replacedTabHistoryByPath.delete(path);

      if (latest.activePath !== path) {
        set({
          openTabs: nextOpenTabs,
          pinnedTabs: nextPinnedTabs,
          tabDocs: nextTabDocs,
        });
        savePrefs(get());
        return;
      }

      selectFileSeq += 1;

      const nextTarget =
        nextOpenTabs.length === 0
          ? null
          : nextOpenTabs[
              closedIndex < nextOpenTabs.length
                ? closedIndex
                : nextOpenTabs.length - 1
            ];
      await activateAfterTabRemoval(
        nextOpenTabs,
        nextPinnedTabs,
        nextTabDocs,
        nextTarget,
        null
      );
    },

    closeUnpinnedTabs: async () => {
      await get().runBeforeFlushHooks();
      const state = get();
      const pinnedSet = new Set(state.pinnedTabs);
      const targets = state.openTabs.filter((p) => !pinnedSet.has(p));
      if (targets.length === 0) return;

      const closable = new Set<string>();
      const saveErrors: string[] = [];

      for (const tabPath of targets) {
        const err = await saveTabIfDirty(tabPath);
        if (err) {
          saveErrors.push(`${tabPath}: ${err}`);
        } else {
          closable.add(tabPath);
        }
      }

      const errorStatus =
        saveErrors.length > 0
          ? `Auto-save failed before closing: ${saveErrors.join('; ')}`
          : undefined;

      if (closable.size === 0) {
        if (errorStatus) {
          set({ statusMessage: errorStatus });
        }
        return;
      }

      const latest = get();
      for (const p of Array.from(closable)) {
        if (isTabCurrentlyDirty(latest, p)) {
          closable.delete(p);
        }
      }
      if (closable.size === 0) {
        if (errorStatus) {
          set({ statusMessage: errorStatus });
        }
        return;
      }
      const nextOpenTabs = latest.openTabs.filter((p) => !closable.has(p));
      const nextPinnedTabs = latest.pinnedTabs.filter((p) => !closable.has(p));
      const nextTabDocs = { ...latest.tabDocs };
      for (const p of closable) {
        delete nextTabDocs[p];
        tabAccessOrder.delete(p);
        clearTabEditorViewState(p);
      }

      const activeWasClosed = Boolean(
        latest.activePath && closable.has(latest.activePath)
      );
      if (!activeWasClosed) {
        set({
          openTabs: nextOpenTabs,
          pinnedTabs: nextPinnedTabs,
          tabDocs: nextTabDocs,
          ...(errorStatus !== undefined ? { statusMessage: errorStatus } : {}),
        });
        savePrefs(get());
        return;
      }

      const nextPinnedSet = new Set(nextPinnedTabs);
      const remainingPinned = nextOpenTabs.filter((p) => nextPinnedSet.has(p));
      const nextTarget =
        remainingPinned.length > 0
          ? remainingPinned[remainingPinned.length - 1]
          : (nextOpenTabs[nextOpenTabs.length - 1] ?? null);

      await activateAfterTabRemoval(
        nextOpenTabs,
        nextPinnedTabs,
        nextTabDocs,
        nextTarget,
        errorStatus ?? null
      );
    },

    closeOtherTabs: async (keepPath: string) => {
      if (!get().openTabs.includes(keepPath)) return;
      await get().runBeforeFlushHooks();
      const state = get();
      if (!state.openTabs.includes(keepPath)) return;
      const pinnedSet = new Set(state.pinnedTabs);
      const targets = state.openTabs.filter(
        (p) => p !== keepPath && !pinnedSet.has(p)
      );
      if (targets.length === 0) return;

      const closable = new Set<string>();
      const saveErrors: string[] = [];

      for (const tabPath of targets) {
        const err = await saveTabIfDirty(tabPath);
        if (err) {
          saveErrors.push(`${tabPath}: ${err}`);
        } else {
          closable.add(tabPath);
        }
      }

      const errorStatus =
        saveErrors.length > 0
          ? `Auto-save failed before closing: ${saveErrors.join('; ')}`
          : undefined;

      if (closable.size === 0) {
        if (errorStatus) {
          set({ statusMessage: errorStatus });
        }
        return;
      }

      const latest = get();
      for (const p of Array.from(closable)) {
        if (isTabCurrentlyDirty(latest, p)) {
          closable.delete(p);
        }
      }
      if (closable.size === 0) {
        if (errorStatus) {
          set({ statusMessage: errorStatus });
        }
        return;
      }
      const nextOpenTabs = latest.openTabs.filter((p) => !closable.has(p));
      const nextPinnedTabs = latest.pinnedTabs.filter((p) => !closable.has(p));
      const nextTabDocs = { ...latest.tabDocs };
      for (const p of closable) {
        delete nextTabDocs[p];
        tabAccessOrder.delete(p);
        clearTabEditorViewState(p);
      }

      const activeWasClosed = Boolean(
        latest.activePath && closable.has(latest.activePath)
      );
      if (!activeWasClosed) {
        set({
          openTabs: nextOpenTabs,
          pinnedTabs: nextPinnedTabs,
          tabDocs: nextTabDocs,
          ...(errorStatus !== undefined ? { statusMessage: errorStatus } : {}),
        });
        savePrefs(get());
        return;
      }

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
      const isPinned = pinnedTabs.includes(path);
      const nextPinnedTabs = isPinned
        ? pinnedTabs.filter((p) => p !== path)
        : [...pinnedTabs, path];
      const nextOpenTabs = normalizeTabOrder(openTabs, nextPinnedTabs);
      set({
        openTabs: nextOpenTabs,
        pinnedTabs: nextPinnedTabs,
      });
      savePrefs(get());
    },

    reorderTabs: (fromPath: string, toPath: string, placeAfter = false) => {
      if (!fromPath || !toPath || fromPath === toPath) return;
      const { openTabs, pinnedTabs } = get();
      if (!openTabs.includes(fromPath) || !openTabs.includes(toPath)) return;

      const fromPinned = pinnedTabs.includes(fromPath);
      const toPinned = pinnedTabs.includes(toPath);
      if (fromPinned !== toPinned) return;

      const moveInList = (list: string[]): string[] => {
        const withoutFrom = list.filter((p) => p !== fromPath);
        const targetIdx = withoutFrom.indexOf(toPath);
        if (targetIdx === -1) return list;
        const insertIdx = placeAfter ? targetIdx + 1 : targetIdx;
        const next = [...withoutFrom];
        next.splice(insertIdx, 0, fromPath);
        return next;
      };

      const nextPinnedTabs = fromPinned ? moveInList(pinnedTabs) : pinnedTabs;
      const nextOpenTabs = normalizeTabOrder(
        moveInList(openTabs),
        nextPinnedTabs
      );

      set({
        openTabs: nextOpenTabs,
        pinnedTabs: nextPinnedTabs,
      });
      savePrefs(get());
    },

    goBack: async (): Promise<boolean> => {
      const state = get();
      const { navHistory, navIndex, tree } = state;
      if (navHistory.length === 0) return false;
      const hasTree = tree.length > 0;
      const isExistingTarget = (candidate: string): boolean => {
        if (!candidate) return false;
        if (state.scratchFiles.includes(candidate)) return true;
        if (!hasTree) return true;
        const node = findTreeNode(tree, candidate);
        return Boolean(node && !node.isDir);
      };

      for (let idx = navIndex - 1; idx >= 0; idx -= 1) {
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
            if (get().vaultPath === state.vaultPath) {
              set({ navIndex: prevNavIndex });
            }
            return false;
          }
          return true;
        }
      }
      return false;
    },

    goForward: async (): Promise<boolean> => {
      const state = get();
      const { navHistory, navIndex, tree } = state;
      if (navHistory.length === 0) return false;
      const hasTree = tree.length > 0;
      const isExistingTarget = (candidate: string): boolean => {
        if (!candidate) return false;
        if (state.scratchFiles.includes(candidate)) return true;
        if (!hasTree) return true;
        const node = findTreeNode(tree, candidate);
        return Boolean(node && !node.isDir);
      };

      for (let idx = navIndex + 1; idx < navHistory.length; idx += 1) {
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
            if (get().vaultPath === state.vaultPath) {
              set({ navIndex: prevNavIndex });
            }
            return false;
          }
          return true;
        }
      }
      return false;
    },

    activateTabByIndex: async (index: number) => {
      const { openTabs, activePath } = get();
      if (openTabs.length === 0) return;
      const target =
        index === 8 && openTabs.length > 9 ? openTabs.length - 1 : index;
      if (target < 0 || target >= openTabs.length) return;
      const targetPath = openTabs[target];
      if (targetPath === activePath) return;
      await get().selectFile(targetPath);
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
      if (switchCommitLocked) return;
      const { content, savedContent } = get();
      if (nextContent === content) return;
      const nextIsDirty = nextContent !== savedContent;
      set((state) => ({
        content: nextContent,
        isDirty: nextIsDirty,
        tabDocs: withSyncedActiveTab(state, {
          content: nextContent,
          isDirty: nextIsDirty,
        }),
      }));
    },

    updateTabContent: (targetPath: string, nextContent: string) => {
      if (switchCommitLocked) return;
      if (!targetPath) return;
      const current = get();
      if (current.activePath === targetPath) {
        current.updateContentFromEditor(nextContent);
        return;
      }
      const bgTab = current.tabDocs[targetPath];
      if (!bgTab || bgTab.content === nextContent) return;
      set((state) => {
        if (state.activePath === targetPath) {
          if (state.content === nextContent) return {};
          const activeDirty = nextContent !== state.savedContent;
          return {
            content: nextContent,
            isDirty: activeDirty,
            tabDocs: withSyncedActiveTab(state, {
              content: nextContent,
              isDirty: activeDirty,
            }),
          };
        }
        const liveBg = state.tabDocs[targetPath];
        if (!liveBg || liveBg.content === nextContent) return {};
        return {
          tabDocs: {
            ...state.tabDocs,
            [targetPath]: {
              ...liveBg,
              content: nextContent,
              isDirty: nextContent !== liveBg.savedContent,
            },
          },
        };
      });
    },

    registerBeforeFlushHook: (
      hook: (targetPath?: string) => void | Promise<void>
    ) => {
      beforeFlushHooks.add(hook);
      return () => {
        beforeFlushHooks.delete(hook);
      };
    },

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
      if (switchCommitLocked) {
        throw new Error('正在切换仓库，请稍后再编辑');
      }
      const originPath = patch.filePath || get().activePath;
      if (!originPath) return;

      const normalizedPatch: SurgicalPatchRequest = {
        ...patch,
        filePath: originPath,
      };

      await enqueueFileWrite(originPath, async () => {
        if (switchCommitLocked) {
          throw new Error('正在切换仓库，请稍后再编辑');
        }
        const preState = get();
        const liveTab =
          preState.activePath === originPath
            ? snapshotActiveTabDoc(preState)
            : preState.tabDocs[originPath];
        if (!liveTab) return;
        const { content, isDirty, sha256 } = liveTab;

        try {
          const beforeContent = content;
          const { nextSource: nextContent } = applySurgicalPatchInMemory(
            beforeContent,
            normalizedPatch
          );
          const writeResult = await bridge.patchDocumentBytes(
            normalizedPatch,
            sha256 || undefined
          );

          const tx: UndoTransaction = {
            id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            label,
            filePath: normalizedPatch.filePath,
            startByte: normalizedPatch.startByte,
            oldUtf8: normalizedPatch.expectedOldUtf8,
            newUtf8: normalizedPatch.newUtf8,
            beforeHash: fingerprintContent(beforeContent),
            afterHash: fingerprintContent(nextContent),
            timestamp: Date.now(),
          };

          const current = get();
          if (current.activePath !== originPath) {
            set((state) => {
              const bgTab = state.tabDocs[originPath];
              if (!bgTab) return {};
              const nextSaved = bgTab.isDirty ? bgTab.savedContent : nextContent;
              const nextDirty = bgTab.isDirty
                ? nextContent !== bgTab.savedContent
                : false;
              return {
                tabDocs: {
                  ...state.tabDocs,
                  [originPath]: {
                    ...bgTab,
                    content: nextContent,
                    savedContent: nextSaved,
                    lastDiskContent: nextContent,
                    sha256: writeResult.sha256,
                    isDirty: nextDirty,
                    undoStack: pushUndoEntry(bgTab.undoStack, tx),
                    redoStack: [],
                    loaded: true,
                  },
                },
              };
            });
            return;
          }

          const nextSaved = isDirty ? current.savedContent : nextContent;
          const nextDirty = isDirty ? nextContent !== current.savedContent : false;
          const nextUndoStack = pushUndoEntry(current.undoStack, tx);

          set((state) => ({
            content: nextContent,
            savedContent: nextSaved,
            lastDiskContent: nextContent,
            sha256: writeResult.sha256,
            isDirty: nextDirty,
            undoStack: nextUndoStack,
            redoStack: [],
            tabDocs: withSyncedActiveTab(state, {
              content: nextContent,
              savedContent: nextSaved,
              lastDiskContent: nextContent,
              sha256: writeResult.sha256,
              isDirty: nextDirty,
              undoStack: nextUndoStack,
              redoStack: [],
            }),
            statusMessage: label,
          }));
        } catch (err) {
          const message = formatSurgicalPatchError(err);
          set({ statusMessage: message });
          throw err;
        }
      });
    },

    applyBlockPatch: async (patch: BlockPatchInput) => {
      if (switchCommitLocked) {
        throw new Error('正在切换仓库，请稍后再编辑');
      }
      const originPath = get().activePath;
      if (!originPath) return;
      if (patch.oldText === patch.newText) return;

      const label = patch.label ?? '已保存块修改';
      const normalizedPatch: SurgicalPatchRequest = {
        filePath: originPath,
        startByte: patch.startByte,
        endByte: patch.endByte,
        expectedOldUtf8: patch.oldText,
        newUtf8: patch.newText,
      };

      await enqueueFileWrite(originPath, async () => {
        if (switchCommitLocked) {
          throw new Error('正在切换仓库，请稍后再编辑');
        }
        const preState = get();
        const liveTab =
          preState.activePath === originPath
            ? snapshotActiveTabDoc(preState)
            : preState.tabDocs[originPath];
        if (!liveTab) return;
        const { content, isDirty, sha256 } = liveTab;

        try {
          const beforeContent = content;
          const { nextSource: nextContent } = applySurgicalPatchInMemory(
            beforeContent,
            normalizedPatch
          );
          const writeResult = await bridge.patchDocumentBytes(
            normalizedPatch,
            sha256 || undefined
          );

          const tx: UndoTransaction = {
            id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            label,
            filePath: normalizedPatch.filePath,
            startByte: normalizedPatch.startByte,
            oldUtf8: normalizedPatch.expectedOldUtf8,
            newUtf8: normalizedPatch.newUtf8,
            beforeHash: fingerprintContent(beforeContent),
            afterHash: fingerprintContent(nextContent),
            timestamp: Date.now(),
          };

          // The write is async: the user may have switched files or edited (split
          // view) meanwhile. Never clobber the store with the pre-save snapshot.
          const current = get();
          if (current.activePath !== originPath) {
            set((state) => {
              const bgTab = state.tabDocs[originPath];
              if (!bgTab) return {};
              let merged = bgTab.content;
              if (bgTab.content === beforeContent) {
                merged = nextContent;
              } else {
                try {
                  merged = applySurgicalPatchInMemory(
                    bgTab.content,
                    normalizedPatch
                  ).nextSource;
                } catch {
                  // Keep newer local text.
                }
              }
              const untouched = bgTab.content === beforeContent;
              const nextSaved = untouched
                ? bgTab.isDirty
                  ? bgTab.savedContent
                  : nextContent
                : nextContent;
              const nextDirty = untouched
                ? bgTab.isDirty
                  ? nextContent !== bgTab.savedContent
                  : false
                : merged !== nextContent;
              return {
                tabDocs: {
                  ...state.tabDocs,
                  [originPath]: {
                    ...bgTab,
                    content: merged,
                    savedContent: nextSaved,
                    lastDiskContent: nextContent,
                    sha256: writeResult.sha256,
                    isDirty: nextDirty,
                    undoStack: untouched
                      ? pushUndoEntry(bgTab.undoStack, tx)
                      : bgTab.undoStack,
                    redoStack: untouched ? [] : bgTab.redoStack,
                    loaded: true,
                  },
                },
              };
            });
            return;
          }
          if (current.content !== beforeContent) {
            let merged = current.content;
            try {
              merged = applySurgicalPatchInMemory(
                current.content,
                normalizedPatch
              ).nextSource;
            } catch {
              // The edited span changed again locally; keep the newer local text.
            }
            const mergedDirty = merged !== nextContent;
            set((state) => ({
              content: merged,
              lastDiskContent: nextContent,
              sha256: writeResult.sha256,
              isDirty: mergedDirty,
              savedContent: nextContent,
              tabDocs: withSyncedActiveTab(state, {
                content: merged,
                savedContent: nextContent,
                lastDiskContent: nextContent,
                sha256: writeResult.sha256,
                isDirty: mergedDirty,
              }),
              statusMessage: label,
            }));
            return;
          }

          const nextMeta =
            normalizedPatch.startByte <= 3
              ? extractFrontmatterMeta(nextContent)
              : null;
          const docPageWidth =
            nextMeta && isPageWidth(nextMeta.width) ? nextMeta.width : undefined;
          const nextWidth = docPageWidth ?? get().pageWidth;
          const nextSaved = isDirty ? get().savedContent : nextContent;
          const nextDirty = isDirty ? nextContent !== get().savedContent : false;
          const nextUndoStack = pushUndoEntry(current.undoStack, tx);

          set((state) => ({
            content: nextContent,
            savedContent: nextSaved,
            lastDiskContent: nextContent,
            sha256: writeResult.sha256,
            isDirty: nextDirty,
            pageWidth: nextWidth,
            undoStack: nextUndoStack,
            redoStack: [],
            tabDocs: withSyncedActiveTab(state, {
              content: nextContent,
              savedContent: nextSaved,
              lastDiskContent: nextContent,
              sha256: writeResult.sha256,
              isDirty: nextDirty,
              undoStack: nextUndoStack,
              redoStack: [],
              ...(docPageWidth !== undefined ? { pageWidth: docPageWidth } : {}),
            }),
            statusMessage: label,
          }));
        } catch (err) {
          const message = formatSurgicalPatchError(err);
          set({ statusMessage: message });
          throw err;
        }
      });
    },

    saveActiveDocumentSurgical: async (): Promise<boolean> => {
      return get().saveDocumentSurgical();
    },

    saveDocumentSurgical: async (
      targetPath?: string,
      options?: { recordUndo?: boolean }
    ): Promise<boolean> => {
      const originPath = targetPath ?? get().activePath;
      if (!originPath) return true;
      if (switchCommitLocked && targetPath === undefined) return false;
      return enqueueFileWrite(originPath, () =>
        runSaveDocumentSurgicalLocked(originPath, options)
      );
    },

    saveActiveDocument: async () => {
      if (get().viewMode === 'read') return;
      const prePath = get().activePath;
      if (!prePath) return;
      await get().runBeforeFlushHooks(prePath);

      const { activePath, viewMode: postFlushViewMode } = get();
      if (!activePath || postFlushViewMode === 'read') return;

      await enqueueFileWrite(activePath, async () => {
        const {
          activePath: liveActivePath,
          content,
          savedContent,
          viewMode,
          externalConflict,
        } = get();
        if (liveActivePath !== activePath || viewMode === 'read') return;

        if (
          viewMode === 'edit' &&
          !externalConflict &&
          savedContent !== content
        ) {
          const ok = await runSaveDocumentSurgicalLocked(activePath, {
            recordUndo: true,
          });
          if (ok) {
            if (get().activePath === activePath) {
              set((state) => ({
                statusMessage: 'Saved',
                statusMessageSeq: state.statusMessageSeq + 1,
              }));
            }
            return;
          }
          if (
            get().externalConflict ||
            get().activePath !== activePath ||
            switchCommitLocked
          ) {
            return;
          }
        }

        const fresh = get();
        if (fresh.activePath !== activePath || fresh.viewMode === 'read') return;
        const baseSavedContent = fresh.savedContent;
        const contentToWrite = fresh.content;
        const baseSha256 = fresh.sha256;
        const patch =
          baseSavedContent !== contentToWrite
            ? computeMinimalBytePatch(baseSavedContent, contentToWrite)
            : null;

        const result = await bridge.writeDocumentAtomic(
          activePath,
          contentToWrite,
          baseSha256 || undefined
        );
        const tx: UndoTransaction | null = patch
          ? {
              id: `tx-save-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              filePath: activePath,
              startByte: patch.startByte,
              oldUtf8: patch.oldText,
              newUtf8: patch.newText,
              beforeHash: fingerprintContent(baseSavedContent),
              afterHash: fingerprintContent(contentToWrite),
              timestamp: Date.now(),
              label: '保存文档',
            }
          : null;

        set((state) => {
          if (state.activePath !== activePath) {
            const bgTab = state.tabDocs[activePath];
            if (!bgTab) return {};
            const nextUndo = tx
              ? pushUndoEntry(bgTab.undoStack, tx)
              : bgTab.undoStack;
            const nextRedo = tx ? [] : bgTab.redoStack;
            return {
              tabDocs: {
                ...state.tabDocs,
                [activePath]: {
                  ...bgTab,
                  savedContent: contentToWrite,
                  lastDiskContent: contentToWrite,
                  sha256: result.sha256,
                  isDirty: bgTab.content !== contentToWrite,
                  externalConflict: null,
                  undoStack: nextUndo,
                  redoStack: nextRedo,
                },
              },
            };
          }
          const stillDirty = state.content !== contentToWrite;
          const nextUndo = tx
            ? pushUndoEntry(state.undoStack, tx)
            : state.undoStack;
          const nextRedo = tx ? [] : state.redoStack;
          return {
            savedContent: contentToWrite,
            lastDiskContent: contentToWrite,
            sha256: result.sha256,
            isDirty: stillDirty,
            externalConflict: null,
            undoStack: nextUndo,
            redoStack: nextRedo,
            tabDocs: withSyncedActiveTab(state, {
              savedContent: contentToWrite,
              lastDiskContent: contentToWrite,
              sha256: result.sha256,
              isDirty: stillDirty,
              externalConflict: null,
              undoStack: nextUndo,
              redoStack: nextRedo,
            }),
            statusMessage: 'Saved',
            statusMessageSeq: state.statusMessageSeq + 1,
          };
        });
      });
    },

    registerPreAiFlush: (id: string, fn: () => Promise<void> | void) => {
      preAiFlushCallbacks.set(id, fn);
      return () => {
        if (preAiFlushCallbacks.get(id) === fn) {
          preAiFlushCallbacks.delete(id);
        }
      };
    },

    flushDirtyBeforeAiTurn: async () => {
      for (const fn of Array.from(preAiFlushCallbacks.values())) {
        await fn();
      }

      if (surgicalSaveQueueByPath.size > 0) {
        const queued = Array.from(surgicalSaveQueueByPath.entries());
        const results = await Promise.allSettled(queued.map(([, p]) => p));
        for (let i = 0; i < results.length; i += 1) {
          const result = results[i];
          const [failedPath] = queued[i];
          if (result.status === 'rejected') {
            throw result.reason instanceof Error
              ? result.reason
              : new Error(
                  `保存未提交修改失败（${failedPath}）：${String(result.reason)}`
                );
          }
          if (result.value === false) {
            const st = get();
            throw new Error(
              st.statusMessage ||
                `保存未提交修改失败（${failedPath}），请先解决冲突或重试保存后再发送给 AI`
            );
          }
        }
      }

      const activeState = get();
      if (activeState.activePath && activeState.isDirty) {
        if (activeState.externalConflict) {
          throw new Error('当前文档存在外部冲突，请先解决冲突后再发送给 AI');
        }
        const targetActivePath = activeState.activePath;
        if (activeState.viewMode === 'read') {
          const err = await saveTabIfDirty(targetActivePath);
          if (err) {
            throw new Error(err);
          }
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
              '保存当前文档失败，请先解决冲突或重试保存后再发送给 AI'
          );
        }
      }

      const bgState = get();
      const dirtyBgPaths = Object.entries(bgState.tabDocs)
        .filter(
          ([path, tab]) =>
            path !== bgState.activePath && tab.loaded && tab.isDirty
        )
        .map(([path]) => path);

      for (const bgPath of dirtyBgPaths) {
        const bgTab = get().tabDocs[bgPath];
        if (!bgTab?.isDirty) continue;
        if (bgTab.externalConflict) {
          throw new Error(
            `后台标签页存在外部冲突（${bgPath}），请先解决冲突后再发送给 AI`
          );
        }
        const err = await saveTabIfDirty(bgPath);
        if (err) {
          throw new Error(err);
        }
      }
    },

    undo: async () => {
      const originPath = get().activePath;
      if (!originPath) return;

      await enqueueFileWrite(originPath, async () => {
        const preState = get();
        const liveTab =
          preState.activePath === originPath
            ? snapshotActiveTabDoc(preState)
            : preState.tabDocs[originPath];
        if (!liveTab || liveTab.undoStack.length === 0) return;

        const {
          undoStack,
          redoStack,
          content: originContent,
          savedContent: originSavedContent,
          isDirty: originIsDirty,
          sha256,
        } = liveTab;

        const tx = undoStack[undoStack.length - 1];
        if (tx.filePath !== originPath) return;

        const skipStaleUndo = () => {
          const nextUndoStack = undoStack.slice(0, -1);
          set((state) => {
            if (state.activePath !== originPath) {
              const bgTab = state.tabDocs[originPath];
              if (!bgTab) return {};
              return {
                tabDocs: {
                  ...state.tabDocs,
                  [originPath]: {
                    ...bgTab,
                    undoStack: nextUndoStack,
                  },
                },
              };
            }
            return {
              undoStack: nextUndoStack,
              tabDocs: withSyncedActiveTab(state, {
                undoStack: nextUndoStack,
              }),
              statusMessage: 'Skipped stale undo entry after external change',
            };
          });
        };

        let targetBeforeContent: string;
        if (tx.beforeContent !== undefined && tx.afterContent !== undefined) {
          if (originContent !== tx.afterContent) {
            skipStaleUndo();
            return;
          }
          targetBeforeContent = tx.beforeContent;
        } else {
          if (
            originIsDirty ||
            originContent !== originSavedContent ||
            !tx.afterHash ||
            !tx.beforeHash ||
            fingerprintContent(originSavedContent) !== tx.afterHash
          ) {
            skipStaleUndo();
            return;
          }
          try {
            const newByteLen = charOffsetToByteOffset(
              tx.newUtf8,
              tx.newUtf8.length
            );
            targetBeforeContent = applySurgicalPatchInMemory(originSavedContent, {
              filePath: tx.filePath,
              startByte: tx.startByte,
              endByte: tx.startByte + newByteLen,
              expectedOldUtf8: tx.newUtf8,
              newUtf8: tx.oldUtf8,
            }).nextSource;
            if (fingerprintContent(targetBeforeContent) !== tx.beforeHash) {
              skipStaleUndo();
              return;
            }
          } catch {
            skipStaleUndo();
            return;
          }
        }

        let writeResult: { sha256: string };
        try {
          writeResult = await bridge.writeDocumentAtomic(
            originPath,
            targetBeforeContent,
            sha256 || undefined
          );
        } catch (err) {
          const { code, combined } = extractErrorCodeAndMessage(err);
          const isConflict =
            /CONFLICT/i.test(code) || /CONFLICT/i.test(combined);
          let diskContent: string | null = null;
          if (isConflict) {
            try {
              const diskDoc = await bridge.readDocument(originPath);
              diskContent = diskDoc.content;
            } catch {
              // Fall back to last known disk content if re-read fails.
            }
          }
          const message = formatSurgicalPatchError(err);
          set((state) => {
            if (state.activePath !== originPath) {
              const bgTab = state.tabDocs[originPath];
              if (!bgTab || !isConflict) return {};
              const conflictContent = diskContent ?? bgTab.lastDiskContent;
              return {
                tabDocs: {
                  ...state.tabDocs,
                  [originPath]: {
                    ...bgTab,
                    lastDiskContent: conflictContent,
                    externalConflict: { diskContent: conflictContent },
                  },
                },
              };
            }
            if (isConflict) {
              const conflictContent = diskContent ?? state.lastDiskContent;
              return {
                lastDiskContent: conflictContent,
                externalConflict: { diskContent: conflictContent },
                tabDocs: withSyncedActiveTab(state, {
                  lastDiskContent: conflictContent,
                  externalConflict: { diskContent: conflictContent },
                }),
                statusMessage: message,
                statusMessageSeq: state.statusMessageSeq + 1,
              };
            }
            return {
              statusMessage: message,
              statusMessageSeq: state.statusMessageSeq + 1,
            };
          });
          return;
        }

        const nextUndoStack = undoStack.slice(0, -1);
        const nextRedoStack = pushUndoEntry(redoStack, tx);
        set((state) => {
          if (state.activePath !== originPath) {
            const bgTab = state.tabDocs[originPath];
            if (!bgTab) return {};
            const untouched = bgTab.content === originContent;
            const nextContent = untouched ? targetBeforeContent : bgTab.content;
            return {
              tabDocs: {
                ...state.tabDocs,
                [originPath]: {
                  ...bgTab,
                  content: nextContent,
                  savedContent: targetBeforeContent,
                  lastDiskContent: targetBeforeContent,
                  sha256: writeResult.sha256,
                  isDirty: nextContent !== targetBeforeContent,
                  externalConflict: null,
                  undoStack: nextUndoStack,
                  redoStack: nextRedoStack,
                  loaded: true,
                },
              },
            };
          }
          const untouched = state.content === originContent;
          const nextContent = untouched ? targetBeforeContent : state.content;
          const nextDirty = nextContent !== targetBeforeContent;
          return {
            content: nextContent,
            savedContent: targetBeforeContent,
            lastDiskContent: targetBeforeContent,
            sha256: writeResult.sha256,
            isDirty: nextDirty,
            externalConflict: null,
            undoStack: nextUndoStack,
            redoStack: nextRedoStack,
            tabDocs: withSyncedActiveTab(state, {
              content: nextContent,
              savedContent: targetBeforeContent,
              lastDiskContent: targetBeforeContent,
              sha256: writeResult.sha256,
              isDirty: nextDirty,
              externalConflict: null,
              undoStack: nextUndoStack,
              redoStack: nextRedoStack,
            }),
            statusMessage: `Undid: ${tx.label}`,
          };
        });
      });
    },

    redo: async () => {
      const originPath = get().activePath;
      if (!originPath) return;

      await enqueueFileWrite(originPath, async () => {
        const preState = get();
        const liveTab =
          preState.activePath === originPath
            ? snapshotActiveTabDoc(preState)
            : preState.tabDocs[originPath];
        if (!liveTab || liveTab.redoStack.length === 0) return;

        const {
          undoStack,
          redoStack,
          content: originContent,
          savedContent: originSavedContent,
          isDirty: originIsDirty,
          sha256,
        } = liveTab;

        const tx = redoStack[redoStack.length - 1];
        if (tx.filePath !== originPath) return;

        const skipStaleRedo = () => {
          const nextRedoStack = redoStack.slice(0, -1);
          set((state) => {
            if (state.activePath !== originPath) {
              const bgTab = state.tabDocs[originPath];
              if (!bgTab) return {};
              return {
                tabDocs: {
                  ...state.tabDocs,
                  [originPath]: {
                    ...bgTab,
                    redoStack: nextRedoStack,
                  },
                },
              };
            }
            return {
              redoStack: nextRedoStack,
              tabDocs: withSyncedActiveTab(state, {
                redoStack: nextRedoStack,
              }),
              statusMessage: 'Skipped stale redo entry after external change',
            };
          });
        };

        let targetAfterContent: string;
        if (tx.beforeContent !== undefined && tx.afterContent !== undefined) {
          if (originContent !== tx.beforeContent) {
            skipStaleRedo();
            return;
          }
          targetAfterContent = tx.afterContent;
        } else {
          if (
            originIsDirty ||
            originContent !== originSavedContent ||
            !tx.beforeHash ||
            !tx.afterHash ||
            fingerprintContent(originSavedContent) !== tx.beforeHash
          ) {
            skipStaleRedo();
            return;
          }
          try {
            const oldByteLen = charOffsetToByteOffset(
              tx.oldUtf8,
              tx.oldUtf8.length
            );
            targetAfterContent = applySurgicalPatchInMemory(originSavedContent, {
              filePath: tx.filePath,
              startByte: tx.startByte,
              endByte: tx.startByte + oldByteLen,
              expectedOldUtf8: tx.oldUtf8,
              newUtf8: tx.newUtf8,
            }).nextSource;
            if (fingerprintContent(targetAfterContent) !== tx.afterHash) {
              skipStaleRedo();
              return;
            }
          } catch {
            skipStaleRedo();
            return;
          }
        }

        let writeResult: { sha256: string };
        try {
          writeResult = await bridge.writeDocumentAtomic(
            originPath,
            targetAfterContent,
            sha256 || undefined
          );
        } catch (err) {
          const { code, combined } = extractErrorCodeAndMessage(err);
          const isConflict =
            /CONFLICT/i.test(code) || /CONFLICT/i.test(combined);
          let diskContent: string | null = null;
          if (isConflict) {
            try {
              const diskDoc = await bridge.readDocument(originPath);
              diskContent = diskDoc.content;
            } catch {
              // Fall back to last known disk content if re-read fails.
            }
          }
          const message = formatSurgicalPatchError(err);
          set((state) => {
            if (state.activePath !== originPath) {
              const bgTab = state.tabDocs[originPath];
              if (!bgTab || !isConflict) return {};
              const conflictContent = diskContent ?? bgTab.lastDiskContent;
              return {
                tabDocs: {
                  ...state.tabDocs,
                  [originPath]: {
                    ...bgTab,
                    lastDiskContent: conflictContent,
                    externalConflict: { diskContent: conflictContent },
                  },
                },
              };
            }
            if (isConflict) {
              const conflictContent = diskContent ?? state.lastDiskContent;
              return {
                lastDiskContent: conflictContent,
                externalConflict: { diskContent: conflictContent },
                tabDocs: withSyncedActiveTab(state, {
                  lastDiskContent: conflictContent,
                  externalConflict: { diskContent: conflictContent },
                }),
                statusMessage: message,
                statusMessageSeq: state.statusMessageSeq + 1,
              };
            }
            return {
              statusMessage: message,
              statusMessageSeq: state.statusMessageSeq + 1,
            };
          });
          return;
        }

        const nextUndoStack = pushUndoEntry(undoStack, tx);
        const nextRedoStack = redoStack.slice(0, -1);
        set((state) => {
          if (state.activePath !== originPath) {
            const bgTab = state.tabDocs[originPath];
            if (!bgTab) return {};
            const untouched = bgTab.content === originContent;
            const nextContent = untouched ? targetAfterContent : bgTab.content;
            return {
              tabDocs: {
                ...state.tabDocs,
                [originPath]: {
                  ...bgTab,
                  content: nextContent,
                  savedContent: targetAfterContent,
                  lastDiskContent: targetAfterContent,
                  sha256: writeResult.sha256,
                  isDirty: nextContent !== targetAfterContent,
                  externalConflict: null,
                  undoStack: nextUndoStack,
                  redoStack: nextRedoStack,
                  loaded: true,
                },
              },
            };
          }
          const untouched = state.content === originContent;
          const nextContent = untouched ? targetAfterContent : state.content;
          const nextDirty = nextContent !== targetAfterContent;
          return {
            content: nextContent,
            savedContent: targetAfterContent,
            lastDiskContent: targetAfterContent,
            sha256: writeResult.sha256,
            isDirty: nextDirty,
            externalConflict: null,
            undoStack: nextUndoStack,
            redoStack: nextRedoStack,
            tabDocs: withSyncedActiveTab(state, {
              content: nextContent,
              savedContent: targetAfterContent,
              lastDiskContent: targetAfterContent,
              sha256: writeResult.sha256,
              isDirty: nextDirty,
              externalConflict: null,
              undoStack: nextUndoStack,
              redoStack: nextRedoStack,
            }),
            statusMessage: `Redid: ${tx.label}`,
          };
        });
      });
    },

    handleExternalFileChange: async (changes: DiskChangeEvent[] | string[]) => {
      if (changes.length === 0) {
        return;
      }

      const events: DiskChangeEvent[] = (
        changes as Array<DiskChangeEvent | string>
      ).map((item) =>
        typeof item === 'string'
          ? ({
              kind: 'modified',
              path: item,
              relPath: item,
            } as unknown as DiskChangeEvent)
          : item
      );

      const { vaultPath, tree } = get();
      if (vaultPath && shouldRefreshTreeForEvents(events, tree, vaultPath)) {
        await refreshExternalTree(vaultPath);
      }

      const findMatchingEvent = (
        targetPath: string
      ): DiskChangeEvent | undefined =>
        events.find(
          (ev) =>
            ev.path === targetPath ||
            (ev.relPath ? targetPath.endsWith(`/${ev.relPath}`) : false)
        );

      const activeAtStart = get().activePath;
      if (activeAtStart) {
        const activeEvent = findMatchingEvent(activeAtStart);
        if (activeEvent) {
          if (activeEvent.kind === 'deleted') {
            if (beforeFlushHooks.size > 0) {
              await get().runBeforeFlushHooks(activeAtStart);
            }
            if (get().activePath === activeAtStart) {
              set({
                statusMessage: get().isDirty
                  ? 'Active file was deleted on disk (unsaved edits preserved in editor)'
                  : 'Active file was deleted on disk',
              });
            }
          } else if (activeEvent.kind === 'icloud_placeholder') {
            set({
              statusMessage:
                'Active file was evicted to iCloud; select to re-download',
            });
          } else {
            let diskDoc: bridge.DocumentReadResult | null = null;
            try {
              diskDoc = await bridge.readDocument(activeAtStart);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              set({ statusMessage: `External change read error: ${msg}` });
            }

            if (diskDoc && get().activePath === activeAtStart) {
              const loadedDiskDoc = diskDoc;
              const preFlush = get();
              const preSameAsKnown =
                (Boolean(loadedDiskDoc.sha256) &&
                  loadedDiskDoc.sha256 === preFlush.sha256) ||
                loadedDiskDoc.content === preFlush.lastDiskContent;
              if (!preSameAsKnown && beforeFlushHooks.size > 0) {
                await get().runBeforeFlushHooks(activeAtStart);
              }
              if (get().activePath === activeAtStart) {
                const { sha256, lastDiskContent, isDirty } = get();
                const isSameAsKnown =
                  (Boolean(loadedDiskDoc.sha256) &&
                    loadedDiskDoc.sha256 === sha256) ||
                  loadedDiskDoc.content === lastDiskContent;
                if (!isSameAsKnown) {
                  if (!isDirty) {
                    const meta = extractFrontmatterMeta(loadedDiskDoc.content);
                    const docPageWidth = isPageWidth(meta?.width)
                      ? meta.width
                      : undefined;
                    const nextWidth = docPageWidth ?? get().pageWidth;
                    set((state) => {
                      const nextUndoStack = state.undoStack.filter(
                        (tx) => tx.filePath !== activeAtStart
                      );
                      const nextRedoStack = state.redoStack.filter(
                        (tx) => tx.filePath !== activeAtStart
                      );
                      return {
                        content: loadedDiskDoc.content,
                        savedContent: loadedDiskDoc.content,
                        lastDiskContent: loadedDiskDoc.content,
                        sha256: loadedDiskDoc.sha256,
                        isDirty: false,
                        externalConflict: null,
                        undoStack: nextUndoStack,
                        redoStack: nextRedoStack,
                        pageWidth: nextWidth,
                        tabDocs: withSyncedActiveTab(state, {
                          content: loadedDiskDoc.content,
                          savedContent: loadedDiskDoc.content,
                          lastDiskContent: loadedDiskDoc.content,
                          sha256: loadedDiskDoc.sha256,
                          isDirty: false,
                          externalConflict: null,
                          undoStack: nextUndoStack,
                          redoStack: nextRedoStack,
                          ...(docPageWidth !== undefined
                            ? { pageWidth: docPageWidth }
                            : {}),
                        }),
                        statusMessage: 'Reloaded external change',
                      };
                    });
                  } else {
                    set((state) => ({
                      lastDiskContent: loadedDiskDoc.content,
                      externalConflict: { diskContent: loadedDiskDoc.content },
                      tabDocs: withSyncedActiveTab(state, {
                        lastDiskContent: loadedDiskDoc.content,
                        externalConflict: { diskContent: loadedDiskDoc.content },
                      }),
                      statusMessage:
                        'External change conflicts with unsaved edits',
                    }));
                  }
                }
              }
            }
          }
        }
      }

      if (beforeFlushHooks.size > 0) {
        const preBg = get();
        for (const tabPath of preBg.openTabs) {
          if (tabPath !== preBg.activePath && findMatchingEvent(tabPath)) {
            await get().runBeforeFlushHooks(tabPath);
          }
        }
      }

      const stateBeforeBg = get();
      const bgTabPaths = stateBeforeBg.openTabs.filter(
        (p) => p !== stateBeforeBg.activePath
      );
      const deletedCleanPaths = new Set<string>();
      const icloudUnloadPaths = new Set<string>();
      const modifiedCleanPaths = new Set<string>();
      const dirtyBgTabPaths: string[] = [];
      let tabsRemoved = false;

      for (const tabPath of bgTabPaths) {
        const ev = findMatchingEvent(tabPath);
        if (!ev) continue;

        const tab = stateBeforeBg.tabDocs[tabPath];

        if (ev.kind === 'deleted') {
          if (!tab?.isDirty) {
            deletedCleanPaths.add(tabPath);
          }
          continue;
        }

        if (ev.kind === 'icloud_placeholder') {
          if (!tab?.isDirty && tab?.loaded) {
            icloudUnloadPaths.add(tabPath);
          }
          continue;
        }

        if (!tab?.isDirty) {
          modifiedCleanPaths.add(tabPath);
        } else {
          dirtyBgTabPaths.push(tabPath);
        }
      }

      if (
        deletedCleanPaths.size > 0 ||
        icloudUnloadPaths.size > 0 ||
        modifiedCleanPaths.size > 0
      ) {
        set((state) => {
          let changed = false;
          let nextTabDocs: Record<string, TabDocumentState> | null = null;
          const removedPaths = new Set<string>();

          const ensureClonedTabDocs = () => {
            if (!nextTabDocs) {
              nextTabDocs = { ...state.tabDocs };
            }
            return nextTabDocs;
          };

          for (const tabPath of deletedCleanPaths) {
            if (state.activePath === tabPath) continue;
            if (state.tabDocs[tabPath]?.isDirty) continue;
            const docs = ensureClonedTabDocs();
            delete docs[tabPath];
            tabAccessOrder.delete(tabPath);
            removedPaths.add(tabPath);
            changed = true;
          }

          for (const tabPath of icloudUnloadPaths) {
            if (state.activePath === tabPath || removedPaths.has(tabPath)) continue;
            const bg = (nextTabDocs ?? state.tabDocs)[tabPath];
            if (!bg || bg.isDirty || !bg.loaded) continue;
            const docs = ensureClonedTabDocs();
            docs[tabPath] = {
              ...bg,
              content: '',
              savedContent: '',
              lastDiskContent: '',
              sha256: '',
              loaded: false,
            };
            tabAccessOrder.delete(tabPath);
            changed = true;
          }

          for (const tabPath of modifiedCleanPaths) {
            if (state.activePath === tabPath || removedPaths.has(tabPath)) continue;
            const bg = (nextTabDocs ?? state.tabDocs)[tabPath];
            if (bg?.isDirty) continue;
            const docs = ensureClonedTabDocs();
            docs[tabPath] = bg
              ? {
                  ...bg,
                  content: '',
                  savedContent: '',
                  lastDiskContent: '',
                  sha256: '',
                  loaded: false,
                  undoStack: bg.undoStack.filter(
                    (tx) => tx.filePath !== tabPath
                  ),
                  redoStack: bg.redoStack.filter(
                    (tx) => tx.filePath !== tabPath
                  ),
                }
              : createUnloadedTabDoc(tabPath);
            tabAccessOrder.delete(tabPath);
            changed = true;
          }

          if (!changed || !nextTabDocs) {
            return {};
          }

          if (removedPaths.size > 0) {
            tabsRemoved = true;
            return {
              openTabs: state.openTabs.filter((p) => !removedPaths.has(p)),
              pinnedTabs: state.pinnedTabs.filter((p) => !removedPaths.has(p)),
              tabDocs: nextTabDocs,
            };
          }

          return { tabDocs: nextTabDocs };
        });
      }

      if (dirtyBgTabPaths.length > 0) {
        const originVaultSeq = vaultInitSeq;
        const dirtyReadResults = await Promise.all(
          dirtyBgTabPaths.map(async (tabPath) => {
            try {
              const diskDoc = await bridge.readDocument(tabPath);
              return { tabPath, diskDoc };
            } catch {
              // Ignore transient read error for background tab.
              return { tabPath, diskDoc: null };
            }
          })
        );

        if (
          vaultInitSeq === originVaultSeq &&
          (!vaultPath || get().vaultPath === vaultPath)
        ) {
          set((state) => {
            let changed = false;
            let nextTabDocs: Record<string, TabDocumentState> | null = null;
            for (const { tabPath, diskDoc } of dirtyReadResults) {
              if (!diskDoc) continue;
              const bg = (nextTabDocs ?? state.tabDocs)[tabPath];
              if (!bg || state.activePath === tabPath || !bg.isDirty) continue;
              const isSameAsKnown =
                (Boolean(diskDoc.sha256) && diskDoc.sha256 === bg.sha256) ||
                diskDoc.content === bg.lastDiskContent;
              if (isSameAsKnown) continue;
              if (!nextTabDocs) {
                nextTabDocs = { ...state.tabDocs };
              }
              nextTabDocs[tabPath] = {
                ...bg,
                lastDiskContent: diskDoc.content,
                externalConflict: { diskContent: diskDoc.content },
              };
              changed = true;
            }
            return changed && nextTabDocs ? { tabDocs: nextTabDocs } : {};
          });
        }
      }

      set((state) => ({ fileRevisionSeq: state.fileRevisionSeq + 1 }));

      if (tabsRemoved) {
        savePrefs(get());
      }
    },

    resolveExternalConflict: async (resolution: 'reload' | 'keep_local') => {
      const { activePath, externalConflict } = get();
      if (!activePath || !externalConflict) return;

      if (resolution === 'reload') {
        if (beforeFlushHooks.size > 0) {
          await get().runBeforeFlushHooks(activePath);
        }
        const latest = get();
        if (latest.activePath !== activePath || !latest.externalConflict) return;
        let backupSaved = false;
        try {
          await bridge.saveUnsavedBackup(activePath, latest.content);
          backupSaved = true;
        } catch {
          // Proceed with reload even if backup fails.
        }
        const diskDoc = await bridge.readDocument(activePath);
        if (beforeFlushHooks.size > 0) {
          await get().runBeforeFlushHooks(activePath);
        }
        const meta = extractFrontmatterMeta(diskDoc.content);
        const docPageWidth = isPageWidth(meta?.width) ? meta.width : undefined;
        const nextWidth = docPageWidth ?? get().pageWidth;
        set((state) => {
          const nextUndoStack = state.undoStack.filter(
            (tx) => tx.filePath !== activePath
          );
          const nextRedoStack = state.redoStack.filter(
            (tx) => tx.filePath !== activePath
          );
          return {
            content: diskDoc.content,
            savedContent: diskDoc.content,
            lastDiskContent: diskDoc.content,
            sha256: diskDoc.sha256,
            isDirty: false,
            externalConflict: null,
            undoStack: nextUndoStack,
            redoStack: nextRedoStack,
            pageWidth: nextWidth,
            tabDocs: withSyncedActiveTab(state, {
              content: diskDoc.content,
              savedContent: diskDoc.content,
              lastDiskContent: diskDoc.content,
              sha256: diskDoc.sha256,
              isDirty: false,
              externalConflict: null,
              undoStack: nextUndoStack,
              redoStack: nextRedoStack,
              ...(docPageWidth !== undefined ? { pageWidth: docPageWidth } : {}),
            }),
            statusMessage: backupSaved
              ? 'Reloaded disk version (unsaved backup saved)'
              : 'Reloaded disk version',
          };
        });
      } else {
        if (beforeFlushHooks.size > 0) {
          await get().runBeforeFlushHooks(activePath);
        }
        const latest = get();
        if (latest.activePath !== activePath || !latest.externalConflict) return;
        const content = latest.content;
        const result = await bridge.writeDocumentAtomic(activePath, content);
        set((state) => ({
          savedContent: content,
          lastDiskContent: content,
          sha256: result.sha256,
          isDirty: false,
          externalConflict: null,
          tabDocs: withSyncedActiveTab(state, {
            savedContent: content,
            lastDiskContent: content,
            sha256: result.sha256,
            isDirty: false,
            externalConflict: null,
          }),
          statusMessage: 'Kept local changes',
        }));
      }
    },

    createNote: async (relPath: string, options?: SelectFileOptions) => {
      const trimmed = relPath.trim();
      if (!trimmed) return;
      const normalized = /\.[a-z0-9]+$/i.test(trimmed)
        ? trimmed
        : `${trimmed}.md`;
      const created = await bridge.createVaultFile(normalized, '');
      const { vaultPath } = get();
      if (vaultPath) {
        const nextTree = await bridge.listVaultTree(vaultPath);
        set({ tree: nextTree });
        recordLocalTreeMutation(created.path, 'present', vaultPath);
      }
      await get().selectFile(created.path, options);
      void get().refreshGitStatus();
    },

    createFolder: async (relPath: string) => {
      const trimmed = relPath.trim();
      if (!trimmed) return;
      await bridge.createVaultFolder(trimmed);
      const { vaultPath } = get();
      if (vaultPath) {
        const nextTree = await bridge.listVaultTree(vaultPath);
        set({ tree: nextTree, statusMessage: `Created folder: ${trimmed}` });
        recordLocalTreeMutation(trimmed, 'present', vaultPath);
      }
    },

    renameEntry: async (fromPath: string, toPath: string) => {
      const normalizedFrom = fromPath.replace(/\/+$/, '') || fromPath;
      const matchesEntry = (target: string): boolean =>
        target === normalizedFrom || target.startsWith(`${normalizedFrom}/`);

      // Flush any unsynced editor buffers (e.g. LivePreview 150ms debounce or Reading block draft)
      // and persist dirty edits to disk before moving/renaming paths. Abort if any draft refuses/fails to commit.
      for (const hook of Array.from(beforeEntryRenameHooks)) {
        const hookResult = await hook(matchesEntry);
        if (hookResult === false) {
          throw new Error(
            'DRAFT_COMMIT_PENDING: 当前文档存在未提交或保存失败的编辑，请先处理后再移动或重命名'
          );
        }
      }

      const preRenameState = get();
      const dirtyPathsToFlush = new Set<string>();
      if (
        preRenameState.activePath &&
        matchesEntry(preRenameState.activePath) &&
        preRenameState.isDirty &&
        preRenameState.content !== preRenameState.savedContent
      ) {
        dirtyPathsToFlush.add(preRenameState.activePath);
      }
      for (const [key, tab] of Object.entries(preRenameState.tabDocs)) {
        if (
          matchesEntry(key) &&
          tab.isDirty &&
          tab.content !== tab.savedContent
        ) {
          dirtyPathsToFlush.add(key);
        }
      }
      for (const dirtyPath of dirtyPathsToFlush) {
        const saved = await get().saveDocumentSurgical(dirtyPath);
        if (!saved) {
          throw new Error(
            'SAVE_FAILED: 当前文档保存失败或存在外部冲突，已取消移动或重命名'
          );
        }
      }

      // Drain any in-flight surgical saves on the target file or folder subtree before renaming.
      await drainQueuedFileWrites(matchesEntry);

      const rawCanonicalTo = await bridge.renameVaultEntry(fromPath, toPath);
      const { vaultPath } = get();
      const fallbackTo =
        toPath.startsWith('/') || !vaultPath
          ? toPath.replace(/\/+$/, '') || toPath
          : `${vaultPath.replace(/\/+$/, '')}/${toPath.replace(/^\/+/, '')}`.replace(/\/+$/, '');
      const canonicalTo =
        typeof rawCanonicalTo === 'string' && rawCanonicalTo.trim()
          ? rawCanonicalTo.replace(/\/+$/, '') || rawCanonicalTo
          : fallbackTo;

      let nextTree = get().tree;
      if (vaultPath) {
        nextTree = await bridge.listVaultTree(vaultPath);
        set({ tree: nextTree });
        recordLocalTreeMutation(normalizedFrom, 'absent', vaultPath);
        recordLocalTreeMutation(canonicalTo, 'present', vaultPath);
      }

      const nextTreeIndex = getTreeNodeIndex(nextTree);
      const remapPath = (target: string): string => {
        if (!matchesEntry(target)) return target;
        const suffix = target.slice(normalizedFrom.length);
        const candidate = `${canonicalTo}${suffix}`;
        const matchedNode = nextTreeIndex.get(candidate);
        return matchedNode ? matchedNode.path : candidate;
      };

      const remapTransactions = (txs: UndoTransaction[]): UndoTransaction[] =>
        txs.map((tx) =>
          matchesEntry(tx.filePath)
            ? { ...tx, filePath: remapPath(tx.filePath) }
            : tx
        );

      const state = get();
      const hasMatch =
        Boolean(state.activePath && matchesEntry(state.activePath)) ||
        state.openTabs.some(matchesEntry) ||
        state.pinnedTabs.some(matchesEntry) ||
        Object.keys(state.tabDocs).some(matchesEntry) ||
        Object.keys(state.fileViewModes).some(matchesEntry) ||
        state.navHistory.some(matchesEntry);

      if (hasMatch) {
        const nextPinnedTabs = Array.from(
          new Set(state.pinnedTabs.map(remapPath))
        );
        const nextOpenTabs = normalizeTabOrder(
          state.openTabs.map(remapPath),
          nextPinnedTabs
        );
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

        const activeMatched = Boolean(
          state.activePath && matchesEntry(state.activePath)
        );
        const nextActivePath = state.activePath
          ? remapPath(state.activePath)
          : null;
        const nextNavHistory = state.navHistory.map(remapPath);

        set({
          openTabs: nextOpenTabs,
          pinnedTabs: nextPinnedTabs,
          tabDocs: nextTabDocs,
          fileViewModes: pruneFileViewModes(nextFileViewModes),
          activePath: nextActivePath,
          navHistory: nextNavHistory,
          undoStack: activeMatched
            ? remapTransactions(state.undoStack)
            : state.undoStack,
          redoStack: activeMatched
            ? remapTransactions(state.redoStack)
            : state.redoStack,
        });
        savePrefs(get());
      }

      clearModeSwitchViewportAnchor();
      for (const [key, viewState] of Array.from(tabEditorViewStateByPath.entries())) {
        if (matchesEntry(key)) {
          const nextKey = remapPath(key);
          tabEditorViewStateByPath.delete(key);
          tabEditorViewStateByPath.set(nextKey, viewState);
        }
      }
      for (const [key, hist] of Array.from(replacedTabHistoryByPath.entries())) {
        if (matchesEntry(key)) {
          const nextKey = remapPath(key);
          replacedTabHistoryByPath.delete(key);
          replacedTabHistoryByPath.set(nextKey, {
            ...hist,
            undoStack: hist.undoStack.map((tx) =>
              matchesEntry(tx.filePath)
                ? { ...tx, filePath: remapPath(tx.filePath) }
                : tx
            ),
            redoStack: hist.redoStack.map((tx) =>
              matchesEntry(tx.filePath)
                ? { ...tx, filePath: remapPath(tx.filePath) }
                : tx
            ),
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
    },

    moveEntry: async (sourcePath: string, destDirPath: string) => {
      const normalizedSource = sourcePath.trim().replace(/\/+$/, '');
      if (!normalizedSource) {
        return null;
      }

      const sourceNode = findTreeNode(get().tree, normalizedSource);
      if (
        normalizedSource.endsWith('.icloud') ||
        Boolean(sourceNode?.isIcloudPlaceholder)
      ) {
        get().notifyStatus('该文件尚未从 iCloud 下载，请先下载后再移动');
        return null;
      }

      const lastSlash = normalizedSource.lastIndexOf('/');
      const basename =
        lastSlash >= 0
          ? normalizedSource.slice(lastSlash + 1)
          : normalizedSource;
      if (!basename) {
        return null;
      }

      const { vaultPath } = get();
      const normalizedVault = vaultPath.replace(/\/+$/, '');
      const trimmedDest = destDirPath.trim().replace(/\/+$/, '');
      const resolvedDestDir =
        trimmedDest === '' || trimmedDest === normalizedVault
          ? normalizedVault
          : trimmedDest;

      if (
        resolvedDestDir === normalizedSource ||
        resolvedDestDir.startsWith(`${normalizedSource}/`)
      ) {
        get().notifyStatus('不能将文件夹移动到自身或子文件夹中');
        return null;
      }

      const toPath = resolvedDestDir
        ? `${resolvedDestDir}/${basename}`
        : basename;

      if (toPath === normalizedSource) {
        return normalizedSource;
      }

      const extractErrorCode = (err: unknown): string => {
        if (typeof err === 'object' && err !== null) {
          const obj = err as { code?: unknown; message?: unknown };
          if (typeof obj.code === 'string' && obj.code) {
            return obj.code.toUpperCase();
          }
          if (typeof obj.message === 'string') {
            const match = obj.message.match(
              /\b(ALREADY_EXISTS|INVALID_MOVE|NOT_A_DIRECTORY|NOT_FOUND|INVALID_PATH)\b/i
            );
            if (match) return match[1].toUpperCase();
          }
        }
        const text = err instanceof Error ? err.message : String(err);
        const match = text.match(
          /\b(ALREADY_EXISTS|INVALID_MOVE|NOT_A_DIRECTORY|NOT_FOUND|INVALID_PATH)\b/i
        );
        return match ? match[1].toUpperCase() : '';
      };

      let movedCanonicalPath: string | null = null;
      const captureMovedPath: EntryPathChangedHook = (from, to) => {
        if (from === normalizedSource) {
          movedCanonicalPath = to;
        }
      };
      entryPathChangedHooks.add(captureMovedPath);
      try {
        await get().renameEntry(normalizedSource, toPath);
        return movedCanonicalPath ?? toPath;
      } catch (err) {
        const code = extractErrorCode(err);
        if (code === 'ALREADY_EXISTS') {
          get().notifyStatus(`目标文件夹中已存在同名项「${basename}」`);
        } else if (code === 'INVALID_MOVE') {
          get().notifyStatus('不能将文件夹移动到自身或子文件夹中');
        } else if (code === 'NOT_A_DIRECTORY') {
          get().notifyStatus('目标路径不是有效的文件夹');
        } else {
          const detail =
            err instanceof Error
              ? err.message
              : typeof err === 'object' && err !== null && 'message' in err
                ? String((err as { message: unknown }).message)
                : String(err);
          get().notifyStatus(`移动失败：${detail}`);
        }
        return null;
      } finally {
        entryPathChangedHooks.delete(captureMovedPath);
      }
    },

    duplicateEntry: async (path: string): Promise<string | null> => {
      const normalizedPath = path.trim().replace(/\/+$/, '');
      if (!normalizedPath) return null;

      const node = findTreeNode(get().tree, normalizedPath);
      if (
        normalizedPath.endsWith('.icloud') ||
        Boolean(node?.isIcloudPlaceholder)
      ) {
        get().notifyStatus('该文件尚未从 iCloud 下载，请先下载后再创建副本');
        return null;
      }

      const matchesPath = (target: string): boolean =>
        target === normalizedPath;
      for (const hook of Array.from(beforeEntryRenameHooks)) {
        try {
          const hookResult = await hook(matchesPath);
          if (hookResult === false) {
            get().notifyStatus('当前文档存在未完成或保存失败的编辑，已取消创建副本');
            return null;
          }
        } catch (err) {
          console.error('[BeRead] beforeEntryRenameHook failed:', err);
          get().notifyStatus('当前文档存在未完成或保存失败的编辑，已取消创建副本');
          return null;
        }
      }

      const preDupState = get();
      const hasExternalConflict =
        preDupState.activePath === normalizedPath
          ? Boolean(preDupState.externalConflict)
          : Boolean(preDupState.tabDocs[normalizedPath]?.externalConflict);
      if (hasExternalConflict) {
        get().notifyStatus('当前文件存在外部修改冲突，请先解决冲突后再创建副本');
        return null;
      }

      const isTargetDirty =
        preDupState.activePath === normalizedPath
          ? preDupState.isDirty &&
            preDupState.content !== preDupState.savedContent
          : Boolean(
              preDupState.tabDocs[normalizedPath]?.isDirty &&
                preDupState.tabDocs[normalizedPath].content !==
                  preDupState.tabDocs[normalizedPath].savedContent
            );
      if (isTargetDirty) {
        const saved = await get().saveDocumentSurgical(normalizedPath);
        if (!saved) {
          get().notifyStatus('保存当前修改失败，已取消创建副本');
          return null;
        }
      } else {
        const pendingSave = surgicalSaveQueueByPath.get(normalizedPath);
        if (pendingSave) {
          const saved = await pendingSave.catch(() => false);
          if (!saved || isTabCurrentlyDirty(get(), normalizedPath)) {
            get().notifyStatus('保存当前修改失败，已取消创建副本');
            return null;
          }
        }
      }

      try {
        const res = await bridge.duplicateVaultFile(normalizedPath);
        const { vaultPath } = get();
        if (vaultPath) {
          const nextTree = await bridge.listVaultTree(vaultPath);
          set({ tree: nextTree });
          recordLocalTreeMutation(res.path, 'present', vaultPath);
        }
        await get().selectFile(res.path);
        get().notifyStatus('已创建副本');
        void get().refreshGitStatus();
        return res.path;
      } catch (err) {
        const { message, combined } = extractErrorCodeAndMessage(err);
        get().notifyStatus(`创建副本失败：${message || combined}`);
        return null;
      }
    },

    deleteEntry: async (path: string) => {
      const normalizedPath = path.replace(/\/+$/, '') || path;
      const matchesEntry = (target: string): boolean =>
        target === normalizedPath || target.startsWith(`${normalizedPath}/`);

      await get().runBeforeFlushHooks(normalizedPath);
      await drainQueuedFileWrites(matchesEntry);

      for (const key of Array.from(tabAccessOrder.keys())) {
        if (matchesEntry(key)) {
          tabAccessOrder.delete(key);
        }
      }

      await bridge.deleteVaultEntry(path);
      for (const key of Array.from(tabAccessOrder.keys())) {
        if (matchesEntry(key)) {
          tabAccessOrder.delete(key);
        }
      }
      for (const key of Array.from(tabEditorViewStateByPath.keys())) {
        if (matchesEntry(key)) {
          tabEditorViewStateByPath.delete(key);
        }
      }
      for (const key of Array.from(replacedTabHistoryByPath.keys())) {
        if (matchesEntry(key)) {
          replacedTabHistoryByPath.delete(key);
        }
      }

      const { vaultPath } = get();
      let nextTree = get().tree;
      if (vaultPath) {
        nextTree = await bridge.listVaultTree(vaultPath);
        set({ tree: nextTree });
        recordLocalTreeMutation(path, 'absent', vaultPath);
      }

      const latest = get();
      const activeWasPruned = Boolean(
        latest.activePath && matchesEntry(latest.activePath)
      );
      const prevActiveIndex = latest.activePath
        ? latest.openTabs.indexOf(latest.activePath)
        : -1;

      const nextOpenTabs = latest.openTabs.filter((p) => !matchesEntry(p));
      const nextPinnedTabs = latest.pinnedTabs.filter((p) => !matchesEntry(p));
      const nextTabDocs: Record<string, TabDocumentState> = {};
      for (const [key, tab] of Object.entries(latest.tabDocs)) {
        if (!matchesEntry(key)) {
          nextTabDocs[key] = tab;
        }
      }
      let fileViewModesPruned = false;
      const nextFileViewModes: Record<string, ViewMode> = {};
      for (const [key, mode] of Object.entries(latest.fileViewModes)) {
        if (matchesEntry(key)) {
          fileViewModesPruned = true;
        } else {
          nextFileViewModes[key] = mode;
        }
      }
      const nextNav = pruneNavHistory(
        latest.navHistory,
        latest.navIndex,
        matchesEntry
      );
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
          if (prunedAny) {
            savePrefs(get());
          }
        }
      } else {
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
              ? latest.openTabs
                  .slice(0, prevActiveIndex)
                  .filter((p) => !matchesEntry(p)).length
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
          nextTarget ? null : 'Deleted active entry'
        );
      }
      void get().refreshGitStatus();
    },

    revealInFinder: async (path: string) => {
      await bridge.revealInFinder(path);
    },

    notifyStatus: (message: string) => {
      set((state) => ({
        statusMessage: message,
        statusMessageSeq: state.statusMessageSeq + 1,
      }));
    },

    copyPath: async (path: string, mode: CopyPathMode) => {
      const node = findTreeNode(get().tree, path);
      const targetPath = node?.isIcloudPlaceholder
        ? toLogicalIcloudPath(path)
        : path;
      const formatted = formatDocumentPath(targetPath, get().vaultPath, mode);
      if (!formatted) {
        get().notifyStatus('复制路径失败：无效路径');
        return false;
      }
      const copied = await copyTextToClipboard(formatted);
      if (copied) {
        get().notifyStatus(
          mode === 'relative' ? '已复制相对路径' : '已复制绝对路径'
        );
        return true;
      }
      get().notifyStatus('复制路径失败，请重试');
      return false;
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
                    [targetVaultPath]: {
                      ...existing,
                      gitStatus: status,
                    },
                  },
                }
              : {}),
          };
        });
      } catch {
        if (get().vaultPath === targetVaultPath) {
          set({ gitStatus: null });
        }
      }
    },

    syncGit: async (message?: string) => {
      const result = await bridge.gitSync(message);
      await get().refreshGitStatus();
      const { vaultPath, activePath, isDirty } = get();
      if (vaultPath) {
        try {
          const nextTree = await bridge.listVaultTree(vaultPath);
          set({ tree: nextTree });
        } catch {
          // Ignore transient tree refresh failures
        }
      }
      if (activePath && !isDirty) {
        try {
          const diskDoc = await bridge.readDocument(activePath);
          const meta = extractFrontmatterMeta(diskDoc.content);
          const docPageWidth = isPageWidth(meta?.width)
            ? meta.width
            : undefined;
          set((state) => ({
            content: diskDoc.content,
            savedContent: diskDoc.content,
            lastDiskContent: diskDoc.content,
            sha256: diskDoc.sha256,
            isDirty: false,
            externalConflict: null,
            ...(docPageWidth !== undefined ? { pageWidth: docPageWidth } : {}),
            tabDocs: withSyncedActiveTab(state, {
              content: diskDoc.content,
              savedContent: diskDoc.content,
              lastDiskContent: diskDoc.content,
              sha256: diskDoc.sha256,
              isDirty: false,
              externalConflict: null,
              ...(docPageWidth !== undefined ? { pageWidth: docPageWidth } : {}),
            }),
          }));
        } catch {
          // Active file may have been removed by sync
        }
      }
      set((state) => {
        let changed = false;
        const nextTabDocs: Record<string, TabDocumentState> = {
          ...state.tabDocs,
        };
        for (const tabPath of state.openTabs) {
          if (tabPath === state.activePath) continue;
          const tab = nextTabDocs[tabPath];
          if (tab && !tab.isDirty && tab.loaded) {
            nextTabDocs[tabPath] = {
              ...tab,
              content: '',
              savedContent: '',
              lastDiskContent: '',
              sha256: '',
              loaded: false,
            };
            tabAccessOrder.delete(tabPath);
            changed = true;
          }
        }
        return changed ? { tabDocs: nextTabDocs } : {};
      });
      const resultMsg =
        (result as { message?: string } | undefined)?.message ??
        'Git sync complete';
      set({ statusMessage: resultMsg });
      return result;
    },

    setColorMode: (colorMode: ColorMode) => {
      set({ colorMode });
      savePrefs(get());
    },

    toggleColorMode: () => {
      set((state) => ({
        colorMode: state.colorMode === 'dark' ? 'light' : 'dark',
      }));
      savePrefs(get());
    },

    setPageWidth: (pageWidth: PageWidth) => {
      set((state) => ({
        pageWidth,
        tabDocs: state.activePath
          ? withSyncedActiveTab(state, { pageWidth })
          : state.tabDocs,
      }));
      savePrefs(get());
    },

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
        const sampled = activePath
          ? sampleActiveViewportForPath(activePath)
          : null;
        clearModeSwitchViewportAnchor();
        if (sampled) {
          modeSwitchViewportAnchor = sampled;
        }
      }
      if (activePath) {
        set((cur) => ({
          viewMode: nextMode,
          tabDocs: withSyncedActiveTab(cur, { viewMode: nextMode }),
          fileViewModes: setFileViewModeEntry(
            cur.fileViewModes,
            activePath,
            nextMode
          ),
        }));
        savePrefs(get());
      } else {
        set({ viewMode: nextMode });
      }
    },

    toggleLeftSidebar: () => {
      set((state) => ({ leftSidebarOpen: !state.leftSidebarOpen }));
      savePrefs(get());
    },

    setLeftSidebarOpen: (leftSidebarOpen: boolean) => {
      set({ leftSidebarOpen });
      savePrefs(get());
    },

    setSidebarWidth: (width: number) => {
      const clamped = clampSidebarWidth(width);
      set({ sidebarWidth: clamped });
      savePrefs(get());
    },

    setPanelOpacity: (opacity: number) => {
      const clamped = clampPanelOpacity(opacity);
      set({ panelOpacity: clamped });
      savePrefs(get());
    },

    setTopBarAutoHide: (topBarAutoHide: boolean) => {
      set({ topBarAutoHide });
      savePrefs(get());
    },

    setTreeSortOrder: (treeSortOrder: TreeSortOrder) => {
      set({ treeSortOrder });
      savePrefs(get());
    },

    setFocusMode: (enabled: boolean) => {
      const state = get();
      if (enabled === state.focusMode) return;
      if (enabled) {
        set({
          focusMode: true,
          preFocusLeftSidebarOpen: state.leftSidebarOpen,
          leftSidebarOpen: false,
        });
      } else {
        const restored = state.preFocusLeftSidebarOpen ?? true;
        set({
          focusMode: false,
          preFocusLeftSidebarOpen: null,
          leftSidebarOpen: restored,
        });
      }
    },

    toggleFocusMode: () => {
      get().setFocusMode(!get().focusMode);
    },

    requestScrollTarget: (target: Omit<PendingScrollTarget, 'seq'>) => {
      clearModeSwitchViewportAnchor();
      scrollTargetSeq += 1;
      set({
        pendingScrollTarget: {
          ...target,
          seq: scrollTargetSeq,
        },
      });
    },

    clearPendingScrollTarget: (seq?: number) => {
      set((state) => {
        if (!state.pendingScrollTarget) return {};
        if (seq !== undefined && state.pendingScrollTarget.seq !== seq) {
          return {};
        }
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
            ...(opts?.headingSlug !== undefined
              ? { headingSlug: opts.headingSlug }
              : {}),
            ...(opts?.highlightQuery !== undefined
              ? { highlightQuery: opts.highlightQuery }
              : {}),
            seq: scrollTargetSeq,
          },
        });
      }
    },

    openInPageFind: (opts?: { showReplace?: boolean; seedQuery?: string }) => {
      set((state) => ({
        inPageFind: {
          open: true,
          showReplace: Boolean(opts?.showReplace),
          seedQuery: opts?.seedQuery ?? '',
          openSeq: state.inPageFind.openSeq + 1,
        },
      }));
    },

    setInPageFindReplace: (showReplace: boolean) => {
      set((state) => ({
        inPageFind: {
          ...state.inPageFind,
          showReplace,
        },
      }));
    },

    closeInPageFind: () => {
      set((state) => ({
        inPageFind: {
          ...state.inPageFind,
          open: false,
        },
      }));
    },
  };
});
