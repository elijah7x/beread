import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core';
import type {
  AgentPermissionMode,
  AgentProviderCapabilities,
  AgentProviderId,
  AgentProviderInfo,
  AgentTurnRequest,
  AppUpdateSnapshot,
  DiskChangeEvent,
  ExternalFileEntry,
  FileBlockDiffs,
  FileTurnDiff,
  GitStatusInfo,
  GitSyncResult,
  LogEntry,
  LogInfo,
  LogLevel,
  PersistedChatSession,
  SearchMatch,
  StorageUsageInfo,
  SurgicalPatchRequest,
  TreeNode,
  TurnDiffsPayload,
  UnifiedAgentEvent,
  UpdateChannel,
  VaultAssetEntry,
  VaultChatStoreData,
  VaultInfo,
  VaultSummary,
} from '../types';
import type { ChatConversation } from '../stores/agentStore';
import {
  DEMO_VAULT_ROOT,
  createInitialDemoFilesMap,
} from './demoVault';
import { setCachedFrontendLogLevel } from './logger';

export interface DocumentReadResult {
  path: string;
  content: string;
  sha256: string;
  modifiedMs?: number | null;
}

export interface FileStatResult {
  path: string;
  relPath: string;
  sha256: string;
  byteLen: number;
  modifiedMs?: number | null;
  isIcloudPlaceholder: boolean;
}

export interface DocumentWriteResult {
  path: string;
  sha256: string;
}

export interface PatchDocumentResult {
  path: string;
  sha256: string;
}

export interface RevertTurnResult {
  turnId: string;
  revertedPaths: string[];
}

export type { FileTurnDiff } from '../types';

export type AgentTurnRequestWithModel = AgentTurnRequest & {
  model?: string | null;
  conversationId?: string;
  resumeSessionId?: string | null;
  handoff?: string | null;
  fallbackHandoff?: string | null;
  surface?: 'sidebar' | 'capsule';
};

export type SendAgentTurnRequest = AgentTurnRequestWithModel;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// In-memory Demo Vault state for browser preview (and virtual /DemoVault fallback).
let demoFilesCache: Map<string, string> | null = null;
const demoModifiedMs = new Map<string, number>();

function getDemoFiles(): Map<string, string> {
  if (!demoFilesCache) {
    demoFilesCache = createInitialDemoFilesMap();
    const baseTs = Date.now();
    let offset = 0;
    for (const filePath of demoFilesCache.keys()) {
      if (!demoModifiedMs.has(filePath)) {
        demoModifiedMs.set(filePath, baseTs - offset * 1000);
      }
      offset += 1;
    }
  }
  return demoFilesCache;
}
const demoBinaryAssets: Map<string, string> = new Map();
const demoFolders: Set<string> = new Set();
const demoBackups: Map<string, string> = new Map();
const demoSnapshots: Map<string, Map<string, string>> = new Map();
const demoTurnDiffs: Map<string, FileBlockDiffs[]> = new Map();
const demoAcceptedBlocks: Map<string, Set<string>> = new Map();
const demoWatchers: Set<{
  rootPath: string;
  onChanged: (events: DiskChangeEvent[]) => void;
}> = new Set();
const demoTurnDiffListeners: Set<(payload: TurnDiffsPayload) => void> = new Set();
interface CachedDemoSession {
  sessionId: string;
  providerId: AgentProviderId;
  vaultPath: string;
  conversationKey: string;
  model: string | null;
  permissionMode: AgentPermissionMode;
}

const demoSessions = new Map<string, CachedDemoSession>();
const activeSimulatedTurns: Map<
  string,
  { cancelled: boolean; timers: ReturnType<typeof setTimeout>[] }
> = new Map();

let activeVaultRoot = '';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function isDemoPath(path: string): boolean {
  return path === DEMO_VAULT_ROOT || path.startsWith(`${DEMO_VAULT_ROOT}/`);
}

function shouldUseTauriForPath(path?: string): boolean {
  if (!isTauriRuntime()) return false;
  if (path !== undefined) {
    if (isDemoPath(path)) return false;
    if (!path.startsWith('/') && isDemoPath(activeVaultRoot)) return false;
    return true;
  }
  return !isDemoPath(activeVaultRoot);
}

function resolveDemoPath(relOrAbsPath: string): string {
  const trimmed = relOrAbsPath.trim();
  if (!trimmed) {
    throw new Error('Path cannot be empty');
  }
  const raw = isDemoPath(trimmed)
    ? trimmed
    : `${DEMO_VAULT_ROOT}/${trimmed.replace(/^\/+/, '')}`;
  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new Error(`Parent directory traversal ('..') is forbidden: ${relOrAbsPath}`);
    }
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

function toDemoRelPath(absPath: string, rootPath = DEMO_VAULT_ROOT): string {
  const prefix = rootPath.endsWith('/') ? rootPath : `${rootPath}/`;
  return absPath.startsWith(prefix) ? absPath.slice(prefix.length) : absPath;
}

function isMarkdownFilename(name: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(name);
}

async function computeSha256Hex(content: string): Promise<string> {
  const bytes = textEncoder.encode(content);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // Deterministic fallback hash if Web Crypto subtle is unavailable.
  let h1 = 0xdeadbeef ^ bytes.length;
  let h2 = 0x41c6ce57 ^ bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    const ch = bytes[i];
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, '0') +
    (h1 >>> 0).toString(16).padStart(8, '0')
  );
}

function notifyDemoWatchers(
  changedPaths: string[],
  kind: 'modified' | 'deleted' = 'modified'
): void {
  if (changedPaths.length === 0) return;
  for (const watcher of demoWatchers) {
    const relevant = changedPaths.filter(
      (p) => p === watcher.rootPath || p.startsWith(`${watcher.rootPath}/`)
    );
    if (relevant.length > 0) {
      const events = relevant.map(
        (p) =>
          ({
            kind,
            path: p,
            relPath: toDemoRelPath(p, watcher.rootPath),
            vaultRoot: watcher.rootPath,
          }) as unknown as DiskChangeEvent
      );
      watcher.onChanged(events);
    }
  }
}

function ensureDemoParentFolders(absFilePath: string): void {
  const prefix = `${DEMO_VAULT_ROOT}/`;
  if (!absFilePath.startsWith(prefix)) return;
  const rel = absFilePath.slice(prefix.length);
  const segments = rel.split('/').filter(Boolean);
  let cursor = DEMO_VAULT_ROOT;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = `${cursor}/${segments[i]}`;
    demoFolders.add(cursor);
  }
}

function buildDemoTree(rootPath: string): TreeNode[] {
  const normalizedRoot = rootPath.replace(/\/+$/, '') || DEMO_VAULT_ROOT;
  const prefix = `${normalizedRoot}/`;

  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: TreeNode[];
  }

  const rootDir: MutableDir = {
    name: '',
    path: normalizedRoot,
    dirs: new Map(),
    files: [],
  };

  const ensureDirNode = (segments: string[]): MutableDir => {
    let cur = rootDir;
    let curPath = normalizedRoot;
    for (const seg of segments) {
      curPath = `${curPath}/${seg}`;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: curPath, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    return cur;
  };

  for (const folderPath of demoFolders) {
    if (folderPath.startsWith(prefix)) {
      const rel = folderPath.slice(prefix.length);
      const segs = rel.split('/').filter(Boolean);
      if (segs.length > 0) {
        ensureDirNode(segs);
      }
    }
  }

  const demoFiles = getDemoFiles();
  for (const [filePath, content] of demoFiles.entries()) {
    if (filePath.startsWith(prefix)) {
      const rel = filePath.slice(prefix.length);
      const segs = rel.split('/').filter(Boolean);
      if (segs.length === 0) continue;
      const fileName = segs[segs.length - 1];
      const parent = ensureDirNode(segs.slice(0, -1));
      parent.files.push({
        name: fileName,
        path: filePath,
        isDir: false,
        isMarkdown: isMarkdownFilename(fileName),
        isIcloudPlaceholder: false,
        modifiedMs: demoModifiedMs.get(filePath),
        size: textEncoder.encode(content).length,
      });
    }
  }

  const finalize = (dir: MutableDir, isRoot: boolean): TreeNode[] => {
    const dirNodes: TreeNode[] = Array.from(dir.dirs.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((sub) => ({
        name: sub.name,
        path: sub.path,
        isDir: true,
        isMarkdown: false,
        isIcloudPlaceholder: false,
        children: finalize(sub, false),
      }));

    const fileNodes = [...dir.files].sort((a, b) => {
      if (isRoot) {
        const priority = (name: string) =>
          name === '产品研究路书（回溯）.md'
            ? 0
            : name === 'Welcome to BeRead.md'
              ? 1
              : 2;
        const pa = priority(a.name);
        const pb = priority(b.name);
        if (pa !== pb) return pa - pb;
      }
      return a.name.localeCompare(b.name);
    });

    return [...dirNodes, ...fileNodes];
  };

  return finalize(rootDir, true);
}

export async function pickVaultFolder(): Promise<string | null> {
  if (isTauriRuntime()) {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      title: 'Open Markdown Vault',
    });
    if (typeof selected === 'string') {
      return selected;
    }
    return null;
  }

  return DEMO_VAULT_ROOT;
}

export async function openVault(path: string): Promise<VaultInfo> {
  if (isTauriRuntime() && !isDemoPath(path)) {
    const info = await invoke<VaultInfo>('open_vault', { path });
    activeVaultRoot = info.rootPath || path;
    return info;
  }

  activeVaultRoot = DEMO_VAULT_ROOT;
  return {
    rootPath: DEMO_VAULT_ROOT,
    name: 'DemoVault',
    isIcloudDrive: false,
  };
}

function synthesizeDemoVaultSummary(path: string): VaultSummary {
  const trimmed = path.replace(/\/+$/, '') || path;
  const lastSegment = trimmed.split('/').filter(Boolean).pop() || trimmed;
  return {
    path,
    rootPath: path,
    name: lastSegment,
    exists: true,
    isIcloudDrive: path.includes('com~apple~CloudDocs'),
    gitStatus: null,
  };
}

export async function inspectVaults(paths: string[]): Promise<VaultSummary[]> {
  if (paths.length === 0) return [];

  if (isTauriRuntime()) {
    const nonDemoPaths = paths.filter((p) => !isDemoPath(p));
    if (nonDemoPaths.length === 0) {
      return paths.map(synthesizeDemoVaultSummary);
    }

    const inspected = await invoke<VaultSummary[]>('inspect_vaults', {
      paths: nonDemoPaths,
    });
    const byPath = new Map<string, VaultSummary>();
    for (const item of inspected) {
      byPath.set(item.path, item);
    }

    let nonDemoCursor = 0;
    return paths.map((p) => {
      if (isDemoPath(p)) {
        return synthesizeDemoVaultSummary(p);
      }
      const positional = inspected[nonDemoCursor];
      nonDemoCursor += 1;
      if (
        positional &&
        (positional.path === p || inspected.length === nonDemoPaths.length)
      ) {
        return positional;
      }
      const matched = byPath.get(p);
      if (matched) {
        return matched;
      }
      const fallback = synthesizeDemoVaultSummary(p);
      return { ...fallback, exists: false };
    });
  }

  return paths.map(synthesizeDemoVaultSummary);
}

export async function listVaultTree(rootPath: string): Promise<TreeNode[]> {
  if (isTauriRuntime() && !isDemoPath(rootPath)) {
    interface RustVaultEntry {
      name: string;
      path: string;
      absPath: string;
      isDir: boolean;
      isMarkdown?: boolean;
      isIcloudPlaceholder?: boolean;
      size?: number;
      modifiedMs?: number;
      children: RustVaultEntry[];
    }
    const mapEntries = (entries: RustVaultEntry[]): TreeNode[] =>
      entries.map((entry) => ({
        name: entry.name,
        path: entry.absPath || entry.path,
        isDir: entry.isDir,
        isMarkdown: entry.isMarkdown ?? isMarkdownFilename(entry.name),
        isIcloudPlaceholder: entry.isIcloudPlaceholder ?? false,
        modifiedMs: entry.modifiedMs,
        size: entry.size,
        children: entry.isDir ? mapEntries(entry.children ?? []) : undefined,
      }));
    const raw = await invoke<RustVaultEntry[]>('list_vault_tree');
    return mapEntries(raw);
  }

  return buildDemoTree(rootPath);
}

export async function readDocument(path: string): Promise<DocumentReadResult> {
  if (shouldUseTauriForPath(path)) {
    return invoke<DocumentReadResult>('read_vault_file', { path });
  }

  const absPath = resolveDemoPath(path);
  const content = getDemoFiles().get(absPath);
  if (content === undefined) {
    throw new Error(`Demo document not found: ${path}`);
  }
  const sha256 = await computeSha256Hex(content);
  return {
    path: absPath,
    content,
    sha256,
    modifiedMs: demoModifiedMs.get(absPath) ?? null,
  };
}

export async function statVaultFile(
  path: string
): Promise<FileStatResult | null> {
  if (shouldUseTauriForPath(path)) {
    return invoke<FileStatResult | null>('stat_vault_file', { path });
  }

  const absPath = resolveDemoPath(path);
  const content = getDemoFiles().get(absPath);
  if (content === undefined) {
    return null;
  }
  const sha256 = await computeSha256Hex(content);
  return {
    path: absPath,
    relPath: toDemoRelPath(absPath),
    sha256,
    byteLen: textEncoder.encode(content).length,
    modifiedMs: demoModifiedMs.get(absPath) ?? null,
    isIcloudPlaceholder: false,
  };
}

export async function writeDocumentAtomic(
  path: string,
  content: string,
  expectedSha256?: string
): Promise<DocumentWriteResult> {
  if (shouldUseTauriForPath(path)) {
    return invoke<DocumentWriteResult>('write_vault_file', {
      path,
      content,
      expectedSha256: expectedSha256 ?? null,
    });
  }

  const demoFiles = getDemoFiles();
  const absPath = resolveDemoPath(path);
  if (expectedSha256) {
    const existing = demoFiles.get(absPath);
    if (existing !== undefined) {
      const currentSha = await computeSha256Hex(existing);
      if (currentSha !== expectedSha256) {
        throw new Error(
          'CONFLICT: File changed on disk since last read; refusing to overwrite'
        );
      }
    }
  }

  ensureDemoParentFolders(absPath);
  demoFiles.set(absPath, content);
  demoModifiedMs.set(absPath, Date.now());
  const sha256 = await computeSha256Hex(content);
  return { path: absPath, sha256 };
}

export async function patchDocumentBytes(
  patch: SurgicalPatchRequest,
  expectedBaseSha256?: string
): Promise<PatchDocumentResult> {
  if (shouldUseTauriForPath(patch.filePath)) {
    const res = await invoke<{ path: string; newSha256: string }>(
      'surgical_patch_file',
      {
        patch: {
          filePath: patch.filePath,
          blockId: 'html-block',
          nodeId: 'text-node',
          startByte: patch.startByte,
          endByte: patch.endByte,
          expectedOldUtf8: patch.expectedOldUtf8,
          newUtf8: patch.newUtf8,
          expectedBaseSha256: expectedBaseSha256 ?? null,
        },
      }
    );
    return { path: res.path, sha256: res.newSha256 };
  }

  const demoFiles = getDemoFiles();
  const absPath = resolveDemoPath(patch.filePath);
  const current = demoFiles.get(absPath);
  if (current === undefined) {
    throw new Error(`Demo document not found: ${patch.filePath}`);
  }

  if (expectedBaseSha256) {
    const currentSha = await computeSha256Hex(current);
    if (currentSha !== expectedBaseSha256) {
      throw new Error(
        'CONFLICT: Base file hash mismatch; document modified externally before patch'
      );
    }
  }

  const fileBytes = textEncoder.encode(current);
  if (
    patch.startByte < 0 ||
    patch.endByte < patch.startByte ||
    patch.endByte > fileBytes.length
  ) {
    throw new Error(
      `Invalid byte range [${patch.startByte}, ${patch.endByte}) for ${patch.filePath} (len=${fileBytes.length})`
    );
  }

  const currentSliceText = textDecoder.decode(
    fileBytes.subarray(patch.startByte, patch.endByte)
  );
  if (currentSliceText !== patch.expectedOldUtf8) {
    throw new Error(
      `Optimistic lock mismatch at [${patch.startByte}, ${patch.endByte}): expected "${patch.expectedOldUtf8}", found "${currentSliceText}"`
    );
  }

  const replacementBytes = textEncoder.encode(patch.newUtf8);
  const nextBytes = new Uint8Array(
    fileBytes.length - (patch.endByte - patch.startByte) + replacementBytes.length
  );
  nextBytes.set(fileBytes.subarray(0, patch.startByte), 0);
  nextBytes.set(replacementBytes, patch.startByte);
  nextBytes.set(
    fileBytes.subarray(patch.endByte),
    patch.startByte + replacementBytes.length
  );

  const nextContent = textDecoder.decode(nextBytes);
  demoFiles.set(absPath, nextContent);
  demoModifiedMs.set(absPath, Date.now());
  const sha256 = await computeSha256Hex(nextContent);
  return { path: absPath, sha256 };
}

export async function createVaultFile(
  relPath: string,
  content = ''
): Promise<DocumentWriteResult> {
  if (shouldUseTauriForPath(relPath)) {
    return invoke<DocumentWriteResult>('create_vault_file', {
      path: relPath,
      content,
    });
  }

  const demoFiles = getDemoFiles();
  const absPath = resolveDemoPath(relPath);
  if (demoFiles.has(absPath)) {
    throw new Error(`File already exists: ${relPath}`);
  }
  ensureDemoParentFolders(absPath);
  demoFiles.set(absPath, content);
  demoModifiedMs.set(absPath, Date.now());
  const sha256 = await computeSha256Hex(content);
  notifyDemoWatchers([absPath], 'modified');
  return { path: absPath, sha256 };
}

export async function createVaultFolder(relPath: string): Promise<void> {
  if (shouldUseTauriForPath(relPath)) {
    await invoke('create_vault_folder', { relPath });
    return;
  }

  const absPath = resolveDemoPath(relPath);
  ensureDemoParentFolders(`${absPath}/placeholder`);
  demoFolders.add(absPath);
  notifyDemoWatchers([absPath], 'modified');
}

export async function renameVaultEntry(
  fromPath: string,
  toPath: string
): Promise<string> {
  if (shouldUseTauriForPath(fromPath) && shouldUseTauriForPath(toPath)) {
    return invoke<string>('rename_vault_entry', { fromPath, toPath });
  }

  const fromAbs = resolveDemoPath(fromPath);
  const toAbs = resolveDemoPath(toPath);

  if (fromAbs === DEMO_VAULT_ROOT) {
    const err = new Error(
      'INVALID_PATH: Cannot rename vault root directory'
    ) as Error & { code: string };
    err.code = 'INVALID_PATH';
    throw err;
  }
  if (toAbs === DEMO_VAULT_ROOT) {
    const err = new Error(
      'INVALID_PATH: Target path cannot be vault root directory'
    ) as Error & { code: string };
    err.code = 'INVALID_PATH';
    throw err;
  }

  const demoFiles = getDemoFiles();
  const fromIsFile = demoFiles.has(fromAbs);
  const fromPrefix = `${fromAbs}/`;
  const fromIsFolder =
    !fromIsFile &&
    (demoFolders.has(fromAbs) ||
      Array.from(demoFiles.keys()).some((k) => k.startsWith(fromPrefix)) ||
      Array.from(demoFolders).some((f) => f.startsWith(fromPrefix)));

  if (!fromIsFile && !fromIsFolder) {
    const err = new Error(
      `NOT_FOUND: Source entry not found: ${fromPath}`
    ) as Error & { code: string };
    err.code = 'NOT_FOUND';
    throw err;
  }

  if (fromAbs === toAbs) {
    return toAbs;
  }

  if (fromIsFolder && toAbs.startsWith(fromPrefix)) {
    const err = new Error(
      'INVALID_MOVE: Cannot move a folder into itself or a subfolder'
    ) as Error & { code: string };
    err.code = 'INVALID_MOVE';
    throw err;
  }

  const toPrefix = `${toAbs}/`;
  const toExists =
    demoFiles.has(toAbs) ||
    demoFolders.has(toAbs) ||
    Array.from(demoFiles.keys()).some((k) => k.startsWith(toPrefix)) ||
    Array.from(demoFolders).some((f) => f.startsWith(toPrefix));

  if (toExists) {
    const err = new Error(
      `ALREADY_EXISTS: Destination already exists: ${toPath}`
    ) as Error & { code: string };
    err.code = 'ALREADY_EXISTS';
    throw err;
  }

  // Reject destination whose parent path is an existing file.
  const relTo = toDemoRelPath(toAbs, DEMO_VAULT_ROOT);
  const toSegments = relTo.split('/').filter(Boolean);
  let ancestorCursor = DEMO_VAULT_ROOT;
  for (let i = 0; i < toSegments.length - 1; i++) {
    ancestorCursor = `${ancestorCursor}/${toSegments[i]}`;
    if (demoFiles.has(ancestorCursor)) {
      const err = new Error(
        `NOT_A_DIRECTORY: Destination parent is not a directory: ${ancestorCursor}`
      ) as Error & { code: string };
      err.code = 'NOT_A_DIRECTORY';
      throw err;
    }
  }

  if (fromIsFile) {
    const existing = demoFiles.get(fromAbs)!;
    demoFiles.delete(fromAbs);
    demoModifiedMs.delete(fromAbs);
    ensureDemoParentFolders(toAbs);
    demoFiles.set(toAbs, existing);
    demoModifiedMs.set(toAbs, Date.now());
    notifyDemoWatchers([fromAbs], 'deleted');
    notifyDemoWatchers([toAbs], 'modified');
    return toAbs;
  }

  const movedFiles: Array<[string, string]> = [];
  for (const [k, v] of Array.from(demoFiles.entries())) {
    if (k.startsWith(fromPrefix)) {
      const nextPath = `${toAbs}/${k.slice(fromPrefix.length)}`;
      movedFiles.push([k, nextPath]);
      demoFiles.delete(k);
      demoModifiedMs.delete(k);
      demoFiles.set(nextPath, v);
      demoModifiedMs.set(nextPath, Date.now());
    }
  }

  const nextFolders: string[] = [];
  for (const folder of Array.from(demoFolders)) {
    if (folder === fromAbs || folder.startsWith(fromPrefix)) {
      demoFolders.delete(folder);
      const suffix = folder === fromAbs ? '' : folder.slice(fromAbs.length);
      nextFolders.push(`${toAbs}${suffix}`);
    }
  }
  for (const folder of nextFolders) {
    demoFolders.add(folder);
  }
  ensureDemoParentFolders(`${toAbs}/placeholder`);

  if (movedFiles.length > 0) {
    notifyDemoWatchers(
      movedFiles.map(([oldP]) => oldP),
      'deleted'
    );
    notifyDemoWatchers(
      movedFiles.map(([, newP]) => newP),
      'modified'
    );
  } else {
    notifyDemoWatchers([fromAbs], 'deleted');
    notifyDemoWatchers([toAbs], 'modified');
  }

  return toAbs;
}

export async function deleteVaultEntry(path: string): Promise<void> {
  if (shouldUseTauriForPath(path)) {
    await invoke('delete_vault_entry', { path });
    return;
  }

  const demoFiles = getDemoFiles();
  const absPath = resolveDemoPath(path);
  const deletedPaths: string[] = [];

  if (demoFiles.delete(absPath)) {
    demoModifiedMs.delete(absPath);
    deletedPaths.push(absPath);
  }

  const prefix = `${absPath}/`;
  for (const k of Array.from(demoFiles.keys())) {
    if (k.startsWith(prefix)) {
      demoFiles.delete(k);
      demoModifiedMs.delete(k);
      deletedPaths.push(k);
    }
  }

  for (const folder of Array.from(demoFolders)) {
    if (folder === absPath || folder.startsWith(prefix)) {
      demoFolders.delete(folder);
    }
  }

  if (deletedPaths.length > 0) {
    notifyDemoWatchers(deletedPaths, 'deleted');
  }
}

export async function deleteEmptyVaultDir(path: string): Promise<boolean> {
  if (shouldUseTauriForPath(path)) {
    return invoke<boolean>('delete_empty_vault_dir', { path });
  }

  const absPath = resolveDemoPath(path);
  if (absPath === DEMO_VAULT_ROOT) return false;
  const prefix = `${absPath}/`;
  const demoFiles = getDemoFiles();
  for (const k of demoFiles.keys()) {
    if (k === absPath || k.startsWith(prefix)) return false;
  }
  for (const k of demoBinaryAssets.keys()) {
    if (k === absPath || k.startsWith(prefix)) return false;
  }
  for (const f of demoFolders) {
    if (f !== absPath && f.startsWith(prefix)) return false;
  }
  return demoFolders.delete(absPath);
}

export async function duplicateVaultFile(
  path: string
): Promise<DocumentWriteResult> {
  if (shouldUseTauriForPath(path)) {
    return invoke<DocumentWriteResult>('duplicate_vault_file', { path });
  }

  const demoFiles = getDemoFiles();
  const absPath = resolveDemoPath(path);
  const content = demoFiles.get(absPath);
  if (content === undefined) {
    const prefix = `${absPath}/`;
    const isFolder =
      absPath === DEMO_VAULT_ROOT ||
      demoFolders.has(absPath) ||
      Array.from(demoFiles.keys()).some((k) => k.startsWith(prefix)) ||
      Array.from(demoFolders).some((f) => f.startsWith(prefix));
    if (isFolder) {
      const err = new Error(
        `IS_A_DIRECTORY: Cannot duplicate a directory: ${path}`
      ) as Error & { code: string };
      err.code = 'IS_A_DIRECTORY';
      throw err;
    }
    const err = new Error(
      `NOT_FOUND: Source file not found: ${path}`
    ) as Error & { code: string };
    err.code = 'NOT_FOUND';
    throw err;
  }

  const lastSlash = absPath.lastIndexOf('/');
  const parentDir = lastSlash > 0 ? absPath.slice(0, lastSlash) : DEMO_VAULT_ROOT;
  const fileName = lastSlash >= 0 ? absPath.slice(lastSlash + 1) : absPath;
  const dotIdx = fileName.lastIndexOf('.');
  const rawStem =
    dotIdx > 0 && dotIdx < fileName.length - 1
      ? fileName.slice(0, dotIdx)
      : fileName;
  const ext =
    dotIdx > 0 && dotIdx < fileName.length - 1 ? fileName.slice(dotIdx) : '';
  const stripped = rawStem.replace(/ 副本(?: \d+)?$/, '');
  const baseStem = stripped.length > 0 ? stripped : rawStem;

  let destAbs: string | null = null;
  for (let idx = 1; idx <= 9999; idx += 1) {
    const candidateName =
      idx === 1 ? `${baseStem} 副本${ext}` : `${baseStem} 副本 ${idx}${ext}`;
    const candidateAbs = `${parentDir}/${candidateName}`;
    if (!demoFiles.has(candidateAbs) && !demoFolders.has(candidateAbs)) {
      destAbs = candidateAbs;
      break;
    }
  }
  if (!destAbs) {
    const err = new Error(
      'ALREADY_EXISTS: Could not find an available duplicate filename'
    ) as Error & { code: string };
    err.code = 'ALREADY_EXISTS';
    throw err;
  }

  ensureDemoParentFolders(destAbs);
  demoFiles.set(destAbs, content);
  demoModifiedMs.set(destAbs, Date.now());
  const sha256 = await computeSha256Hex(content);
  notifyDemoWatchers([destAbs], 'modified');
  return { path: destAbs, sha256 };
}

export async function readVaultBinaryBase64(
  path: string
): Promise<string | null> {
  if (shouldUseTauriForPath(path)) {
    try {
      return await invoke<string>('read_vault_binary_base64', { path });
    } catch {
      return null;
    }
  }

  try {
    const absPath = resolveDemoPath(path);
    const dataUrl = demoBinaryAssets.get(absPath);
    if (!dataUrl) return null;
    const marker = ';base64,';
    const idx = dataUrl.indexOf(marker);
    return idx >= 0 ? dataUrl.slice(idx + marker.length) : null;
  } catch {
    return null;
  }
}

export async function exportHtmlDocument(
  defaultName: string,
  htmlContent: string
): Promise<string | null> {
  if (isTauriRuntime()) {
    return invoke<string | null>('export_html_document', {
      defaultName,
      htmlContent,
    });
  }

  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return null;
  }

  const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = defaultName;
    anchor.style.display = 'none';
    document.body?.appendChild(anchor);
    anchor.click();
    document.body?.removeChild(anchor);
    return defaultName;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function printCurrentWindow(): Promise<void> {
  if (isTauriRuntime()) {
    try {
      await invoke('print_document');
      return;
    } catch {
      // Fall back to window.print() if native print command fails.
    }
  }
  if (typeof window !== 'undefined' && typeof window.print === 'function') {
    window.print();
  }
}

export async function revealInFinder(path: string): Promise<void> {
  if (shouldUseTauriForPath(path)) {
    await invoke('reveal_in_finder', { path });
  }
}

export async function downloadIcloudFile(path: string): Promise<void> {
  if (shouldUseTauriForPath(path)) {
    await invoke('download_icloud_file', { path });
  }
}

export async function searchVault(query: string): Promise<SearchMatch[]> {
  if (shouldUseTauriForPath()) {
    return invoke<SearchMatch[]>('search_vault', { query });
  }

  const needle = query.trim().toLowerCase();
  if (!needle) return [];

  const matches: SearchMatch[] = [];
  const demoFiles = getDemoFiles();
  for (const [filePath, content] of demoFiles.entries()) {
    const name = filePath.split('/').pop() ?? filePath;
    const relPath = toDemoRelPath(filePath);
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      if (lineText.toLowerCase().includes(needle) || name.toLowerCase().includes(needle)) {
        matches.push({
          path: filePath,
          relPath,
          name,
          line: i + 1,
          lineNumber: i + 1,
          snippet: lineText.trim().slice(0, 200),
          excerpt: lineText.trim().slice(0, 200),
        } as unknown as SearchMatch);
        if (matches.length >= 100) {
          return matches;
        }
        if (name.toLowerCase().includes(needle) && !lineText.toLowerCase().includes(needle)) {
          break;
        }
      }
    }
  }
  return matches;
}

export async function saveUnsavedBackup(
  path: string,
  content: string
): Promise<string> {
  if (shouldUseTauriForPath(path)) {
    return invoke<string>('save_unsaved_backup', { path, content });
  }

  const stem =
    (path.split('/').pop() ?? 'untitled').replace(/\.[^.]+$/, '') || 'untitled';
  const backupPath = `${DEMO_VAULT_ROOT}/.beread/snapshots/unsaved-${Date.now()}-${stem}.md`;
  demoBackups.set(backupPath, content);
  return backupPath;
}

export async function gitStatus(vaultPath?: string): Promise<GitStatusInfo> {
  if (shouldUseTauriForPath(vaultPath)) {
    return invoke<GitStatusInfo>('git_status', {
      vaultPath: vaultPath ?? null,
    });
  }

  return {
    isRepo: false,
    branch: null,
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    hasRemote: false,
  } as unknown as GitStatusInfo;
}

export async function gitSync(
  message?: string,
  vaultPath?: string
): Promise<GitSyncResult> {
  if (shouldUseTauriForPath(vaultPath)) {
    return invoke<GitSyncResult>('git_sync', {
      message: message ?? null,
      vaultPath: vaultPath ?? null,
    });
  }

  return {
    ok: true,
    committed: false,
    pushed: false,
    pulled: false,
    summary: 'DemoVault (Git sync unavailable in browser preview)',
    message: 'DemoVault (Git sync unavailable in browser preview)',
  } as unknown as GitSyncResult;
}

export async function registerExternalFiles(
  paths: string[]
): Promise<ExternalFileEntry[]> {
  if (isTauriRuntime()) {
    return invoke<ExternalFileEntry[]>('register_external_files', { paths });
  }

  const demoFiles = getDemoFiles();
  const seen = new Set<string>();
  const entries: ExternalFileEntry[] = [];
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    const normalized = trimmed.replace(/\\/g, '/');
    const lastSlash = normalized.lastIndexOf('/');
    const name = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
    if (!isMarkdownFilename(name)) continue;
    seen.add(trimmed);
    const parentDir = lastSlash > 0 ? normalized.slice(0, lastSlash) : '/';
    const existingContent = demoFiles.get(trimmed);
    entries.push({
      path: trimmed,
      name,
      parentDir,
      sizeBytes:
        existingContent !== undefined
          ? textEncoder.encode(existingContent).length
          : 0,
      modifiedMs: demoModifiedMs.get(trimmed) ?? Date.now(),
    });
  }
  return entries;
}

export async function unregisterExternalFile(path: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('unregister_external_file', { path });
  }
}

export async function watchExternalFiles(paths: string[]): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('watch_external_files', { paths });
  }
}

export async function takePendingOpenedFiles(): Promise<string[]> {
  if (isTauriRuntime()) {
    return invoke<string[]>('take_pending_opened_files');
  }
  return [];
}

const SAFE_MEDIA_ASSET_NAME_RE =
  /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|heic|heif|ico|jfif|mp4|mov|webm|m4v|mkv|avi|ogv|3gp|mp3|wav|m4a|ogg|flac|aac|opus|weba|aiff?|pdf)$/i;

export const MAX_PASTED_MEDIA_BYTES = 256 * 1024 * 1024;

export async function writeLooseAsset(
  fileName: string,
  base64Data: string,
  notePath?: string
): Promise<string> {
  if (isTauriRuntime()) {
    return invoke<string>('write_loose_asset', {
      fileName,
      base64Data,
      notePath: notePath ?? null,
    });
  }

  const safeName = fileName.split(/[\\/]/).pop() || `asset-${nextUniqueAssetSuffix()}`;
  const absPath = resolveDemoPath(`loose-assets/${safeName}`);
  ensureDemoParentFolders(absPath);
  const mime = inferMimeFromExtension(safeName);
  const dataUrl = `data:${mime};base64,${base64Data}`;
  demoBinaryAssets.set(absPath, dataUrl);
  demoModifiedMs.set(absPath, Date.now());
  return dataUrl;
}

export async function listVaultAssets(): Promise<VaultAssetEntry[]> {
  if (shouldUseTauriForPath()) {
    return invoke<VaultAssetEntry[]>('list_vault_assets');
  }

  const entries: VaultAssetEntry[] = [];
  for (const [absPath, dataUrl] of demoBinaryAssets.entries()) {
    const relPath = toDemoRelPath(absPath);
    const name = absPath.split('/').pop() ?? absPath;
    if (!SAFE_MEDIA_ASSET_NAME_RE.test(name)) continue;
    const marker = ';base64,';
    const b64Idx = dataUrl.indexOf(marker);
    const b64Len = b64Idx >= 0 ? dataUrl.length - (b64Idx + marker.length) : 0;
    const sizeBytes = Math.floor((b64Len * 3) / 4);
    entries.push({
      path: absPath,
      relPath,
      name,
      sizeBytes,
      modifiedMs: demoModifiedMs.get(absPath) ?? null,
      inRootAssets: relPath.startsWith('assets/'),
    });
  }
  entries.sort(
    (a, b) =>
      a.relPath.toLowerCase().localeCompare(b.relPath.toLowerCase()) ||
      a.relPath.localeCompare(b.relPath)
  );
  return entries;
}

function resolveRelativeFsPath(baseDir: string, relPath: string): string {
  const baseParts = baseDir.replace(/\/+$/, '').split('/').filter(Boolean);
  const relParts = relPath.split('/');
  const stack = [...baseParts];
  for (const seg of relParts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return '/' + stack.join('/');
}

const SYSTEM_ABSOLUTE_ROOT_PREFIXES = [
  '/Users/',
  '/Volumes/',
  '/private/',
  '/tmp/',
  '/var/',
  '/Applications/',
  '/System/',
];

function resolveRootAssetPath(decodedPath: string, vaultPath: string): string {
  const normalizedVault = vaultPath.replace(/\/+$/, '');
  if (!normalizedVault) {
    return decodedPath;
  }
  if (
    decodedPath === normalizedVault ||
    decodedPath.startsWith(`${normalizedVault}/`) ||
    SYSTEM_ABSOLUTE_ROOT_PREFIXES.some((prefix) =>
      decodedPath.startsWith(prefix)
    )
  ) {
    return decodedPath;
  }
  const relSegments: string[] = [];
  for (const seg of decodedPath.slice(1).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (relSegments.length > 0) relSegments.pop();
    } else {
      relSegments.push(seg);
    }
  }
  return relSegments.length > 0
    ? `${normalizedVault}/${relSegments.join('/')}`
    : normalizedVault;
}

export function resolveLocalAssetUrl(
  rawSrc: string,
  activeFilePath: string,
  vaultPath: string
): string {
  if (!rawSrc) return rawSrc;
  const trimmed = rawSrc.trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    /^(https?:\/\/|data:|blob:|asset:|tauri:)/i.test(trimmed)
  ) {
    return rawSrc;
  }

  if (
    !isTauriRuntime() ||
    isDemoPath(vaultPath) ||
    isDemoPath(activeFilePath)
  ) {
    if (demoBinaryAssets.size > 0) {
      const match = trimmed.match(/^([^?#]+)([?#].*)?$/);
      const rawPathPart = match ? match[1] : trimmed;
      let decodedPath = rawPathPart;
      try {
        decodedPath = decodeURIComponent(rawPathPart);
      } catch {
        decodedPath = rawPathPart;
      }
      let baseDir = vaultPath || DEMO_VAULT_ROOT;
      if (activeFilePath) {
        const fullActive = activeFilePath.startsWith('/')
          ? activeFilePath
          : resolveRelativeFsPath(baseDir, activeFilePath);
        const lastSlash = fullActive.lastIndexOf('/');
        if (lastSlash > 0) {
          baseDir = fullActive.slice(0, lastSlash);
        }
      }
      const resolved = decodedPath.startsWith('/')
        ? resolveRootAssetPath(decodedPath, vaultPath || DEMO_VAULT_ROOT)
        : resolveRelativeFsPath(baseDir, decodedPath);
      const demoDataUrl = demoBinaryAssets.get(resolved);
      if (demoDataUrl) {
        return demoDataUrl;
      }
    }
    return rawSrc;
  }

  const match = trimmed.match(/^([^?#]+)([?#].*)?$/);
  const rawPathPart = match ? match[1] : trimmed;
  const suffix = match?.[2] ?? '';

  let decodedPath = rawPathPart;
  try {
    decodedPath = decodeURIComponent(rawPathPart);
  } catch {
    decodedPath = rawPathPart;
  }

  let absPath: string;
  if (decodedPath.startsWith('file://')) {
    absPath = decodedPath.slice('file://'.length);
  } else if (decodedPath.startsWith('/')) {
    absPath = resolveRootAssetPath(decodedPath, vaultPath);
  } else {
    let baseDir = vaultPath;
    if (activeFilePath) {
      const fullActive = activeFilePath.startsWith('/')
        ? activeFilePath
        : vaultPath
          ? resolveRelativeFsPath(vaultPath, activeFilePath)
          : activeFilePath;
      const lastSlash = fullActive.lastIndexOf('/');
      if (lastSlash > 0) {
        baseDir = fullActive.slice(0, lastSlash);
      }
    }
    if (!baseDir) {
      return rawSrc;
    }
    absPath = resolveRelativeFsPath(baseDir, decodedPath);
  }

  return `${convertFileSrc(absPath)}${suffix}`;
}

export type PastedMediaKind = 'image' | 'video' | 'audio' | 'pdf';

const MIME_TO_MEDIA_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-m4v': 'm4v',
  'video/ogg': 'ogv',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/aac': 'aac',
  'application/pdf': 'pdf',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
  ico: 'image/x-icon',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  m4v: 'video/x-m4v',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  pdf: 'application/pdf',
};

const VIDEO_MEDIA_EXTS = new Set(['mp4', 'mov', 'webm', 'm4v', 'ogv']);
const AUDIO_MEDIA_EXTS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac']);

function inferMediaKindFromExtOrMime(ext: string, mime?: string): PastedMediaKind {
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (VIDEO_MEDIA_EXTS.has(ext) || mime?.startsWith('video/')) return 'video';
  if (AUDIO_MEDIA_EXTS.has(ext) || mime?.startsWith('audio/')) return 'audio';
  return 'image';
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x2000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

function inferMimeFromExtension(path: string): string {
  const match = path.toLowerCase().match(/\.([a-z0-9]+)$/);
  if (match && EXT_TO_MIME[match[1]]) {
    return EXT_TO_MIME[match[1]];
  }
  return 'application/octet-stream';
}

function inferMediaExtension(file: Blob, nameHint?: string): string {
  if (nameHint) {
    const base = nameHint.split(/[\\/]/).pop() ?? '';
    const dot = base.lastIndexOf('.');
    if (dot > 0 && dot < base.length - 1) {
      const candidate = base
        .slice(dot + 1)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
      if (candidate && EXT_TO_MIME[candidate]) {
        return candidate;
      }
    }
  }
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  if (mime && MIME_TO_MEDIA_EXT[mime]) {
    return MIME_TO_MEDIA_EXT[mime];
  }
  return 'png';
}

function sanitizeAssetStem(nameHint?: string, fallbackStem = 'image'): string {
  const base = (nameHint ?? '').split(/[\\/]/).pop() ?? '';
  const withoutExt = base.replace(/\.[^.]+$/, '');
  const cleaned = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  return cleaned || fallbackStem;
}

function encodeMarkdownAssetPath(rawPath: string): string {
  if (rawPath.startsWith('data:')) return rawPath;
  return rawPath
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

export async function writeVaultBinaryAsset(
  relPath: string,
  bytes: Uint8Array
): Promise<string> {
  const dataBase64 = uint8ArrayToBase64(bytes);
  if (shouldUseTauriForPath(relPath)) {
    return invoke<string>('write_vault_binary_file', {
      relPath,
      dataBase64,
    });
  }

  const absPath = resolveDemoPath(relPath);
  ensureDemoParentFolders(absPath);
  const mime = inferMimeFromExtension(relPath);
  const dataUrl = `data:${mime};base64,${dataBase64}`;
  demoBinaryAssets.set(absPath, dataUrl);
  demoModifiedMs.set(absPath, Date.now());
  return dataUrl;
}

let assetUniqueSeq = 0;

function nextUniqueAssetSuffix(): string {
  assetUniqueSeq = (assetUniqueSeq + 1) & 0xffff;
  let randPart = '';
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    randPart = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  } else {
    randPart = Math.random().toString(36).slice(2, 10);
  }
  return `${Date.now()}-${assetUniqueSeq.toString(36)}-${randPart}`;
}

function isAlreadyExistsError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const obj = err as { code?: unknown; message?: unknown };
    if (typeof obj.code === 'string' && /ALREADY_EXISTS/i.test(obj.code)) {
      return true;
    }
    if (
      typeof obj.message === 'string' &&
      /ALREADY_EXISTS/i.test(obj.message)
    ) {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /ALREADY_EXISTS/i.test(msg);
}

async function readBlobBytes(file: Blob): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(new Uint8Array(reader.result as ArrayBuffer));
      };
      reader.onerror = () =>
        reject(reader.error ?? new Error('Failed to read media blob'));
      reader.readAsArrayBuffer(file);
    });
  }
  return new Uint8Array(await new Response(file).arrayBuffer());
}

export async function savePastedMediaToVault(
  activeFilePath: string,
  vaultPath: string,
  file: Blob,
  suggestedName?: string
): Promise<{
  relMarkdownPath: string;
  absPath: string;
  mediaKind: PastedMediaKind;
}> {
  const fileWithName = file as Blob & { name?: unknown };
  const fileNameHint =
    suggestedName ??
    (typeof fileWithName.name === 'string' ? fileWithName.name : undefined);
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  const ext = inferMediaExtension(file, fileNameHint);
  const mediaKind = inferMediaKindFromExtOrMime(ext, mime);
  const fallbackStem =
    mediaKind === 'pdf'
      ? 'document'
      : mediaKind === 'video'
        ? 'video'
        : mediaKind === 'audio'
          ? 'audio'
          : 'image';
  const stem = sanitizeAssetStem(fileNameHint, fallbackStem);

  const normalizedVault = (vaultPath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const normalizedActive = (activeFilePath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');

  let isInsideVault = false;
  let relFile = '';
  if (normalizedVault) {
    if (!normalizedActive) {
      isInsideVault = true;
    } else if (normalizedActive.startsWith(`${normalizedVault}/`)) {
      isInsideVault = true;
      relFile = normalizedActive.slice(normalizedVault.length + 1);
    } else if (!normalizedActive.startsWith('/')) {
      isInsideVault = true;
      relFile = normalizedActive.replace(/^\.\//, '');
    }
  }

  if (typeof file.size === 'number' && file.size > MAX_PASTED_MEDIA_BYTES) {
    const maxMb = Math.round(MAX_PASTED_MEDIA_BYTES / (1024 * 1024));
    throw new Error(`PAYLOAD_TOO_LARGE: 媒体文件超过 ${maxMb} MB 上限`);
  }

  const bytes = await readBlobBytes(file);
  if (bytes.byteLength > MAX_PASTED_MEDIA_BYTES) {
    const maxMb = Math.round(MAX_PASTED_MEDIA_BYTES / (1024 * 1024));
    throw new Error(`PAYLOAD_TOO_LARGE: 媒体文件超过 ${maxMb} MB 上限`);
  }

  if (!isInsideVault) {
    const dataBase64 = uint8ArrayToBase64(bytes);
    const fileName = `${stem}-${nextUniqueAssetSuffix()}.${ext}`;
    const absPath = await writeLooseAsset(
      fileName,
      dataBase64,
      normalizedActive || undefined
    );
    const stripMacPrivatePrefix = (p: string): string =>
      p.replace(/^\/private(?=\/(?:tmp|var)(?:\/|$))/, '');
    const normalizedSaved = absPath.replace(/\\/g, '/');
    const canonicalComparableSaved = stripMacPrivatePrefix(normalizedSaved);
    const activeSlash = normalizedActive.lastIndexOf('/');
    const activeParentDir =
      normalizedActive.startsWith('/') && activeSlash > 0
        ? stripMacPrivatePrefix(normalizedActive.slice(0, activeSlash))
        : '';
    const portableTarget =
      activeParentDir &&
      canonicalComparableSaved.startsWith(`${activeParentDir}/assets/`)
        ? `./${canonicalComparableSaved.slice(activeParentDir.length + 1)}`
        : absPath;
    return {
      relMarkdownPath: encodeMarkdownAssetPath(portableTarget),
      absPath,
      mediaKind,
    };
  }

  const lastSlash = relFile.lastIndexOf('/');
  const activeRelDir = lastSlash > 0 ? relFile.slice(0, lastSlash) : '';
  const folderDepth = activeRelDir
    ? activeRelDir.split('/').filter(Boolean).length
    : 0;
  const relPrefix = folderDepth === 0 ? './' : '../'.repeat(folderDepth);

  const MAX_ATTEMPTS = 4;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const fileName = `${stem}-${nextUniqueAssetSuffix()}.${ext}`;
    const vaultRelAssetPath = `assets/${fileName}`;
    try {
      const absPath = await writeVaultBinaryAsset(vaultRelAssetPath, bytes);
      return {
        relMarkdownPath: `${relPrefix}assets/${fileName}`,
        absPath,
        mediaKind,
      };
    } catch (err) {
      if (attempt + 1 < MAX_ATTEMPTS && isAlreadyExistsError(err)) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('Failed to allocate unique asset filename');
}

export async function savePastedImageToVault(
  activeFilePath: string,
  vaultPath: string,
  file: Blob,
  suggestedName?: string
): Promise<{ relMarkdownPath: string; absPath: string }> {
  const result = await savePastedMediaToVault(
    activeFilePath,
    vaultPath,
    file,
    suggestedName
  );
  return {
    relMarkdownPath: result.relMarkdownPath,
    absPath: result.absPath,
  };
}

export async function watchVault(
  rootPath: string,
  onChanged: (events: DiskChangeEvent[]) => void
): Promise<() => void> {
  if (isTauriRuntime() && !isDemoPath(rootPath)) {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<DiskChangeEvent | DiskChangeEvent[]>(
      'vault:file-changed',
      (event) => {
        const p = event.payload;
        if (Array.isArray(p)) {
          if (p.length > 0) {
            onChanged(
              p.map((item) => ({
                ...item,
                ...(item.vaultRoot !== undefined
                  ? { vaultRoot: item.vaultRoot }
                  : {}),
              }))
            );
          }
        } else if (p && typeof p === 'object' && 'path' in p) {
          onChanged([
            {
              ...p,
              ...(p.vaultRoot !== undefined ? { vaultRoot: p.vaultRoot } : {}),
            },
          ]);
        }
      }
    );
    try {
      await invoke('start_watching', { path: rootPath });
    } catch (err) {
      unlisten();
      throw err;
    }
    return () => {
      unlisten();
    };
  }

  const entry = { rootPath, onChanged };
  demoWatchers.add(entry);
  return () => {
    demoWatchers.delete(entry);
  };
}

export async function captureTurnSnapshot(
  turnId: string,
  paths: string[]
): Promise<void> {
  const allDemo =
    paths.length === 0
      ? !shouldUseTauriForPath()
      : paths.every((p) => !shouldUseTauriForPath(p));

  if (isTauriRuntime() && !allDemo) {
    await invoke('capture_pre_turn_snapshot', { turnId, paths });
    return;
  }

  const demoFiles = getDemoFiles();
  const snap = new Map<string, string>();
  for (const path of paths) {
    const absPath = resolveDemoPath(path);
    const content = demoFiles.get(absPath);
    if (content !== undefined) {
      snap.set(absPath, content);
    }
  }
  demoSnapshots.set(turnId, snap);
}

export async function revertTurnSnapshot(
  turnId: string
): Promise<RevertTurnResult> {
  const hasDemoSnap = demoSnapshots.has(turnId);

  if (isTauriRuntime() && !hasDemoSnap) {
    const revertedPaths = await invoke<string[]>('revert_ai_turn', { turnId });
    return { turnId, revertedPaths };
  }

  const snap = demoSnapshots.get(turnId);
  if (!snap) {
    return { turnId, revertedPaths: [] };
  }

  const demoFiles = getDemoFiles();
  const revertedPaths: string[] = [];
  for (const [path, originalContent] of snap.entries()) {
    demoFiles.set(path, originalContent);
    demoModifiedMs.set(path, Date.now());
    revertedPaths.push(path);
  }
  demoSnapshots.delete(turnId);
  demoTurnDiffs.delete(turnId);
  for (const key of Array.from(demoAcceptedBlocks.keys())) {
    if (key.startsWith(`${turnId}::`)) {
      demoAcceptedBlocks.delete(key);
    }
  }
  notifyDemoWatchers(revertedPaths, 'modified');
  return { turnId, revertedPaths };
}

export async function detectAgents(): Promise<AgentProviderInfo[]> {
  if (isTauriRuntime()) {
    interface RustProviderModel {
      id: string;
      label: string;
      providerName?: string | null;
      isDefault: boolean;
    }
    interface RustProviderInfo {
      id: AgentProviderId;
      displayName: string;
      available: boolean;
      executablePath?: string;
      version?: string;
      capabilities?: AgentProviderCapabilities;
      models?: RustProviderModel[];
    }
    const raw = await invoke<RustProviderInfo[]>('probe_agent_providers');
    return raw.map((p) => ({
      id: p.id,
      label: p.displayName,
      available: p.available,
      binaryPath: p.executablePath,
      version: p.version,
      capabilities: p.capabilities,
      models: (p.models ?? []).map((m) => ({
        id: m.id,
        label: m.label,
        providerName: m.providerName ?? undefined,
        isDefault: Boolean(m.isDefault),
      })),
    }));
  }

  return [
    {
      id: 'claude' as AgentProviderId,
      label: 'Claude Code',
      available: true,
      binaryPath: 'claude (Demo Simulator)',
      version: 'demo',
      capabilities: {
        protocol: 'cli_stream_json',
        supportsResume: true,
        supportsPermissionGate: true,
        supportsModelSwitch: true,
        supportsThinkingStream: true,
      },
    },
    {
      id: 'codex' as AgentProviderId,
      label: 'Codex CLI',
      available: true,
      binaryPath: 'codex (Demo Simulator)',
      version: 'demo',
      capabilities: {
        protocol: 'cli_stream_json',
        supportsResume: true,
        supportsPermissionGate: true,
        supportsModelSwitch: true,
        supportsThinkingStream: true,
      },
    },
    {
      id: 'opencode' as AgentProviderId,
      label: 'OpenCode',
      available: true,
      binaryPath: 'opencode (Demo Simulator)',
      version: 'demo',
      capabilities: {
        protocol: 'acp_stdio',
        supportsResume: false,
        supportsPermissionGate: true,
        supportsModelSwitch: false,
        supportsThinkingStream: true,
      },
    },
    {
      id: 'tivano' as AgentProviderId,
      label: 'Tivano',
      available: false,
      capabilities: {
        protocol: 'cli_stream_json',
        supportsResume: true,
        supportsPermissionGate: true,
        supportsModelSwitch: true,
        supportsThinkingStream: true,
      },
      models: [],
    },
  ];
}

const BEREAD_CONTEXT_HEADER_RE =
  /^(?:Active document: |Context \[(?:active_doc|file|html_block|selection)\]\s)/;

export function stripContextFromPrompt(wirePrompt: string): string {
  if (!BEREAD_CONTEXT_HEADER_RE.test(wirePrompt)) {
    return wirePrompt;
  }
  const lines = wirePrompt.split('\n');
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (
      !inFence &&
      line === '' &&
      i + 1 < lines.length &&
      lines[i + 1] === 'User instruction:'
    ) {
      return lines.slice(i + 2).join('\n');
    }
  }
  return wirePrompt;
}

function pickSimulatedEditForDemo(
  targetPath: string,
  currentContent: string,
  wirePrompt: string
): { nextContent: string; summary: string } | null {
  const prompt = stripContextFromPrompt(wirePrompt);
  const lower = prompt.toLowerCase();
  const wantsEdit =
    /(update|edit|change|patch|fix|add|improve|rewrite|modify|translate|改|修改|更新|优化|加|替换|调整)/i.test(
      prompt
    );

  if (!wantsEdit) {
    return null;
  }

  if (
    lower.includes('note') ||
    lower.includes('总结') ||
    lower.includes('卡片') ||
    lower.includes('加')
  ) {
    const callout = `\n<div class="beread-agent-note" style="background:var(--beread-accent-soft,rgba(37,99,235,0.08));border-left:3px solid var(--beread-accent-primary,#2563eb);border-radius:var(--beread-radius-sm,6px);padding:12px 16px;">\n  <!-- Agent appended note -->\n  <strong style="display:block;font-size:13px;color:var(--beread-accent-primary,#2563eb);margin-bottom:4px;">AI Collaborator Note</strong>\n  <p style="margin:0;font-size:13.5px;color:var(--beread-text-primary,#0f172a);">已根据指令审阅当前文档结构；点击本段任意文字可直接无标签微调，或点击侧边栏 Revert 一键回退。</p>\n</div>\n`;
    return {
      nextContent: currentContent + callout,
      summary: 'Appended a styled AI collaborator callout HTML block.',
    };
  }

  if (
    targetPath.endsWith('Welcome to BeRead.md') &&
    currentContent.includes('14ms')
  ) {
    const nextContent = currentContent
      .replace('>14ms<', '>11ms<')
      .replace('较上月优化 38%', '较上月优化 52% · Agent 已刷新指标');
    if (nextContent !== currentContent) {
      return {
        nextContent,
        summary:
          'Updated P99 latency card from 14ms to 11ms while preserving HTML comments and layout styles.',
      };
    }
  }

  if (
    targetPath.endsWith('Q4 Product Review.md') &&
    currentContent.includes('延后一阶')
  ) {
    const nextContent = currentContent.replace('延后一阶', '优先排期');
    if (nextContent !== currentContent) {
      return {
        nextContent,
        summary:
          'Updated "Rust 原生 Git 自动同步" status pill in the decision matrix to "优先排期".',
      };
    }
  }

  // Fallback safe surgical edit on any demo doc: append a concise AI summary note.
  const timestampNote = `\n> **Agent Update**: Reviewed and refined document per prompt (*"${prompt.slice(0, 60)}"*).\n`;
  return {
    nextContent: currentContent + timestampNote,
    summary: 'Appended a concise review note to the active document.',
  };
}

interface DemoLogicalBlock {
  blockType: 'markdown' | 'html';
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
  raw: string;
}

function splitDemoLogicalBlocks(text: string): DemoLogicalBlock[] {
  const blocks: DemoLogicalBlock[] = [];
  const rawLines = text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const lines: Array<{ startByte: number; endByte: number; trimmed: string; raw: string }> = [];
  let byteOffset = 0;
  for (const chunk of rawLines) {
    const byteLen = textEncoder.encode(chunk).length;
    lines.push({
      startByte: byteOffset,
      endByte: byteOffset + byteLen,
      trimmed: chunk.replace(/\r?\n$/, '').trim(),
      raw: chunk,
    });
    byteOffset += byteLen;
  }

  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trimmed) {
      i++;
      continue;
    }
    const startIdx = i;
    const startByte = lines[i].startByte;
    let endByte = lines[i].endByte;
    let raw = lines[i].raw;
    const isHtml = /^<(?:div|section|article|table|figure|details|svg|style|aside|header|footer|nav)(?:[\s>]|$)/i.test(
      lines[i].trimmed
    );
    i++;
    while (i < lines.length && lines[i].trimmed) {
      endByte = lines[i].endByte;
      raw += lines[i].raw;
      i++;
    }
    blocks.push({
      blockType: isHtml ? 'html' : 'markdown',
      startByte,
      endByte,
      startLine: startIdx + 1,
      endLine: i,
      raw,
    });
  }
  return blocks;
}

function buildDemoFileBlockDiff(
  filePath: string,
  oldContent: string,
  newContent: string
): FileBlockDiffs[] {
  if (oldContent === newContent) return [];

  const oldBlocks = splitDemoLogicalBlocks(oldContent);
  const newBlocks = splitDemoLogicalBlocks(newContent);
  const diffs: Array<
    FileBlockDiffs['diffs'][number] & { newStartLine?: number; newEndLine?: number }
  > = [];

  let prefix = 0;
  while (
    prefix < oldBlocks.length &&
    prefix < newBlocks.length &&
    oldBlocks[prefix].raw === newBlocks[prefix].raw
  ) {
    prefix++;
  }

  let oldTail = oldBlocks.length - 1;
  let newTail = newBlocks.length - 1;
  while (
    oldTail >= prefix &&
    newTail >= prefix &&
    oldBlocks[oldTail].raw === newBlocks[newTail].raw
  ) {
    oldTail--;
    newTail--;
  }

  const oldMid = oldBlocks.slice(prefix, oldTail + 1);
  const newMid = newBlocks.slice(prefix, newTail + 1);
  const pairs = Math.min(oldMid.length, newMid.length);
  let seq = 0;

  for (let k = 0; k < pairs; k++) {
    const o = oldMid[k];
    const nw = newMid[k];
    diffs.push({
      blockId: `diff-${++seq}`,
      blockIndex: diffs.length,
      kind: 'modified',
      blockType: nw.blockType,
      oldText: o.raw,
      newText: nw.raw,
      oldStartByte: o.startByte,
      oldEndByte: o.endByte,
      newStartByte: nw.startByte,
      newEndByte: nw.endByte,
      newStartLine: nw.startLine,
      newEndLine: nw.endLine,
    });
  }

  for (let k = pairs; k < oldMid.length; k++) {
    const o = oldMid[k];
    const insertByte =
      newBlocks[prefix + pairs]?.startByte ?? textEncoder.encode(newContent).length;
    const insertLine = newBlocks[prefix + pairs]?.startLine ?? 1;
    diffs.push({
      blockId: `diff-${++seq}`,
      blockIndex: diffs.length,
      kind: 'removed',
      blockType: o.blockType,
      oldText: o.raw,
      newText: '',
      oldStartByte: o.startByte,
      oldEndByte: o.endByte,
      newStartByte: insertByte,
      newEndByte: insertByte,
      newStartLine: insertLine,
      newEndLine: insertLine,
    });
  }

  for (let k = pairs; k < newMid.length; k++) {
    const nw = newMid[k];
    const oldInsertByte =
      oldBlocks[prefix + pairs]?.startByte ?? textEncoder.encode(oldContent).length;
    diffs.push({
      blockId: `diff-${++seq}`,
      blockIndex: diffs.length,
      kind: 'added',
      blockType: nw.blockType,
      oldText: '',
      newText: nw.raw,
      oldStartByte: oldInsertByte,
      oldEndByte: oldInsertByte,
      newStartByte: nw.startByte,
      newEndByte: nw.endByte,
      newStartLine: nw.startLine,
      newEndLine: nw.endLine,
    });
  }

  if (diffs.length === 0) return [];
  return [
    {
      path: filePath,
      relPath: toDemoRelPath(filePath),
      diffs,
    },
  ];
}

interface RustBlockDiff {
  blockId?: string;
  blockIndex?: number;
  kind: 'added' | 'removed' | 'modified';
  blockType: 'markdown' | 'html';
  oldStartByte: number;
  oldEndByte: number;
  newStartByte: number;
  newEndByte: number;
  newStartLine?: number;
  newEndLine?: number;
  oldText?: string | null;
  newText?: string | null;
}

interface RustFileBlockDiffs {
  filePath?: string;
  path?: string;
  relPath: string;
  blocks?: RustBlockDiff[];
  diffs?: RustBlockDiff[];
}

function normalizeRawFileBlockDiffs(
  rawDiffs?: RustFileBlockDiffs[]
): FileTurnDiff[] {
  return (rawDiffs ?? []).map((fd) => ({
    path: fd.path ?? fd.filePath ?? fd.relPath,
    relPath: fd.relPath,
    diffs: (fd.diffs ?? fd.blocks ?? []).map((b, idx) => ({
      blockId: b.blockId,
      blockIndex: b.blockIndex ?? idx,
      kind: b.kind,
      blockType: b.blockType,
      oldStartByte: b.oldStartByte,
      oldEndByte: b.oldEndByte,
      newStartByte: b.newStartByte,
      newEndByte: b.newEndByte,
      ...(b.newStartLine !== undefined ? { newStartLine: b.newStartLine } : {}),
      ...(b.newEndLine !== undefined ? { newEndLine: b.newEndLine } : {}),
      oldText: b.oldText ?? '',
      newText: b.newText ?? '',
    })),
  }));
}

function isTurnScopedAgentEvent(ev: UnifiedAgentEvent): boolean {
  switch (ev.type) {
    case 'thinking_delta':
    case 'text_delta':
    case 'tool_call_start':
    case 'tool_call_end':
    case 'permission_request':
    case 'file_touched':
    case 'turn_diffs':
    case 'turn_complete':
    case 'turn_error':
      return true;
    default:
      return false;
  }
}

function normalizeIncomingAgentEvent(rawEv: UnifiedAgentEvent): UnifiedAgentEvent {
  if (rawEv.type === 'turn_diffs') {
    return {
      type: 'turn_diffs',
      turnId: rawEv.turnId,
      vaultRoot: rawEv.vaultRoot ?? '',
      diffs: normalizeRawFileBlockDiffs(
        rawEv.diffs as unknown as RustFileBlockDiffs[]
      ),
    };
  }
  return rawEv;
}

interface CachedTauriSession {
  sessionId: string;
  providerId: AgentProviderId;
  vaultPath: string;
  conversationKey: string;
  model: string | null;
  permissionMode: AgentPermissionMode;
  sessionChannel: Channel<UnifiedAgentEvent>;
}

const tauriSessions = new Map<string, CachedTauriSession>();
const tauriSessionChannels = new Map<string, Channel<UnifiedAgentEvent>>();
const tauriTurnToSession = new Map<string, string>();
const cancelledTurnIds = new Set<string>();

function markTurnCancelled(turnId: string): void {
  if (!turnId) return;
  if (cancelledTurnIds.size >= 128) {
    const oldest = cancelledTurnIds.values().next().value;
    if (oldest !== undefined) {
      cancelledTurnIds.delete(oldest);
    }
  }
  cancelledTurnIds.add(turnId);
}

function buildSessionCacheKey(
  providerId: AgentProviderId,
  vaultPath: string,
  conversationKey: string,
  model: string | null,
  permissionMode: AgentPermissionMode
): string {
  return `${providerId}::${vaultPath}::${conversationKey}::${model ?? ''}::${permissionMode}`;
}

export function invalidateCachedAgentSessions(filter?: {
  sessionId?: string;
  providerId?: string;
  vaultPath?: string;
  conversationKey?: string;
}): void {
  const evictedSessionIds = new Set<string>();
  for (const [key, entry] of Array.from(tauriSessions.entries())) {
    if (filter) {
      if (filter.sessionId !== undefined && entry.sessionId !== filter.sessionId) {
        continue;
      }
      if (filter.providerId !== undefined && entry.providerId !== filter.providerId) {
        continue;
      }
      if (filter.vaultPath !== undefined && entry.vaultPath !== filter.vaultPath) {
        continue;
      }
      if (
        filter.conversationKey !== undefined &&
        entry.conversationKey !== filter.conversationKey
      ) {
        continue;
      }
    }
    tauriSessions.delete(key);
    evictedSessionIds.add(entry.sessionId);
  }

  if (filter?.sessionId && tauriSessionChannels.has(filter.sessionId)) {
    evictedSessionIds.add(filter.sessionId);
  }

  for (const sid of evictedSessionIds) {
    tauriSessionChannels.delete(sid);
    for (const [t, s] of Array.from(tauriTurnToSession.entries())) {
      if (s === sid) tauriTurnToSession.delete(t);
    }
    if (isTauriRuntime() && !sid.startsWith('demo-session-')) {
      void invoke('stop_agent_session', { sessionId: sid }).catch(() => {
        // Ignore already-stopped session errors when evicting cache entries.
      });
    }
  }

  for (const [key, entry] of Array.from(demoSessions.entries())) {
    if (filter) {
      if (filter.sessionId !== undefined && entry.sessionId !== filter.sessionId) {
        continue;
      }
      if (filter.providerId !== undefined && entry.providerId !== filter.providerId) {
        continue;
      }
      if (filter.vaultPath !== undefined && entry.vaultPath !== filter.vaultPath) {
        continue;
      }
      if (
        filter.conversationKey !== undefined &&
        entry.conversationKey !== filter.conversationKey
      ) {
        continue;
      }
    }
    demoSessions.delete(key);
  }
}

export async function sendAgentTurn(
  request: SendAgentTurnRequest,
  onEvent: (ev: UnifiedAgentEvent) => void
): Promise<string> {
  const isRealVault =
    isTauriRuntime() && !isDemoPath(request.vaultPath || DEMO_VAULT_ROOT);
  const normalizedModel = request.model?.trim() || null;
  const conversationKey = request.conversationId ?? '';
  const effectivePermissionMode: AgentPermissionMode =
    request.permissionMode ?? 'full_access';

  if (isRealVault) {
    if (cancelledTurnIds.delete(request.turnId)) {
      return '';
    }

    const sessionKey = buildSessionCacheKey(
      request.providerId,
      request.vaultPath,
      conversationKey,
      normalizedModel,
      effectivePermissionMode
    );

    const dispatchSessionEvent = (rawEv: UnifiedAgentEvent) => {
      const ev = normalizeIncomingAgentEvent(rawEv);
      if (isTurnScopedAgentEvent(ev)) {
        if (!('turnId' in ev) || ev.turnId !== request.turnId) {
          return;
        }
      }
      onEvent(ev);
    };

    let requestedSessionId = request.sessionId;
    for (const entry of Array.from(tauriSessions.values())) {
      const sameScope =
        entry.providerId === request.providerId &&
        entry.vaultPath === request.vaultPath &&
        entry.conversationKey === conversationKey;
      const sameSessionId =
        requestedSessionId !== undefined && entry.sessionId === requestedSessionId;
      if (
        (sameScope || sameSessionId) &&
        entry.permissionMode !== effectivePermissionMode
      ) {
        if (sameSessionId) {
          requestedSessionId = undefined;
        }
        invalidateCachedAgentSessions({ sessionId: entry.sessionId });
      }
    }

    const cachedEntry = tauriSessions.get(sessionKey);
    let sessionId = requestedSessionId || cachedEntry?.sessionId;
    if (!sessionId) {
      // Evict any prior cached session for the same provider/vault/conversation (e.g. different model)
      // so Rust session handles never leak.
      invalidateCachedAgentSessions({
        providerId: request.providerId,
        vaultPath: request.vaultPath,
        conversationKey,
      });

      // Tauri 2 drops the Rust Channel when a command returns, which sends an
      // `end` frame and unregisters the JS callback. Always allocate a dedicated
      // Channel for `start_agent_session` instead of reusing it for `send_agent_turn`.
      const sessionChannel = new Channel<UnifiedAgentEvent>();
      sessionChannel.onmessage = dispatchSessionEvent;
      sessionId = await invoke<string>('start_agent_session', {
        config: {
          providerId: request.providerId,
          vaultPath: request.vaultPath || null,
          model: normalizedModel,
          executableOverride: null,
          resumeSessionId: request.resumeSessionId ?? null,
          permissionMode: effectivePermissionMode,
        },
        onEvent: sessionChannel,
      });
      if (cancelledTurnIds.delete(request.turnId)) {
        if (sessionId) {
          void invoke('stop_agent_session', { sessionId }).catch(() => {
            // Ignore cleanup errors when a turn is cancelled during session startup.
          });
        }
        return '';
      }
      tauriSessions.set(sessionKey, {
        sessionId,
        providerId: request.providerId,
        vaultPath: request.vaultPath,
        conversationKey,
        model: normalizedModel,
        permissionMode: effectivePermissionMode,
        sessionChannel,
      });
      tauriSessionChannels.set(sessionId, sessionChannel);
    } else {
      if (cancelledTurnIds.delete(request.turnId)) {
        return '';
      }
      // Rebind sessionChannel.onmessage on every turn so session-level events
      // (external_session_bound / external_session_cleared) always route to the current turn's handler.
      const existingChannel =
        tauriSessionChannels.get(sessionId) ?? cachedEntry?.sessionChannel;
      if (existingChannel) {
        existingChannel.onmessage = dispatchSessionEvent;
      }
    }

    let turnEnded = false;
    const turnChannel = new Channel<UnifiedAgentEvent>();
    turnChannel.onmessage = (rawEv: UnifiedAgentEvent) => {
      const ev = normalizeIncomingAgentEvent(rawEv);
      if (isTurnScopedAgentEvent(ev)) {
        if (!('turnId' in ev) || ev.turnId !== request.turnId) {
          return;
        }
      }
      if (ev.type === 'turn_complete' || ev.type === 'turn_error') {
        turnEnded = true;
        tauriTurnToSession.delete(request.turnId);
      }
      onEvent(ev);
    };

    const context = (request.contextChips ?? []).map((chip) => {
      if (chip.kind === 'active_doc') {
        const cursorLine =
          typeof chip.cursorLine === 'number' &&
          Number.isFinite(chip.cursorLine) &&
          chip.cursorLine >= 1
            ? Math.floor(chip.cursorLine)
            : null;
        return { kind: 'active_doc', path: chip.path, cursorLine };
      }
      if (chip.kind === 'html_block') {
        const validStart =
          typeof chip.startLine === 'number' &&
          Number.isFinite(chip.startLine) &&
          chip.startLine >= 1
            ? Math.floor(chip.startLine)
            : null;
        const validEnd =
          typeof chip.endLine === 'number' &&
          Number.isFinite(chip.endLine) &&
          chip.endLine >= 1
            ? Math.floor(chip.endLine)
            : null;
        const startLine = validStart ?? validEnd ?? 1;
        const endLine =
          validEnd !== null ? Math.max(startLine, validEnd) : startLine;
        return {
          kind: 'html_block',
          path: chip.path,
          startLine,
          endLine,
          focusedNodeText: chip.focusedNodeText ?? null,
          rawHtmlByteLen:
            chip.rawHtmlByteLen ??
            (chip.excerpt ? textEncoder.encode(chip.excerpt).length : null),
          excerpt: chip.excerpt ?? null,
        };
      }
      if (chip.kind === 'selection') {
        const validStart =
          typeof chip.startLine === 'number' &&
          Number.isFinite(chip.startLine) &&
          chip.startLine >= 1
            ? Math.floor(chip.startLine)
            : null;
        const validEnd =
          typeof chip.endLine === 'number' &&
          Number.isFinite(chip.endLine) &&
          chip.endLine >= 1
            ? Math.floor(chip.endLine)
            : null;
        const startLine = validStart ?? validEnd ?? 1;
        const endLine =
          validEnd !== null ? Math.max(startLine, validEnd) : startLine;
        return {
          kind: 'selection',
          path: chip.path,
          startLine,
          endLine,
          excerpt: chip.excerpt ?? '',
        };
      }
      return { kind: 'file', path: chip.path };
    });

    // Evict any stale turn mappings for this session (e.g. a prior turn that never emitted turn_complete/turn_error)
    for (const [prevTurnId, prevSessionId] of Array.from(tauriTurnToSession.entries())) {
      if (prevSessionId === sessionId) {
        tauriTurnToSession.delete(prevTurnId);
      }
    }
    if (tauriTurnToSession.size >= 64) {
      const oldestTurnId = tauriTurnToSession.keys().next().value;
      if (oldestTurnId !== undefined) {
        tauriTurnToSession.delete(oldestTurnId);
      }
    }
    tauriTurnToSession.set(request.turnId, sessionId);
    let invokeSucceeded = false;
    try {
      await invoke<string>('send_agent_turn', {
        sessionId,
        turnId: request.turnId,
        prompt: stripContextFromPrompt(request.prompt),
        context,
        handoff: request.handoff ?? null,
        fallbackHandoff: request.fallbackHandoff ?? null,
        surface: request.surface ?? null,
        onEvent: turnChannel,
      });
      invokeSucceeded = true;
      return sessionId;
    } catch (err) {
      tauriSessions.delete(sessionKey);
      tauriSessionChannels.delete(sessionId);
      throw err;
    } finally {
      cancelledTurnIds.delete(request.turnId);
      if (!invokeSucceeded || turnEnded) {
        tauriTurnToSession.delete(request.turnId);
      }
    }
  }

  if (cancelledTurnIds.delete(request.turnId)) {
    return '';
  }

  const vaultRoot = request.vaultPath || DEMO_VAULT_ROOT;
  const sessionKey = buildSessionCacheKey(
    request.providerId,
    vaultRoot,
    conversationKey,
    normalizedModel,
    effectivePermissionMode
  );
  let requestedDemoSessionId = request.sessionId;
  for (const [key, entry] of Array.from(demoSessions.entries())) {
    const sameScope =
      entry.providerId === request.providerId &&
      entry.vaultPath === vaultRoot &&
      entry.conversationKey === conversationKey;
    const sameSessionId =
      requestedDemoSessionId !== undefined &&
      entry.sessionId === requestedDemoSessionId;
    if (
      (sameScope || sameSessionId) &&
      entry.permissionMode !== effectivePermissionMode
    ) {
      if (sameSessionId) {
        requestedDemoSessionId = undefined;
      }
      demoSessions.delete(key);
    }
  }
  const existingDemo = demoSessions.get(sessionKey);
  const sessionId =
    requestedDemoSessionId ||
    existingDemo?.sessionId ||
    `demo-session-${request.providerId}-${conversationKey || 'default'}`;
  demoSessions.set(sessionKey, {
    sessionId,
    providerId: request.providerId,
    vaultPath: vaultRoot,
    conversationKey,
    model: normalizedModel,
    permissionMode: effectivePermissionMode,
  });

  const turnState = {
    cancelled: false,
    timers: [] as ReturnType<typeof setTimeout>[],
  };
  activeSimulatedTurns.set(request.turnId, turnState);

  const scheduleStep = (delayMs: number, fn: () => void) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!turnState.cancelled) {
          fn();
        }
        resolve();
      }, delayMs);
      turnState.timers.push(timer);
    });

  const demoFiles = getDemoFiles();
  const targetPath =
    request.activePath && demoFiles.has(request.activePath)
      ? request.activePath
      : `${DEMO_VAULT_ROOT}/Welcome to BeRead.md`;
  const currentContent = demoFiles.get(targetPath) ?? '';
  const fileName = targetPath.split('/').pop() ?? targetPath;

  try {
    onEvent({
      type: 'session_ready',
      sessionId,
      providerId: request.providerId,
      model: normalizedModel ?? `${request.providerId}-preview`,
    });

    await scheduleStep(140, () => {
      onEvent({
        type: 'thinking_delta',
        turnId: request.turnId,
        text: `Inspecting ${fileName} in ${vaultRoot} (${currentContent.length} chars)...\n`,
      });
    });
    if (turnState.cancelled) return sessionId;

    const readCallId = `call-read-${request.turnId}`;
    await scheduleStep(160, () => {
      onEvent({
        type: 'tool_call_start',
        turnId: request.turnId,
        callId: readCallId,
        toolName: 'Read',
        inputPreview: targetPath,
      });
    });
    if (turnState.cancelled) return sessionId;

    await scheduleStep(180, () => {
      onEvent({
        type: 'tool_call_end',
        turnId: request.turnId,
        callId: readCallId,
        ok: true,
        summary: `Read ${currentContent.split('\n').length} lines`,
      });
    });
    if (turnState.cancelled) return sessionId;

    const plannedEdit = pickSimulatedEditForDemo(
      targetPath,
      currentContent,
      request.prompt
    );

    let replyChunks: string[];

    if (plannedEdit) {
      const editCallId = `call-edit-${request.turnId}`;
      await scheduleStep(160, () => {
        onEvent({
          type: 'tool_call_start',
          turnId: request.turnId,
          callId: editCallId,
          toolName: 'Edit',
          inputPreview: `${targetPath} — ${plannedEdit.summary}`,
        });
      });
      if (turnState.cancelled) return sessionId;

      await scheduleStep(240, () => {
        demoFiles.set(targetPath, plannedEdit.nextContent);
        demoModifiedMs.set(targetPath, Date.now());
        const diffs = buildDemoFileBlockDiff(
          targetPath,
          currentContent,
          plannedEdit.nextContent
        );
        if (diffs.length > 0) {
          demoTurnDiffs.set(request.turnId, diffs);
        }
        onEvent({
          type: 'file_touched',
          turnId: request.turnId,
          path: targetPath,
          kind: 'write',
        });
        notifyDemoWatchers([targetPath], 'modified');
        onEvent({
          type: 'tool_call_end',
          turnId: request.turnId,
          callId: editCallId,
          ok: true,
          summary: plannedEdit.summary,
        });
      });
      if (turnState.cancelled) return sessionId;

      replyChunks = [
        `已完成对 **${fileName}** 的更新：\n\n`,
        `- ${plannedEdit.summary}\n`,
        `- 其余 Markdown 段落、Frontmatter 与 HTML 注释均保持原样。\n\n`,
        `你可以直接在画布中点击卡片文字做进一步微调，或点击下方 **Revert** 一键回退本轮修改。`,
      ];
    } else {
      const headingMatches = currentContent
        .split('\n')
        .filter((line) => /^#{1,3}\s+/.test(line))
        .slice(0, 4)
        .map((line) => line.replace(/^#+\s+/, '').trim());

      replyChunks = [
        `我已读取 **${fileName}**（共 ${currentContent.split('\n').length} 行）。`,
        headingMatches.length > 0
          ? `\n\n文档主要结构包括：${headingMatches.map((h) => `「${h}」`).join('、')}。`
          : '',
        `\n\n当前为浏览器预览模式（${request.providerId} Demo 适配器）。如果你希望我直接改写文档中的卡片或段落，可以输入例如：「*更新 KPI 卡片延迟指标*」或「*在文末加一段 AI 总结卡片*」。`,
      ];
    }

    for (const chunk of replyChunks) {
      if (!chunk) continue;
      await scheduleStep(110, () => {
        onEvent({
          type: 'text_delta',
          turnId: request.turnId,
          text: chunk,
        });
      });
      if (turnState.cancelled) return sessionId;
    }

    await scheduleStep(80, () => {
      const diffs = demoTurnDiffs.get(request.turnId);
      if (diffs && diffs.length > 0) {
        onEvent({
          type: 'turn_diffs',
          turnId: request.turnId,
          vaultRoot: activeVaultRoot || vaultRoot,
          diffs,
        });
        const payload: TurnDiffsPayload = {
          turnId: request.turnId,
          vaultRoot: activeVaultRoot || vaultRoot,
          diffs,
        };
        for (const listener of demoTurnDiffListeners) {
          listener(payload);
        }
      }
      onEvent({
        type: 'turn_complete',
        turnId: request.turnId,
        usage: {
          inputTokens: 420,
          outputTokens: 168,
        },
      });
    });
    return sessionId;
  } finally {
    activeSimulatedTurns.delete(request.turnId);
  }
}

export async function cancelAgentTurn(turnId: string): Promise<void> {
  const simTurn = activeSimulatedTurns.get(turnId);
  if (simTurn) {
    simTurn.cancelled = true;
    for (const timer of simTurn.timers) {
      clearTimeout(timer);
    }
    activeSimulatedTurns.delete(turnId);
    cancelledTurnIds.delete(turnId);
    return;
  }

  if (isTauriRuntime()) {
    const sessionId = tauriTurnToSession.get(turnId);
    if (sessionId) {
      await invoke('cancel_agent_turn', { sessionId });
      tauriTurnToSession.delete(turnId);
      return;
    }
  }

  markTurnCancelled(turnId);
}

export async function respondAgentPermission(
  sessionId: string,
  requestId: string,
  approved: boolean
): Promise<void> {
  if (isTauriRuntime() && !sessionId.startsWith('demo-session-')) {
    await invoke('respond_agent_permission', {
      sessionId,
      requestId,
      approved,
    });
  }
}

export async function stopAgentSession(sessionId: string): Promise<void> {
  for (const [k, v] of Array.from(tauriSessions.entries())) {
    if (v.sessionId === sessionId) tauriSessions.delete(k);
  }
  tauriSessionChannels.delete(sessionId);
  for (const [t, s] of Array.from(tauriTurnToSession.entries())) {
    if (s === sessionId) tauriTurnToSession.delete(t);
  }
  for (const [k, v] of Array.from(demoSessions.entries())) {
    if (v.sessionId === sessionId) demoSessions.delete(k);
  }

  if (isTauriRuntime() && !sessionId.startsWith('demo-session-')) {
    await invoke('stop_agent_session', { sessionId });
  }
}

export async function setAgentSessionModel(
  sessionId: string,
  model: string | null
): Promise<void> {
  if (!sessionId) return;
  const normalized = model?.trim() || null;
  if (isTauriRuntime() && !sessionId.startsWith('demo-session-')) {
    await invoke('set_agent_session_model', {
      sessionId,
      model: normalized,
    });
  }
  for (const [key, entry] of Array.from(tauriSessions.entries())) {
    if (entry.sessionId === sessionId) {
      tauriSessions.delete(key);
      const nextKey = buildSessionCacheKey(
        entry.providerId,
        entry.vaultPath,
        entry.conversationKey,
        normalized,
        entry.permissionMode
      );
      tauriSessions.set(nextKey, { ...entry, model: normalized });
    }
  }
}

const CHAT_SESSION_STORAGE_PREFIX = 'beread.chatSessions.v1::';

function chatSessionStorageKey(vaultPath: string): string {
  return `${CHAT_SESSION_STORAGE_PREFIX}${vaultPath}`;
}

function emptyVaultChatStoreData(vaultPath: string): VaultChatStoreData {
  return {
    version: 1,
    vaultPath,
    activeSessionId: null,
    sessions: [],
  };
}

function normalizeVaultChatStoreData(
  vaultPath: string,
  raw: unknown
): VaultChatStoreData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyVaultChatStoreData(vaultPath);
  }
  const obj = raw as Partial<VaultChatStoreData>;
  const sessions = Array.isArray(obj.sessions)
    ? (obj.sessions.filter(
        (s): s is PersistedChatSession =>
          Boolean(s && typeof s === 'object' && typeof s.id === 'string')
      ) as PersistedChatSession[])
    : [];
  const activeSessionId =
    typeof obj.activeSessionId === 'string' && obj.activeSessionId.length > 0
      ? obj.activeSessionId
      : null;
  return {
    version: typeof obj.version === 'number' && Number.isFinite(obj.version) ? obj.version : 1,
    vaultPath,
    activeSessionId,
    sessions,
  };
}

export async function loadVaultChatSessions(
  vaultPath: string
): Promise<VaultChatStoreData> {
  if (isTauriRuntime() && vaultPath && !isDemoPath(vaultPath)) {
    const loaded = await invoke<VaultChatStoreData>('load_vault_chat_sessions', {
      vaultPath,
    });
    return normalizeVaultChatStoreData(vaultPath, loaded);
  }

  if (typeof window === 'undefined' || !window.localStorage || !vaultPath) {
    return emptyVaultChatStoreData(vaultPath);
  }
  try {
    const raw = window.localStorage.getItem(chatSessionStorageKey(vaultPath));
    if (!raw) return emptyVaultChatStoreData(vaultPath);
    return normalizeVaultChatStoreData(vaultPath, JSON.parse(raw));
  } catch {
    return emptyVaultChatStoreData(vaultPath);
  }
}

function toPersistedSession(
  session: ChatConversation | PersistedChatSession
): PersistedChatSession {
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    providerId: session.providerId,
    model: session.model,
    externalSessionIds: { ...session.externalSessionIds },
    ...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
    associatedDocs: [...session.associatedDocs],
    messages: session.messages,
  };
}

export async function saveVaultChatSession(
  vaultPath: string,
  session: ChatConversation | PersistedChatSession,
  activeSessionId: string | null
): Promise<void> {
  if (!vaultPath) return;
  const persisted = toPersistedSession(session);
  if (isTauriRuntime() && !isDemoPath(vaultPath)) {
    await invoke<void>('save_vault_chat_session', {
      vaultPath,
      session: persisted,
      activeSessionId,
    });
    return;
  }

  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const raw = window.localStorage.getItem(chatSessionStorageKey(vaultPath));
      const existing = raw
        ? normalizeVaultChatStoreData(vaultPath, JSON.parse(raw))
        : emptyVaultChatStoreData(vaultPath);
      const nextSessions = existing.sessions.filter((s) => s.id !== persisted.id);
      nextSessions.push(persisted);
      nextSessions.sort((a, b) => {
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
        return a.id.localeCompare(b.id);
      });
      const normalized = normalizeVaultChatStoreData(vaultPath, {
        version: existing.version || 1,
        vaultPath,
        activeSessionId,
        sessions: nextSessions.slice(0, 50),
      });
      window.localStorage.setItem(
        chatSessionStorageKey(vaultPath),
        JSON.stringify(normalized)
      );
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }
}

export async function saveVaultChatSessions(
  vaultPath: string,
  data: VaultChatStoreData
): Promise<void> {
  const normalized = normalizeVaultChatStoreData(vaultPath, data);
  if (isTauriRuntime() && vaultPath && !isDemoPath(vaultPath)) {
    await invoke<void>('save_vault_chat_sessions', {
      vaultPath,
      data: normalized,
    });
    return;
  }

  if (typeof window !== 'undefined' && window.localStorage && vaultPath) {
    try {
      window.localStorage.setItem(
        chatSessionStorageKey(vaultPath),
        JSON.stringify(normalized)
      );
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }
}

function getDemoChatStorageUsage(vaultPath?: string | null): StorageUsageInfo {
  const dirPath = `${DEMO_VAULT_ROOT}/.beread/chat-sessions`;
  if (typeof window === 'undefined' || !window.localStorage) {
    return { dirPath, totalBytes: 0, cleanableBytes: 0, fileCount: 0, cleanableCount: 0 };
  }
  try {
    let totalBytes = 0;
    let fileCount = 0;
    if (vaultPath) {
      const raw = window.localStorage.getItem(chatSessionStorageKey(vaultPath));
      if (raw !== null) {
        totalBytes = textEncoder.encode(raw).length;
        fileCount = 1;
      }
    } else {
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(CHAT_SESSION_STORAGE_PREFIX)) {
          const val = window.localStorage.getItem(key) ?? '';
          totalBytes += textEncoder.encode(val).length;
          fileCount += 1;
        }
      }
    }
    return {
      dirPath,
      totalBytes,
      cleanableBytes: totalBytes,
      fileCount,
      cleanableCount: fileCount,
    };
  } catch {
    return { dirPath, totalBytes: 0, cleanableBytes: 0, fileCount: 0, cleanableCount: 0 };
  }
}

export async function getChatHistoryStorageUsage(
  vaultPath?: string | null
): Promise<StorageUsageInfo> {
  if (isTauriRuntime() && (!vaultPath || !isDemoPath(vaultPath))) {
    return invoke<StorageUsageInfo>('get_chat_history_storage_usage', {
      vaultPath: vaultPath ?? null,
    });
  }
  return getDemoChatStorageUsage(vaultPath);
}

export async function clearChatHistoryStorage(
  vaultPath?: string | null
): Promise<StorageUsageInfo> {
  if (isTauriRuntime() && (!vaultPath || !isDemoPath(vaultPath))) {
    return invoke<StorageUsageInfo>('clear_chat_history_storage', {
      vaultPath: vaultPath ?? null,
    });
  }

  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      if (vaultPath) {
        window.localStorage.removeItem(chatSessionStorageKey(vaultPath));
      } else {
        const keysToRemove: string[] = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const key = window.localStorage.key(i);
          if (key && key.startsWith(CHAT_SESSION_STORAGE_PREFIX)) {
            keysToRemove.push(key);
          }
        }
        for (const key of keysToRemove) {
          window.localStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage errors.
    }
  }
  return {
    dirPath: `${DEMO_VAULT_ROOT}/.beread/chat-sessions`,
    totalBytes: 0,
    cleanableBytes: 0,
    fileCount: 0,
    cleanableCount: 0,
  };
}

function getDemoSnapshotStorageUsage(): StorageUsageInfo {
  let totalBytes = 0;
  let fileCount = 0;
  for (const snap of demoSnapshots.values()) {
    for (const content of snap.values()) {
      totalBytes += textEncoder.encode(content).length;
      fileCount += 1;
    }
  }
  for (const content of demoBackups.values()) {
    totalBytes += textEncoder.encode(content).length;
    fileCount += 1;
  }
  return {
    dirPath: `${DEMO_VAULT_ROOT}/.beread/snapshots`,
    totalBytes,
    cleanableBytes: totalBytes,
    fileCount,
    cleanableCount: fileCount,
  };
}

export async function getSnapshotStorageUsage(
  vaultPath?: string | null
): Promise<StorageUsageInfo> {
  if (isTauriRuntime() && (!vaultPath || !isDemoPath(vaultPath))) {
    return invoke<StorageUsageInfo>('get_snapshot_storage_usage', {
      vaultPath: vaultPath ?? null,
    });
  }
  return getDemoSnapshotStorageUsage();
}

export async function clearSnapshotStorage(
  vaultPath?: string | null
): Promise<StorageUsageInfo> {
  if (isTauriRuntime() && (!vaultPath || !isDemoPath(vaultPath))) {
    return invoke<StorageUsageInfo>('clear_snapshot_storage', {
      vaultPath: vaultPath ?? null,
    });
  }
  demoSnapshots.clear();
  demoBackups.clear();
  demoTurnDiffs.clear();
  demoAcceptedBlocks.clear();
  return {
    dirPath: `${DEMO_VAULT_ROOT}/.beread/snapshots`,
    totalBytes: 0,
    cleanableBytes: 0,
    fileCount: 0,
    cleanableCount: 0,
  };
}

export async function pruneVaultSnapshots(
  vaultPath?: string | null
): Promise<StorageUsageInfo> {
  if (isTauriRuntime() && (!vaultPath || !isDemoPath(vaultPath))) {
    return invoke<StorageUsageInfo>('prune_vault_snapshots', {
      vaultPath: vaultPath ?? null,
    });
  }
  return getDemoSnapshotStorageUsage();
}

export async function computeTurnDiffs(
  turnId: string
): Promise<FileTurnDiff[]> {
  if (
    !demoTurnDiffs.has(turnId) &&
    !demoSnapshots.has(turnId) &&
    shouldUseTauriForPath()
  ) {
    const raw = await invoke<RustFileBlockDiffs[]>('compute_turn_diffs', {
      turnId,
    });
    return normalizeRawFileBlockDiffs(raw);
  }

  const snap = demoSnapshots.get(turnId);
  if (!snap) {
    return demoTurnDiffs.get(turnId) ?? [];
  }

  const demoFiles = getDemoFiles();
  const refreshed: FileTurnDiff[] = [];
  for (const [filePath, oldContent] of snap.entries()) {
    const currentContent = demoFiles.get(filePath) ?? '';
    const fileDiffs = buildDemoFileBlockDiff(filePath, oldContent, currentContent);
    const acceptedSet = demoAcceptedBlocks.get(`${turnId}::${filePath}`);
    for (const fd of fileDiffs) {
      const remaining = acceptedSet
        ? fd.diffs.filter((b) => !b.blockId || !acceptedSet.has(b.blockId))
        : fd.diffs;
      if (remaining.length > 0) {
        refreshed.push({ ...fd, diffs: remaining });
      }
    }
  }

  if (refreshed.length > 0) {
    demoTurnDiffs.set(turnId, refreshed);
  } else {
    demoTurnDiffs.delete(turnId);
  }
  return refreshed;
}

export async function acceptBlockDiff(
  vaultPath: string,
  turnId: string,
  filePath: string,
  blockId: string
): Promise<void> {
  if (!isTauriRuntime() || isDemoPath(vaultPath) || isDemoPath(filePath)) {
    try {
      const absPath = resolveDemoPath(filePath);
      const key = `${turnId}::${absPath}`;
      let setForFile = demoAcceptedBlocks.get(key);
      if (!setForFile) {
        setForFile = new Set<string>();
        demoAcceptedBlocks.set(key, setForFile);
      }
      setForFile.add(blockId);
    } catch {
      // Ignore invalid demo path in non-Tauri preview.
    }
    return;
  }
  await invoke('accept_block_diff', {
    vaultRoot: vaultPath,
    turnId,
    filePath,
    blockId,
  });
}

export async function acceptAllBlockDiffs(
  turnId: string,
  vaultRoot?: string | null
): Promise<void> {
  const effectiveVault = vaultRoot?.trim() || activeVaultRoot;
  if (!isTauriRuntime() || isDemoPath(effectiveVault)) {
    demoTurnDiffs.delete(turnId);
    for (const key of Array.from(demoAcceptedBlocks.keys())) {
      if (key.startsWith(`${turnId}::`)) {
        demoAcceptedBlocks.delete(key);
      }
    }
    return;
  }
  await invoke('accept_all_block_diffs', {
    turnId,
    vaultRoot: vaultRoot ?? null,
  });
}

export async function rejectBlockDiff(
  turnId: string,
  path: string,
  blockIndex: number,
  blockId?: string,
  expectedSha256?: string
): Promise<void> {
  if (!demoTurnDiffs.has(turnId) && !demoSnapshots.has(turnId) && shouldUseTauriForPath(path)) {
    await invoke('reject_block_diff', {
      turnId,
      filePath: path,
      blockId: blockId ?? `blk-${blockIndex}`,
      expectedSha256: expectedSha256 ?? null,
    });
    return;
  }

  const absPath = resolveDemoPath(path);
  const fileDiffs = demoTurnDiffs.get(turnId);
  const targetDiff = fileDiffs?.find(
    (d) => d.path === absPath || d.relPath === path || d.path === path
  );
  const block =
    (blockId ? targetDiff?.diffs?.find((b) => b.blockId === blockId) : undefined) ??
    targetDiff?.diffs?.[blockIndex];

  const demoFiles = getDemoFiles();
  const currentContent = demoFiles.get(absPath);
  if (expectedSha256 && currentContent !== undefined) {
    const currentSha = await computeSha256Hex(currentContent);
    if (currentSha !== expectedSha256) {
      throw new Error('该文件在 AI 修改后又被改动过，已停止撤销以免覆盖新内容。');
    }
  }
  if (block && currentContent !== undefined) {
    const fileBytes = textEncoder.encode(currentContent);
    const inRange =
      block.newStartByte >= 0 &&
      block.newEndByte >= block.newStartByte &&
      block.newEndByte <= fileBytes.length;
    // Only revert when the span still holds exactly what the AI wrote; otherwise the
    // user or a later turn changed it and reverting would clobber that newer content.
    const stillAiText =
      inRange &&
      textDecoder.decode(fileBytes.subarray(block.newStartByte, block.newEndByte)) ===
        (block.newText ?? '');
    if (!stillAiText) {
      throw new Error('该段内容在 AI 修改后又被改动过，已停止撤销以免覆盖新内容。');
    }
    {
      const replacementBytes = textEncoder.encode(block.oldText ?? '');
      const nextBytes = new Uint8Array(
        fileBytes.length - (block.newEndByte - block.newStartByte) + replacementBytes.length
      );
      nextBytes.set(fileBytes.subarray(0, block.newStartByte), 0);
      nextBytes.set(replacementBytes, block.newStartByte);
      nextBytes.set(
        fileBytes.subarray(block.newEndByte),
        block.newStartByte + replacementBytes.length
      );
      demoFiles.set(absPath, textDecoder.decode(nextBytes));
      demoModifiedMs.set(absPath, Date.now());
      notifyDemoWatchers([absPath], 'modified');
      return;
    }
  }

  const snap = demoSnapshots.get(turnId);
  const original = snap?.get(absPath);
  if (original !== undefined) {
    demoFiles.set(absPath, original);
    demoModifiedMs.set(absPath, Date.now());
    notifyDemoWatchers([absPath], 'modified');
  }
}

export async function listenTurnDiffs(
  onDiffs: (payload: TurnDiffsPayload) => void
): Promise<() => void> {
  demoTurnDiffListeners.add(onDiffs);

  let unlistenTauri: (() => void) | null = null;
  if (isTauriRuntime()) {
    const { listen } = await import('@tauri-apps/api/event');
    interface RustTurnDiffsPayload {
      turnId: string;
      vaultRoot?: string;
      diffs: RustFileBlockDiffs[];
    }
    unlistenTauri = await listen<RustTurnDiffsPayload>('agent:turn-diffs', (event) => {
      if (!event.payload) return;
      const normalized: TurnDiffsPayload = {
        turnId: event.payload.turnId,
        vaultRoot: event.payload.vaultRoot,
        diffs: normalizeRawFileBlockDiffs(event.payload.diffs),
      };
      onDiffs(normalized);
    });
  }

  return () => {
    demoTurnDiffListeners.delete(onDiffs);
    if (unlistenTauri) {
      unlistenTauri();
      unlistenTauri = null;
    }
  };
}

// --- Diagnostics logging & App updater IPC bridges ---

const LOG_LEVEL_SEVERITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const MAX_DEMO_LOG_ENTRIES = 200;
let demoLogLevel: LogLevel = 'info';
const demoLogEntries: LogEntry[] = [];

const demoUpdaterListeners: Set<(snapshot: AppUpdateSnapshot) => void> = new Set();

let demoUpdateSnapshot: AppUpdateSnapshot = {
  currentVersion: '0.1.0',
  currentBuild: 0,
  edition: 'dev',
  runningChannel: 'stable',
  updateChannel: 'stable',
  allowsAppUpdates: false,
  autoUpdateEnabled: true,
  checkStatus: 'neverChecked',
  lastCheckedAt: null,
  lastError: null,
  availableUpdate: null,
  stagedVersion: null,
  installProgress: {
    phase: 'idle',
    targetVersion: null,
    downloadedBytes: 0,
    totalBytes: null,
    fraction: 0,
    message: null,
  },
  whatsNew: null,
  changelogEntries: [],
  openVersionPageOnLaunch: false,
};

function cloneDemoUpdateSnapshot(): AppUpdateSnapshot {
  return {
    ...demoUpdateSnapshot,
    availableUpdate: demoUpdateSnapshot.availableUpdate
      ? { ...demoUpdateSnapshot.availableUpdate }
      : null,
    installProgress: { ...demoUpdateSnapshot.installProgress },
    whatsNew: demoUpdateSnapshot.whatsNew
      ? {
          ...demoUpdateSnapshot.whatsNew,
          entries: demoUpdateSnapshot.whatsNew.entries.map((e) => ({ ...e })),
        }
      : null,
    changelogEntries: demoUpdateSnapshot.changelogEntries.map((e) => ({ ...e })),
  };
}

function notifyDemoUpdaterListeners(): void {
  const snapshot = cloneDemoUpdateSnapshot();
  for (const listener of demoUpdaterListeners) {
    listener(snapshot);
  }
}

function buildDemoLogInfo(): LogInfo {
  const totalBytes = demoLogEntries.reduce(
    (sum, entry) => sum + textEncoder.encode(entry.raw).length + 1,
    0
  );
  return {
    logDir: `${DEMO_VAULT_ROOT}/.beread/logs`,
    currentLogPath: `${DEMO_VAULT_ROOT}/.beread/logs/beread.log`,
    level: demoLogLevel,
    totalBytes,
    cleanableBytes: 0,
    fileCount: demoLogEntries.length > 0 ? 1 : 0,
    cleanableCount: 0,
  };
}

export async function logFrontendEvent(
  level: LogLevel,
  target: string,
  message: string
): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('log_frontend_event', { level, target, message });
    return;
  }

  if (LOG_LEVEL_SEVERITY[level] < LOG_LEVEL_SEVERITY[demoLogLevel]) {
    return;
  }
  const timestamp = new Date().toISOString();
  const raw = `${timestamp} [${level.toUpperCase()}] ${target}: ${message}`;
  demoLogEntries.push({ timestamp, level, target, message, raw });
  if (demoLogEntries.length > MAX_DEMO_LOG_ENTRIES) {
    demoLogEntries.splice(0, demoLogEntries.length - MAX_DEMO_LOG_ENTRIES);
  }
}

export async function getLogInfo(): Promise<LogInfo> {
  const info = isTauriRuntime()
    ? await invoke<LogInfo>('get_log_info')
    : buildDemoLogInfo();
  if (info?.level) {
    setCachedFrontendLogLevel(info.level);
  }
  return info;
}

export async function setLogLevel(level: LogLevel): Promise<LogInfo> {
  let info: LogInfo;
  if (isTauriRuntime()) {
    info = await invoke<LogInfo>('set_log_level', { level });
  } else {
    demoLogLevel = level;
    info = buildDemoLogInfo();
  }
  setCachedFrontendLogLevel(info?.level ?? level);
  return info;
}

export async function readRecentLogs(
  maxLines?: number,
  minLevel?: LogLevel
): Promise<LogEntry[]> {
  if (isTauriRuntime()) {
    return invoke<LogEntry[]>('read_recent_logs', {
      maxLines: maxLines ?? null,
      minLevel: minLevel ?? null,
    });
  }

  const threshold = minLevel ? LOG_LEVEL_SEVERITY[minLevel] : 0;
  const filtered = demoLogEntries.filter(
    (entry) => LOG_LEVEL_SEVERITY[entry.level] >= threshold
  );
  if (maxLines !== undefined) {
    if (maxLines <= 0) {
      return [];
    }
    return filtered.slice(-maxLines);
  }
  return [...filtered];
}

export async function openLogDir(): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('open_log_dir');
  }
}

export async function clearOldLogs(): Promise<LogInfo> {
  if (isTauriRuntime()) {
    return invoke<LogInfo>('clear_old_logs');
  }
  demoLogEntries.length = 0;
  return buildDemoLogInfo();
}

export async function getDiagnosticsSummary(): Promise<string> {
  if (isTauriRuntime()) {
    return invoke<string>('get_diagnostics_summary');
  }

  const info = buildDemoLogInfo();
  return [
    `BeRead Diagnostics Summary (Browser Preview)`,
    `Version: ${demoUpdateSnapshot.currentVersion} (${demoUpdateSnapshot.edition})`,
    `Log Level: ${info.level}`,
    `Log Entries: ${demoLogEntries.length}`,
    `Update Check Status: ${demoUpdateSnapshot.checkStatus}`,
  ].join('\n');
}

export async function exportDiagnosticsLog(
  destPath?: string
): Promise<string | null> {
  if (isTauriRuntime()) {
    return invoke<string | null>('export_diagnostics_log', {
      destPath: destPath ?? null,
    });
  }

  const summary = await getDiagnosticsSummary();
  const lines = demoLogEntries.map((entry) => entry.raw);
  const content = [
    summary,
    '',
    '--- In-Memory Ring Buffer ---',
    ...(lines.length > 0 ? lines : ['(no buffered entries)']),
    '',
  ].join('\n');

  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return null;
  }

  const today = new Date().toISOString().slice(0, 10);
  const defaultName = `beread-diagnostics-${today}.log`;
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = defaultName;
    anchor.style.display = 'none';
    document.body?.appendChild(anchor);
    anchor.click();
    document.body?.removeChild(anchor);
    return defaultName;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function getAppUpdateState(): Promise<AppUpdateSnapshot> {
  if (isTauriRuntime()) {
    return invoke<AppUpdateSnapshot>('get_app_update_state');
  }
  return cloneDemoUpdateSnapshot();
}

export async function checkForUpdates(
  manual?: boolean
): Promise<AppUpdateSnapshot> {
  if (isTauriRuntime()) {
    return invoke<AppUpdateSnapshot>('check_for_updates', {
      manual: Boolean(manual),
    });
  }

  demoUpdateSnapshot = {
    ...demoUpdateSnapshot,
    checkStatus: 'upToDate',
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
  };
  notifyDemoUpdaterListeners();
  return cloneDemoUpdateSnapshot();
}

export async function setAutoUpdateEnabled(
  enabled: boolean
): Promise<AppUpdateSnapshot> {
  if (isTauriRuntime()) {
    return invoke<AppUpdateSnapshot>('set_auto_update_enabled', { enabled });
  }

  demoUpdateSnapshot = {
    ...demoUpdateSnapshot,
    autoUpdateEnabled: enabled,
  };
  notifyDemoUpdaterListeners();
  return cloneDemoUpdateSnapshot();
}

export async function setUpdateChannel(
  channel: UpdateChannel
): Promise<AppUpdateSnapshot> {
  if (isTauriRuntime()) {
    return invoke<AppUpdateSnapshot>('set_update_channel', { channel });
  }

  const channelIncludes = (sub: UpdateChannel, cand: UpdateChannel): boolean => {
    if (sub === 'beta') return true;
    if (sub === 'preview') return cand === 'stable' || cand === 'preview';
    return cand === 'stable';
  };
  const inferChannel = (version: string): UpdateChannel => {
    if (/-beta\.\d+$/i.test(version)) return 'beta';
    if (/-preview\.\d+$/i.test(version)) return 'preview';
    return 'stable';
  };

  let nextAvailable = demoUpdateSnapshot.availableUpdate;
  let nextStaged = demoUpdateSnapshot.stagedVersion;
  let nextStatus = demoUpdateSnapshot.checkStatus;
  let nextProgress = demoUpdateSnapshot.installProgress;

  if (nextAvailable && !channelIncludes(channel, inferChannel(nextAvailable.version))) {
    nextAvailable = null;
    nextStatus = 'upToDate';
  }
  if (nextStaged && !channelIncludes(channel, inferChannel(nextStaged))) {
    nextStaged = null;
    if (nextProgress.phase === 'ready') {
      nextProgress = {
        phase: 'idle',
        targetVersion: null,
        downloadedBytes: 0,
        totalBytes: null,
        fraction: 0,
        message: null,
      };
    }
  }

  demoUpdateSnapshot = {
    ...demoUpdateSnapshot,
    updateChannel: channel,
    availableUpdate: nextAvailable,
    stagedVersion: nextStaged,
    checkStatus: nextStatus,
    installProgress: nextProgress,
  };
  notifyDemoUpdaterListeners();
  return cloneDemoUpdateSnapshot();
}

export async function syncInstallBlockers(
  hasUnsavedEdits: boolean,
  hasActiveAgentTurn: boolean
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('sync_install_blockers', {
      hasUnsavedEdits,
      hasActiveAgentTurn,
    });
  } catch {
    // Non-fatal; installAvailableUpdate also passes blocker flags explicitly.
  }
}

export async function installAvailableUpdate(
  hasUnsavedEdits: boolean,
  hasActiveAgentTurn: boolean
): Promise<AppUpdateSnapshot> {
  if (isTauriRuntime()) {
    return invoke<AppUpdateSnapshot>('install_available_update', {
      hasUnsavedEdits,
      hasActiveAgentTurn,
    });
  }

  return cloneDemoUpdateSnapshot();
}

export async function dismissWhatsNew(
  version: string
): Promise<AppUpdateSnapshot> {
  if (isTauriRuntime()) {
    return invoke<AppUpdateSnapshot>('dismiss_whats_new', { version });
  }

  if (
    demoUpdateSnapshot.whatsNew &&
    demoUpdateSnapshot.whatsNew.toVersion === version
  ) {
    demoUpdateSnapshot = {
      ...demoUpdateSnapshot,
      whatsNew: {
        ...demoUpdateSnapshot.whatsNew,
        dismissed: true,
      },
      openVersionPageOnLaunch: false,
    };
    notifyDemoUpdaterListeners();
  }
  return cloneDemoUpdateSnapshot();
}

export async function getUpdateCacheUsage(): Promise<StorageUsageInfo> {
  if (isTauriRuntime()) {
    return invoke<StorageUsageInfo>('get_update_cache_usage');
  }

  return {
    dirPath: `${DEMO_VAULT_ROOT}/.beread/updates`,
    totalBytes: 0,
    cleanableBytes: 0,
    fileCount: 0,
    cleanableCount: 0,
  };
}

export async function clearUpdateCache(): Promise<StorageUsageInfo> {
  if (isTauriRuntime()) {
    return invoke<StorageUsageInfo>('clear_update_cache');
  }

  return {
    dirPath: `${DEMO_VAULT_ROOT}/.beread/updates`,
    totalBytes: 0,
    cleanableBytes: 0,
    fileCount: 0,
    cleanableCount: 0,
  };
}

export async function openReleasePage(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('open_release_page', { url });
    return;
  }

  if (typeof window !== 'undefined' && /^https?:\/\//i.test(url)) {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export async function listenUpdaterState(
  onChange: (snapshot: AppUpdateSnapshot) => void
): Promise<() => void> {
  demoUpdaterListeners.add(onChange);

  let unlistenTauri: (() => void) | null = null;
  if (isTauriRuntime()) {
    const { listen } = await import('@tauri-apps/api/event');
    unlistenTauri = await listen<AppUpdateSnapshot>(
      'updater:state-changed',
      (event) => {
        if (event.payload) {
          onChange(event.payload);
        }
      }
    );
  }

  return () => {
    demoUpdaterListeners.delete(onChange);
    if (unlistenTauri) {
      unlistenTauri();
      unlistenTauri = null;
    }
  };
}
