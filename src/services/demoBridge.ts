import type {
  AgentProviderCapabilities,
  AgentProviderInfo,
  AgentProviderModel,
  AiProvidersConfigView,
  AppUpdateSnapshot,
  BuiltinAiConfigView,
  BuiltinAuthMethod,
  BuiltinVendor,
  BuiltinVendorStatusView,
  CustomAcpConfigView,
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
  S3ConnectionProbeResult,
  S3E2eeMigrationResult,
  S3EncryptionMode,
  S3ParsedPasteResult,
  S3SyncResult,
  S3VaultConfigInput,
  S3VaultConfigView,
  S3VaultStatusInfo,
  SaveBuiltinAiConfigInput,
  SearchMatch,
  StorageUsageInfo,
  SurgicalPatchRequest,
  TreeNode,
  TurnDiffsPayload,
  UnifiedAgentEvent,
  VaultAssetEntry,
  VaultChatStoreData,
} from '../types';
import type {
  DocumentReadResult,
  DocumentWriteResult,
  FileStatResult,
  PatchDocumentResult,
  RevertTurnResult,
  SendAgentTurnRequest,
} from './bridge';
import { DEMO_VAULT_ROOT, createInitialDemoFilesMap } from './demoVault';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Len = (s: string): number => textEncoder.encode(s).length;

const SAFE_MEDIA_ASSET_NAME_RE =
  /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|heic|heif|ico|jfif|mp4|mov|webm|m4v|mkv|avi|ogv|3gp|mp3|wav|m4a|ogg|flac|aac|opus|weba|aiff?|pdf)$/i;
const CHAT_SESSION_STORAGE_PREFIX = 'beread.chatSessions.v1::';
const MAX_DEMO_LOG_ENTRIES = 200;
const LOG_LEVEL_SEVERITY: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let demoFilesCache: Map<string, string> | null = null;
const demoModifiedMs = new Map<string, number>();
const demoBinaryAssets = new Map<string, string>();
const demoFolders = new Set<string>();
const demoBackups = new Map<string, string>();
const demoSnapshots = new Map<string, Map<string, string>>();
const demoTurnDiffs = new Map<string, FileBlockDiffs[]>();
const demoAcceptedBlocks = new Map<string, Set<string>>();
const demoWatchers = new Set<{ rootPath: string; onChanged: (events: DiskChangeEvent[]) => void }>();

interface SimulatedTurnState {
  cancelled: boolean;
  timers: Set<ReturnType<typeof setTimeout>>;
  resolvers: Set<() => void>;
}

const activeSimulatedTurns = new Map<string, SimulatedTurnState>();
let demoLogLevel: LogLevel = 'info';
const demoLogEntries: LogEntry[] = [];

const DEMO_UPDATE_SNAPSHOT: AppUpdateSnapshot = {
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

function getDemoFiles(): Map<string, string> {
  if (!demoFilesCache) {
    demoFilesCache = createInitialDemoFilesMap();
    const baseTs = Date.now();
    let offset = 0;
    for (const filePath of demoFilesCache.keys()) {
      if (!demoModifiedMs.has(filePath)) demoModifiedMs.set(filePath, baseTs - offset * 1000);
      offset += 1;
    }
  }
  return demoFilesCache;
}

const isDemoPath = (path: string): boolean =>
  path === DEMO_VAULT_ROOT || path.startsWith(`${DEMO_VAULT_ROOT}/`);
const isMarkdownFilename = (name: string): boolean => /\.(md|markdown|mdx)$/i.test(name);
const getStorage = (): Storage | null =>
  typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;

function resolveDemoPath(relOrAbsPath: string): string {
  const trimmed = relOrAbsPath.trim();
  if (!trimmed) throw new Error('Path cannot be empty');
  const raw = isDemoPath(trimmed) ? trimmed : `${DEMO_VAULT_ROOT}/${trimmed.replace(/^\/+/, '')}`;
  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new Error(`Parent directory traversal ('..') is forbidden: ${relOrAbsPath}`);
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

const toDemoRelPath = (absPath: string, rootPath = DEMO_VAULT_ROOT): string => {
  const prefix = rootPath.endsWith('/') ? rootPath : `${rootPath}/`;
  return absPath.startsWith(prefix) ? absPath.slice(prefix.length) : absPath;
};

const storageUsage = (subdir: string, totalBytes = 0, fileCount = 0): StorageUsageInfo => ({
  dirPath: `${DEMO_VAULT_ROOT}/.beread/${subdir}`,
  totalBytes,
  cleanableBytes: totalBytes,
  fileCount,
  cleanableCount: fileCount,
});

function hasPrefixIn(keys: Iterable<string>, prefix: string): boolean {
  for (const k of keys) if (k.startsWith(prefix)) return true;
  return false;
}

const hasDemoFolder = (absPath: string): boolean =>
  demoFolders.has(absPath) ||
  hasPrefixIn(getDemoFiles().keys(), `${absPath}/`) ||
  hasPrefixIn(demoFolders, `${absPath}/`);

function ensureDemoParentFolders(absFilePath: string): void {
  const prefix = `${DEMO_VAULT_ROOT}/`;
  if (!absFilePath.startsWith(prefix)) return;
  const segments = absFilePath.slice(prefix.length).split('/').filter(Boolean);
  let cursor = DEMO_VAULT_ROOT;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = `${cursor}/${segments[i]}`;
    demoFolders.add(cursor);
  }
}

function setDemoFile(absPath: string, content: string, ensureParents = false): void {
  if (ensureParents) ensureDemoParentFolders(absPath);
  getDemoFiles().set(absPath, content);
  demoModifiedMs.set(absPath, Date.now());
}

function spliceUtf8Bytes(
  fileBytes: Uint8Array,
  startByte: number,
  endByte: number,
  replacementText: string
): string {
  const rep = textEncoder.encode(replacementText);
  const next = new Uint8Array(fileBytes.length - (endByte - startByte) + rep.length);
  next.set(fileBytes.subarray(0, startByte), 0);
  next.set(rep, startByte);
  next.set(fileBytes.subarray(endByte), startByte + rep.length);
  return textDecoder.decode(next);
}

function triggerBrowserDownload(fileName: string, content: string, mimeType: string): string | null {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return null;
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.style.display = 'none';
    document.body?.appendChild(anchor);
    anchor.click();
    document.body?.removeChild(anchor);
    return fileName;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function computeSha256Hex(content: string): Promise<string> {
  const bytes = textEncoder.encode(content);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  let h1 = 0xdeadbeef ^ bytes.length;
  let h2 = 0x41c6ce57 ^ bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 2654435761);
    h2 = Math.imul(h2 ^ bytes[i], 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function notifyDemoWatchers(changedPaths: string[], kind: 'modified' | 'deleted' = 'modified'): void {
  if (changedPaths.length === 0) return;
  for (const watcher of demoWatchers) {
    const relevant = changedPaths.filter(
      (p) => p === watcher.rootPath || p.startsWith(`${watcher.rootPath}/`)
    );
    if (relevant.length > 0) {
      watcher.onChanged(
        relevant.map(
          (p) =>
            ({
              kind,
              path: p,
              relPath: toDemoRelPath(p, watcher.rootPath),
              vaultRoot: watcher.rootPath,
            }) as unknown as DiskChangeEvent
        )
      );
    }
  }
}

function clearDemoAcceptedBlocks(turnId: string): void {
  const prefix = `${turnId}::`;
  for (const key of Array.from(demoAcceptedBlocks.keys())) {
    if (key.startsWith(prefix)) demoAcceptedBlocks.delete(key);
  }
}

const chatSessionStorageKey = (vaultPath: string): string =>
  `${CHAT_SESSION_STORAGE_PREFIX}${vaultPath}`;

function listChatStorageKeys(vaultPath?: string | null): string[] {
  const storage = getStorage();
  if (!storage) return [];
  if (vaultPath) {
    const key = chatSessionStorageKey(vaultPath);
    return storage.getItem(key) !== null ? [key] : [];
  }
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(CHAT_SESSION_STORAGE_PREFIX)) keys.push(key);
  }
  return keys;
}

export const getDemoBinaryAsset = (resolvedPath: string): string | undefined =>
  demoBinaryAssets.size > 0 ? demoBinaryAssets.get(resolvedPath) : undefined;

export const hasDemoSnapshot = (turnId: string): boolean => demoSnapshots.has(turnId);

export const hasDemoTurnData = (turnId: string): boolean =>
  demoTurnDiffs.has(turnId) || demoSnapshots.has(turnId);

export function listVaultTree(rootPath: string): TreeNode[] {
  const normalizedRoot = rootPath.replace(/\/+$/, '') || DEMO_VAULT_ROOT;
  const prefix = `${normalizedRoot}/`;
  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: TreeNode[];
  }
  const rootDir: MutableDir = { name: '', path: normalizedRoot, dirs: new Map(), files: [] };

  const ensureDir = (segments: string[]): MutableDir => {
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
      const segs = folderPath.slice(prefix.length).split('/').filter(Boolean);
      if (segs.length > 0) ensureDir(segs);
    }
  }
  for (const [filePath, content] of getDemoFiles().entries()) {
    if (!filePath.startsWith(prefix)) continue;
    const segs = filePath.slice(prefix.length).split('/').filter(Boolean);
    if (segs.length === 0) continue;
    const fileName = segs[segs.length - 1];
    ensureDir(segs.slice(0, -1)).files.push({
      name: fileName,
      path: filePath,
      isDir: false,
      isMarkdown: isMarkdownFilename(fileName),
      isIcloudPlaceholder: false,
      modifiedMs: demoModifiedMs.get(filePath),
      size: utf8Len(content),
    });
  }

  const rootPriority = (name: string) =>
    name === '产品研究路书（回溯）.md' ? 0 : name === 'Welcome to BeRead.md' ? 1 : 2;
  const finalize = (dir: MutableDir, isRoot: boolean): TreeNode[] => [
    ...Array.from(dir.dirs.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((sub) => ({
        name: sub.name,
        path: sub.path,
        isDir: true,
        isMarkdown: false,
        isIcloudPlaceholder: false,
        children: finalize(sub, false),
      })),
    ...[...dir.files].sort((a, b) =>
      isRoot
        ? rootPriority(a.name) - rootPriority(b.name) || a.name.localeCompare(b.name)
        : a.name.localeCompare(b.name)
    ),
  ];

  return finalize(rootDir, true);
}

export async function readDocument(path: string): Promise<DocumentReadResult> {
  const absPath = resolveDemoPath(path);
  const content = getDemoFiles().get(absPath);
  if (content === undefined) throw new Error(`Demo document not found: ${path}`);
  return {
    path: absPath,
    content,
    sha256: await computeSha256Hex(content),
    modifiedMs: demoModifiedMs.get(absPath) ?? null,
  };
}

export async function statVaultFile(path: string): Promise<FileStatResult | null> {
  const absPath = resolveDemoPath(path);
  const content = getDemoFiles().get(absPath);
  if (content === undefined) return null;
  return {
    path: absPath,
    relPath: toDemoRelPath(absPath),
    sha256: await computeSha256Hex(content),
    byteLen: utf8Len(content),
    modifiedMs: demoModifiedMs.get(absPath) ?? null,
    isIcloudPlaceholder: false,
  };
}

export async function writeDocumentAtomic(
  path: string,
  content: string,
  expectedSha256?: string
): Promise<DocumentWriteResult> {
  const absPath = resolveDemoPath(path);
  const existing = getDemoFiles().get(absPath);
  if (expectedSha256 && existing !== undefined && (await computeSha256Hex(existing)) !== expectedSha256) {
    throw new Error('CONFLICT: File changed on disk since last read; refusing to overwrite');
  }
  setDemoFile(absPath, content, true);
  return { path: absPath, sha256: await computeSha256Hex(content) };
}

export async function patchDocumentBytes(
  patch: SurgicalPatchRequest,
  expectedBaseSha256?: string
): Promise<PatchDocumentResult> {
  const absPath = resolveDemoPath(patch.filePath);
  const current = getDemoFiles().get(absPath);
  if (current === undefined) throw new Error(`Demo document not found: ${patch.filePath}`);
  if (expectedBaseSha256 && (await computeSha256Hex(current)) !== expectedBaseSha256) {
    throw new Error('CONFLICT: Base file hash mismatch; document modified externally before patch');
  }

  const fileBytes = textEncoder.encode(current);
  if (patch.startByte < 0 || patch.endByte < patch.startByte || patch.endByte > fileBytes.length) {
    throw new Error(
      `Invalid byte range [${patch.startByte}, ${patch.endByte}) for ${patch.filePath} (len=${fileBytes.length})`
    );
  }
  const currentSliceText = textDecoder.decode(fileBytes.subarray(patch.startByte, patch.endByte));
  if (currentSliceText !== patch.expectedOldUtf8) {
    throw new Error(
      `Optimistic lock mismatch at [${patch.startByte}, ${patch.endByte}): expected "${patch.expectedOldUtf8}", found "${currentSliceText}"`
    );
  }

  const nextContent = spliceUtf8Bytes(fileBytes, patch.startByte, patch.endByte, patch.newUtf8);
  setDemoFile(absPath, nextContent);
  return { path: absPath, sha256: await computeSha256Hex(nextContent) };
}

export async function createVaultFile(relPath: string, content = ''): Promise<DocumentWriteResult> {
  const absPath = resolveDemoPath(relPath);
  if (getDemoFiles().has(absPath)) throw new Error(`File already exists: ${relPath}`);
  setDemoFile(absPath, content, true);
  notifyDemoWatchers([absPath], 'modified');
  return { path: absPath, sha256: await computeSha256Hex(content) };
}

export function createVaultFolder(relPath: string): void {
  const absPath = resolveDemoPath(relPath);
  ensureDemoParentFolders(`${absPath}/placeholder`);
  demoFolders.add(absPath);
  notifyDemoWatchers([absPath], 'modified');
}

export function renameVaultEntry(fromPath: string, toPath: string): string {
  const fromAbs = resolveDemoPath(fromPath);
  const toAbs = resolveDemoPath(toPath);
  if (fromAbs === DEMO_VAULT_ROOT || toAbs === DEMO_VAULT_ROOT) {
    throw new Error('INVALID_PATH: Cannot rename vault root directory');
  }

  const demoFiles = getDemoFiles();
  const fromIsFile = demoFiles.has(fromAbs);
  const fromPrefix = `${fromAbs}/`;
  const fromIsFolder = !fromIsFile && hasDemoFolder(fromAbs);
  if (!fromIsFile && !fromIsFolder) throw new Error(`NOT_FOUND: Source entry not found: ${fromPath}`);
  if (fromAbs === toAbs) return toAbs;
  if (fromIsFolder && toAbs.startsWith(fromPrefix)) {
    throw new Error('INVALID_MOVE: Cannot move a folder into itself or a subfolder');
  }
  if (demoFiles.has(toAbs) || hasDemoFolder(toAbs)) {
    throw new Error(`ALREADY_EXISTS: Destination already exists: ${toPath}`);
  }

  if (fromIsFile) {
    const existing = demoFiles.get(fromAbs)!;
    demoFiles.delete(fromAbs);
    demoModifiedMs.delete(fromAbs);
    setDemoFile(toAbs, existing, true);
    notifyDemoWatchers([fromAbs], 'deleted');
    notifyDemoWatchers([toAbs], 'modified');
    return toAbs;
  }

  const movedFiles: Array<[string, string]> = [];
  for (const [k, v] of Array.from(demoFiles.entries())) {
    if (!k.startsWith(fromPrefix)) continue;
    const nextPath = `${toAbs}/${k.slice(fromPrefix.length)}`;
    movedFiles.push([k, nextPath]);
    demoFiles.delete(k);
    demoModifiedMs.delete(k);
    setDemoFile(nextPath, v);
  }
  const nextFolders: string[] = [];
  for (const folder of Array.from(demoFolders)) {
    if (folder === fromAbs || folder.startsWith(fromPrefix)) {
      demoFolders.delete(folder);
      nextFolders.push(`${toAbs}${folder.slice(fromAbs.length)}`);
    }
  }
  for (const folder of nextFolders) demoFolders.add(folder);
  ensureDemoParentFolders(`${toAbs}/placeholder`);

  notifyDemoWatchers(movedFiles.length > 0 ? movedFiles.map(([p]) => p) : [fromAbs], 'deleted');
  notifyDemoWatchers(movedFiles.length > 0 ? movedFiles.map(([, p]) => p) : [toAbs], 'modified');
  return toAbs;
}

export function deleteVaultEntry(path: string): void {
  const demoFiles = getDemoFiles();
  const absPath = resolveDemoPath(path);
  const prefix = `${absPath}/`;
  const deletedPaths: string[] = [];

  for (const k of Array.from(demoFiles.keys())) {
    if (k === absPath || k.startsWith(prefix)) {
      demoFiles.delete(k);
      demoModifiedMs.delete(k);
      deletedPaths.push(k);
    }
  }
  for (const folder of Array.from(demoFolders)) {
    if (folder === absPath || folder.startsWith(prefix)) demoFolders.delete(folder);
  }
  notifyDemoWatchers(deletedPaths, 'deleted');
}

export function deleteEmptyVaultDir(path: string): boolean {
  const absPath = resolveDemoPath(path);
  if (absPath === DEMO_VAULT_ROOT) return false;
  const prefix = `${absPath}/`;
  if (
    getDemoFiles().has(absPath) ||
    demoBinaryAssets.has(absPath) ||
    hasPrefixIn(getDemoFiles().keys(), prefix) ||
    hasPrefixIn(demoBinaryAssets.keys(), prefix) ||
    hasPrefixIn(demoFolders, prefix)
  ) {
    return false;
  }
  return demoFolders.delete(absPath);
}

export async function duplicateVaultFile(path: string): Promise<DocumentWriteResult> {
  const demoFiles = getDemoFiles();
  const absPath = resolveDemoPath(path);
  const content = demoFiles.get(absPath);
  if (content === undefined) throw new Error(`NOT_FOUND: Source file not found: ${path}`);

  const lastSlash = absPath.lastIndexOf('/');
  const parentDir = lastSlash > 0 ? absPath.slice(0, lastSlash) : DEMO_VAULT_ROOT;
  const fileName = lastSlash >= 0 ? absPath.slice(lastSlash + 1) : absPath;
  const dotIdx = fileName.lastIndexOf('.');
  const hasExt = dotIdx > 0 && dotIdx < fileName.length - 1;
  const rawStem = hasExt ? fileName.slice(0, dotIdx) : fileName;
  const ext = hasExt ? fileName.slice(dotIdx) : '';
  const baseStem = rawStem.replace(/ 副本(?: \d+)?$/, '') || rawStem;

  let destAbs: string | null = null;
  for (let idx = 1; idx <= 9999; idx += 1) {
    const candidateAbs = `${parentDir}/${idx === 1 ? `${baseStem} 副本${ext}` : `${baseStem} 副本 ${idx}${ext}`}`;
    if (!demoFiles.has(candidateAbs) && !demoFolders.has(candidateAbs)) {
      destAbs = candidateAbs;
      break;
    }
  }
  if (!destAbs) throw new Error('ALREADY_EXISTS: Could not find an available duplicate filename');

  setDemoFile(destAbs, content, true);
  notifyDemoWatchers([destAbs], 'modified');
  return { path: destAbs, sha256: await computeSha256Hex(content) };
}

export function readVaultBinaryBase64(path: string): string | null {
  try {
    const dataUrl = demoBinaryAssets.get(resolveDemoPath(path));
    if (!dataUrl) return null;
    const marker = ';base64,';
    const idx = dataUrl.indexOf(marker);
    return idx >= 0 ? dataUrl.slice(idx + marker.length) : null;
  } catch {
    return null;
  }
}

export const exportHtmlDocument = (defaultName: string, htmlContent: string): string | null =>
  triggerBrowserDownload(defaultName, htmlContent, 'text/html;charset=utf-8');

export function searchVault(query: string): SearchMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: SearchMatch[] = [];
  for (const [filePath, content] of getDemoFiles().entries()) {
    const name = filePath.split('/').pop() ?? filePath;
    const nameMatches = name.toLowerCase().includes(needle);
    const relPath = toDemoRelPath(filePath);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineMatches = lines[i].toLowerCase().includes(needle);
      if (lineMatches || nameMatches) {
        const snippet = lines[i].trim().slice(0, 200);
        matches.push({
          path: filePath,
          relPath,
          name,
          line: i + 1,
          lineNumber: i + 1,
          snippet,
          excerpt: snippet,
        } as unknown as SearchMatch);
        if (matches.length >= 100) return matches;
        if (nameMatches && !lineMatches) break;
      }
    }
  }
  return matches;
}

export function saveUnsavedBackup(path: string, content: string): string {
  const stem = (path.split('/').pop() ?? 'untitled').replace(/\.[^.]+$/, '') || 'untitled';
  const backupPath = `${DEMO_VAULT_ROOT}/.beread/snapshots/unsaved-${Date.now()}-${stem}.md`;
  demoBackups.set(backupPath, content);
  return backupPath;
}

export const gitStatus = (): GitStatusInfo =>
  ({ isRepo: false, branch: null, ahead: 0, behind: 0, dirtyCount: 0, hasRemote: false }) as unknown as GitStatusInfo;

export const gitSync = (): GitSyncResult =>
  ({
    ok: true,
    committed: false,
    pushed: false,
    pulled: false,
    summary: 'DemoVault (Git sync unavailable in browser preview)',
    message: 'DemoVault (Git sync unavailable in browser preview)',
  }) as unknown as GitSyncResult;

export function registerExternalFiles(paths: string[]): ExternalFileEntry[] {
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
    const existing = demoFiles.get(trimmed);
    entries.push({
      path: trimmed,
      name,
      parentDir: lastSlash > 0 ? normalized.slice(0, lastSlash) : '/',
      sizeBytes: existing !== undefined ? utf8Len(existing) : 0,
      modifiedMs: demoModifiedMs.get(trimmed) ?? Date.now(),
    });
  }
  return entries;
}

export function writeVaultBinaryAsset(relPath: string, dataBase64: string, mime: string): string {
  const absPath = resolveDemoPath(relPath);
  ensureDemoParentFolders(absPath);
  const dataUrl = `data:${mime};base64,${dataBase64}`;
  demoBinaryAssets.set(absPath, dataUrl);
  demoModifiedMs.set(absPath, Date.now());
  return dataUrl;
}

export const writeLooseAsset = (safeName: string, base64Data: string, mime: string): string =>
  writeVaultBinaryAsset(`loose-assets/${safeName}`, base64Data, mime);

export function listVaultAssets(): VaultAssetEntry[] {
  const entries: VaultAssetEntry[] = [];
  const marker = ';base64,';
  for (const [absPath, dataUrl] of demoBinaryAssets.entries()) {
    const relPath = toDemoRelPath(absPath);
    const name = absPath.split('/').pop() ?? absPath;
    if (!SAFE_MEDIA_ASSET_NAME_RE.test(name)) continue;
    const b64Idx = dataUrl.indexOf(marker);
    const b64Len = b64Idx >= 0 ? dataUrl.length - (b64Idx + marker.length) : 0;
    entries.push({
      path: absPath,
      relPath,
      name,
      sizeBytes: Math.floor((b64Len * 3) / 4),
      modifiedMs: demoModifiedMs.get(absPath) ?? null,
      inRootAssets: relPath.startsWith('assets/'),
    });
  }
  return entries.sort(
    (a, b) => a.relPath.toLowerCase().localeCompare(b.relPath.toLowerCase()) || a.relPath.localeCompare(b.relPath)
  );
}

export function watchVault(
  rootPath: string,
  onChanged: (events: DiskChangeEvent[]) => void
): () => void {
  const entry = { rootPath, onChanged };
  demoWatchers.add(entry);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    demoWatchers.delete(entry);
  };
}

export function captureTurnSnapshot(turnId: string, paths: string[]): void {
  const demoFiles = getDemoFiles();
  const snap = new Map<string, string>();
  for (const path of paths) {
    const absPath = resolveDemoPath(path);
    const content = demoFiles.get(absPath);
    if (content !== undefined) snap.set(absPath, content);
  }
  demoSnapshots.set(turnId, snap);
}

export function revertTurnSnapshot(turnId: string): RevertTurnResult {
  const snap = demoSnapshots.get(turnId);
  if (!snap) return { turnId, revertedPaths: [] };
  const revertedPaths: string[] = [];
  for (const [path, originalContent] of snap.entries()) {
    setDemoFile(path, originalContent);
    revertedPaths.push(path);
  }
  demoSnapshots.delete(turnId);
  demoTurnDiffs.delete(turnId);
  clearDemoAcceptedBlocks(turnId);
  notifyDemoWatchers(revertedPaths, 'modified');
  return { turnId, revertedPaths };
}

const CLI_STREAM_CAPS: AgentProviderCapabilities = {
  protocol: 'cli_stream_json',
  supportsResume: true,
  supportsPermissionGate: true,
  supportsModelSwitch: true,
  supportsThinkingStream: true,
};

const DEMO_BUILTIN_VENDOR_DEFAULTS: Record<
  BuiltinVendor,
  { baseUrl: string; defaultModel: string; models: AgentProviderModel[] }
> = {
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    models: [
      { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', providerName: 'OpenRouter', isDefault: true },
      { id: 'openai/gpt-4.1', label: 'GPT-4.1', providerName: 'OpenRouter', isDefault: false },
      { id: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro', providerName: 'OpenRouter', isDefault: false },
    ],
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    models: [
      { id: 'gpt-4.1', label: 'GPT-4.1', providerName: 'OpenAI', isDefault: true },
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini', providerName: 'OpenAI', isDefault: false },
    ],
  },
  anthropic: {
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-20250514',
    models: [
      { id: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4', providerName: 'Anthropic', isDefault: true },
      { id: 'claude-3-7-sonnet-latest', label: 'Claude 3.7 Sonnet', providerName: 'Anthropic', isDefault: false },
    ],
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-pro',
    models: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', providerName: 'Gemini', isDefault: true },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', providerName: 'Gemini', isDefault: false },
    ],
  },
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat', providerName: 'DeepSeek', isDefault: true },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', providerName: 'DeepSeek', isDefault: false },
    ],
  },
  ollama: {
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:14b',
    models: [
      { id: 'qwen2.5:14b', label: 'qwen2.5:14b', providerName: 'Ollama', isDefault: true },
      { id: 'llama3.2:latest', label: 'llama3.2:latest', providerName: 'Ollama', isDefault: false },
    ],
  },
  custom_openai: {
    baseUrl: '',
    defaultModel: '',
    models: [
      { id: 'custom-model', label: 'custom-model', providerName: 'Custom OpenAI', isDefault: true },
    ],
  },
};

function createInitialDemoVendors(): Record<BuiltinVendor, BuiltinVendorStatusView> {
  return {
    openrouter: {
      baseUrl: DEMO_BUILTIN_VENDOR_DEFAULTS.openrouter.baseUrl,
      defaultModel: DEMO_BUILTIN_VENDOR_DEFAULTS.openrouter.defaultModel,
      hasApiKey: false,
      maskedApiKey: null,
      authMethod: 'none',
    },
    openai: {
      baseUrl: DEMO_BUILTIN_VENDOR_DEFAULTS.openai.baseUrl,
      defaultModel: DEMO_BUILTIN_VENDOR_DEFAULTS.openai.defaultModel,
      hasApiKey: false,
      maskedApiKey: null,
      authMethod: 'none',
    },
    anthropic: {
      baseUrl: DEMO_BUILTIN_VENDOR_DEFAULTS.anthropic.baseUrl,
      defaultModel: DEMO_BUILTIN_VENDOR_DEFAULTS.anthropic.defaultModel,
      hasApiKey: false,
      maskedApiKey: null,
      authMethod: 'none',
    },
    gemini: {
      baseUrl: DEMO_BUILTIN_VENDOR_DEFAULTS.gemini.baseUrl,
      defaultModel: DEMO_BUILTIN_VENDOR_DEFAULTS.gemini.defaultModel,
      hasApiKey: false,
      maskedApiKey: null,
      authMethod: 'none',
    },
    deepseek: {
      baseUrl: DEMO_BUILTIN_VENDOR_DEFAULTS.deepseek.baseUrl,
      defaultModel: DEMO_BUILTIN_VENDOR_DEFAULTS.deepseek.defaultModel,
      hasApiKey: false,
      maskedApiKey: null,
      authMethod: 'none',
    },
    ollama: {
      baseUrl: DEMO_BUILTIN_VENDOR_DEFAULTS.ollama.baseUrl,
      defaultModel: DEMO_BUILTIN_VENDOR_DEFAULTS.ollama.defaultModel,
      hasApiKey: false,
      maskedApiKey: null,
      authMethod: 'none',
    },
    custom_openai: {
      baseUrl: DEMO_BUILTIN_VENDOR_DEFAULTS.custom_openai.baseUrl,
      defaultModel: DEMO_BUILTIN_VENDOR_DEFAULTS.custom_openai.defaultModel,
      hasApiKey: false,
      maskedApiKey: null,
      authMethod: 'none',
    },
  };
}

let demoActiveBuiltinVendor: BuiltinVendor = 'openrouter';
let demoBuiltinVendors: Record<BuiltinVendor, BuiltinVendorStatusView> = createInitialDemoVendors();
let demoBuiltinModelsByVendor: Partial<Record<BuiltinVendor, AgentProviderModel[]>> = {};
let demoCustomAcpConfig: CustomAcpConfigView = {
  command: '',
  args: [],
  displayLabel: '',
};
let pendingDemoPkce: {
  timer: ReturnType<typeof setTimeout>;
  cancel: () => void;
} | null = null;

function maskDemoApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}••••`;
  const prefix = trimmed.startsWith('sk-or-') ? 'sk-or-' : trimmed.slice(0, 6);
  const suffix = trimmed.slice(-4);
  return `${prefix}••••${suffix}`;
}

function buildDemoBuiltinConfigView(): BuiltinAiConfigView {
  const active = demoBuiltinVendors[demoActiveBuiltinVendor];
  const clonedVendors = {} as Record<BuiltinVendor, BuiltinVendorStatusView>;
  (Object.keys(demoBuiltinVendors) as BuiltinVendor[]).forEach((vendor) => {
    clonedVendors[vendor] = { ...demoBuiltinVendors[vendor] };
  });
  return {
    vendor: demoActiveBuiltinVendor,
    baseUrl: active.baseUrl,
    defaultModel: active.defaultModel,
    hasApiKey: active.hasApiKey,
    maskedApiKey: active.maskedApiKey,
    authMethod: active.authMethod,
    vendors: clonedVendors,
  };
}

function buildDemoAiProvidersConfigView(): AiProvidersConfigView {
  return {
    builtin: buildDemoBuiltinConfigView(),
    customAcp: {
      command: demoCustomAcpConfig.command,
      args: [...demoCustomAcpConfig.args],
      displayLabel: demoCustomAcpConfig.displayLabel,
    },
  };
}

function isDemoBuiltinConfigured(): boolean {
  const status = demoBuiltinVendors[demoActiveBuiltinVendor];
  if (demoActiveBuiltinVendor === 'ollama') {
    return Boolean(status.baseUrl.trim());
  }
  if (demoActiveBuiltinVendor === 'custom_openai') {
    return Boolean(status.baseUrl.trim() && status.hasApiKey);
  }
  return status.hasApiKey;
}

function resolveDemoBuiltinModels(): AgentProviderModel[] {
  const cached = demoBuiltinModelsByVendor[demoActiveBuiltinVendor];
  const base = cached ?? DEMO_BUILTIN_VENDOR_DEFAULTS[demoActiveBuiltinVendor].models;
  const preferred = demoBuiltinVendors[demoActiveBuiltinVendor].defaultModel.trim();
  if (!preferred) {
    return base.map((m) => ({ ...m }));
  }
  const hasPreferred = base.some((m) => m.id === preferred);
  const list = hasPreferred
    ? base.map((m) => ({ ...m, isDefault: m.id === preferred }))
    : [
        { id: preferred, label: preferred, providerName: demoActiveBuiltinVendor, isDefault: true },
        ...base.map((m) => ({ ...m, isDefault: false })),
      ];
  return list;
}

export function getAiProvidersConfig(): AiProvidersConfigView {
  return buildDemoAiProvidersConfigView();
}

export function saveBuiltinAiConfig(input: SaveBuiltinAiConfigInput): AiProvidersConfigView {
  const vendor = input.vendor;
  const defaults = DEMO_BUILTIN_VENDOR_DEFAULTS[vendor];
  const prev = demoBuiltinVendors[vendor];

  let nextBaseUrl = prev.baseUrl;
  if (input.baseUrl !== undefined) {
    const trimmed = (input.baseUrl ?? '').trim();
    nextBaseUrl = trimmed || defaults.baseUrl;
  }

  let nextDefaultModel = prev.defaultModel;
  if (input.defaultModel !== undefined) {
    nextDefaultModel = (input.defaultModel ?? '').trim();
  }

  let nextHasApiKey = prev.hasApiKey;
  let nextMaskedApiKey = prev.maskedApiKey;
  let nextAuthMethod: BuiltinAuthMethod = prev.authMethod;

  if (vendor === 'ollama') {
    nextHasApiKey = false;
    nextMaskedApiKey = null;
    nextAuthMethod = 'none';
  } else if (input.apiKey !== undefined && input.apiKey !== null) {
    const trimmedKey = input.apiKey.trim();
    if (!trimmedKey) {
      nextHasApiKey = false;
      nextMaskedApiKey = null;
      nextAuthMethod = 'none';
    } else {
      nextHasApiKey = true;
      nextMaskedApiKey = maskDemoApiKey(trimmedKey);
      nextAuthMethod = 'api_key';
    }
  }

  demoActiveBuiltinVendor = vendor;
  demoBuiltinVendors[vendor] = {
    baseUrl: nextBaseUrl,
    defaultModel: nextDefaultModel,
    hasApiKey: nextHasApiKey,
    maskedApiKey: nextMaskedApiKey,
    authMethod: nextAuthMethod,
  };
  return buildDemoAiProvidersConfigView();
}

export function testBuiltinAiConnection(): AgentProviderModel[] {
  const status = demoBuiltinVendors[demoActiveBuiltinVendor];
  if (demoActiveBuiltinVendor === 'custom_openai' && !status.baseUrl.trim()) {
    throw new Error('请先填写自定义 OpenAI 兼容接口地址');
  }
  if (demoActiveBuiltinVendor !== 'ollama' && !status.hasApiKey) {
    throw new Error('请先配置 API Key 或完成 OpenRouter 授权');
  }
  const models = resolveDemoBuiltinModels();
  demoBuiltinModelsByVendor[demoActiveBuiltinVendor] = models;
  return models.map((m) => ({ ...m }));
}

export function startOpenRouterPkceLogin(): Promise<AiProvidersConfigView> {
  if (pendingDemoPkce) {
    pendingDemoPkce.cancel();
    pendingDemoPkce = null;
  }
  return new Promise<AiProvidersConfigView>((resolve, reject) => {
    let settled = false;
    const cancel = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pendingDemoPkce?.cancel === cancel) pendingDemoPkce = null;
      reject(new Error('CANCELLED: 已取消 OpenRouter 授权'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (pendingDemoPkce?.cancel === cancel) pendingDemoPkce = null;
      demoActiveBuiltinVendor = 'openrouter';
      demoBuiltinVendors.openrouter = {
        ...demoBuiltinVendors.openrouter,
        baseUrl: demoBuiltinVendors.openrouter.baseUrl || DEMO_BUILTIN_VENDOR_DEFAULTS.openrouter.baseUrl,
        hasApiKey: true,
        maskedApiKey: 'sk-or-••••demo',
        authMethod: 'openrouter_pkce',
      };
      demoBuiltinModelsByVendor.openrouter = resolveDemoBuiltinModels();
      resolve(buildDemoAiProvidersConfigView());
    }, 200);
    pendingDemoPkce = { timer, cancel };
  });
}

export function cancelOpenRouterPkceLogin(): void {
  if (pendingDemoPkce) {
    pendingDemoPkce.cancel();
    pendingDemoPkce = null;
  }
}

export function saveCustomAcpConfig(input: CustomAcpConfigView): AiProvidersConfigView {
  demoCustomAcpConfig = {
    command: (input.command ?? '').trim(),
    args: Array.isArray(input.args)
      ? input.args.map((a) => String(a).trim()).filter(Boolean)
      : [],
    displayLabel: (input.displayLabel ?? '').trim(),
  };
  return buildDemoAiProvidersConfigView();
}

export function detectAgents(): AgentProviderInfo[] {
  const builtinReady = isDemoBuiltinConfigured();
  const customAcpCommand = demoCustomAcpConfig.command.trim();
  return [
    {
      id: 'builtin',
      label: 'BeRead 内置助手',
      available: builtinReady,
      version: demoActiveBuiltinVendor,
      capabilities: {
        protocol: 'builtin_http',
        supportsResume: true,
        supportsPermissionGate: false,
        supportsModelSwitch: true,
        supportsThinkingStream: true,
        supportsFullAccess: false,
        supportsSystemPrompt: true,
      },
      models: builtinReady ? resolveDemoBuiltinModels() : [],
    },
    {
      id: 'claude',
      label: 'Claude Code (CLI)',
      available: true,
      binaryPath: 'claude (Demo Simulator)',
      version: 'demo',
      capabilities: { ...CLI_STREAM_CAPS },
    },
    {
      id: 'codex',
      label: 'Codex (CLI)',
      available: true,
      binaryPath: 'codex (Demo Simulator)',
      version: 'demo',
      capabilities: { ...CLI_STREAM_CAPS },
    },
    {
      id: 'agy',
      label: 'Agy (CLI)',
      available: true,
      binaryPath: 'agy (Demo Simulator)',
      version: 'demo',
      capabilities: { ...CLI_STREAM_CAPS },
    },
    {
      id: 'pi',
      label: 'pi (CLI)',
      available: true,
      binaryPath: 'pi (Demo Simulator)',
      version: 'demo',
      capabilities: { ...CLI_STREAM_CAPS },
    },
    {
      id: 'dsh',
      label: 'DSH (CLI)',
      available: true,
      binaryPath: 'dsh (Demo Simulator)',
      version: 'demo',
      capabilities: {
        protocol: 'acp_stdio',
        supportsResume: true,
        supportsPermissionGate: true,
        supportsModelSwitch: true,
        supportsThinkingStream: true,
      },
    },
    {
      id: 'tivano',
      label: 'Tivano',
      available: false,
      capabilities: { ...CLI_STREAM_CAPS },
      models: [],
    },
    {
      id: 'custom_acp',
      label: demoCustomAcpConfig.displayLabel.trim() || '自定义 ACP 助手',
      available: Boolean(customAcpCommand),
      binaryPath: customAcpCommand || undefined,
      version: customAcpCommand ? 'demo-acp' : undefined,
      capabilities: {
        protocol: 'acp_stdio',
        supportsResume: true,
        supportsPermissionGate: true,
        supportsModelSwitch: true,
        supportsThinkingStream: true,
        supportsFullAccess: true,
      },
      models: [],
    },
  ];
}

function pickSimulatedEditForDemo(
  targetPath: string,
  currentContent: string,
  prompt: string
): { nextContent: string; summary: string } | null {
  if (!/(update|edit|change|patch|fix|add|improve|rewrite|modify|translate|改|修改|更新|优化|加|替换|调整)/i.test(prompt)) {
    return null;
  }
  const lower = prompt.toLowerCase();
  if (lower.includes('note') || lower.includes('总结') || lower.includes('卡片') || lower.includes('加')) {
    const callout = `\n<div class="beread-agent-note" style="background:var(--beread-accent-soft,rgba(37,99,235,0.08));border-left:3px solid var(--beread-accent-primary,#2563eb);border-radius:var(--beread-radius-sm,6px);padding:12px 16px;">\n  <!-- Agent appended note -->\n  <strong style="display:block;font-size:13px;color:var(--beread-accent-primary,#2563eb);margin-bottom:4px;">AI Collaborator Note</strong>\n  <p style="margin:0;font-size:13.5px;color:var(--beread-text-primary,#0f172a);">已根据指令审阅当前文档结构；点击本段任意文字可直接无标签微调，或点击侧边栏 Revert 一键回退。</p>\n</div>\n`;
    return { nextContent: currentContent + callout, summary: 'Appended a styled AI collaborator callout HTML block.' };
  }
  if (targetPath.endsWith('Welcome to BeRead.md') && currentContent.includes('14ms')) {
    const nextContent = currentContent
      .replace('>14ms<', '>11ms<')
      .replace('较上月优化 38%', '较上月优化 52% · Agent 已刷新指标');
    if (nextContent !== currentContent) {
      return {
        nextContent,
        summary: 'Updated P99 latency card from 14ms to 11ms while preserving HTML comments and layout styles.',
      };
    }
  }
  if (targetPath.endsWith('Q4 Product Review.md') && currentContent.includes('延后一阶')) {
    const nextContent = currentContent.replace('延后一阶', '优先排期');
    if (nextContent !== currentContent) {
      return {
        nextContent,
        summary: 'Updated "Rust 原生 Git 自动同步" status pill in the decision matrix to "优先排期".',
      };
    }
  }
  return {
    nextContent: `${currentContent}\n> **Agent Update**: Reviewed and refined document per prompt (*"${prompt.slice(0, 60)}"*).\n`,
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

const DEMO_HTML_OPEN_RE =
  /^<(?:div|section|article|table|figure|details|svg|style|aside|header|footer|nav)(?:[\s>]|$)/i;

function splitDemoLogicalBlocks(text: string): DemoLogicalBlock[] {
  const rawLines = text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  let byteOffset = 0;
  const lines = rawLines.map((raw) => {
    const startByte = byteOffset;
    byteOffset += utf8Len(raw);
    return { startByte, endByte: byteOffset, trimmed: raw.replace(/\r?\n$/, '').trim(), raw };
  });

  const blocks: DemoLogicalBlock[] = [];
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].trimmed) {
      i++;
      continue;
    }
    const startIdx = i;
    const startByte = lines[i].startByte;
    let endByte = lines[i].endByte;
    let raw = lines[i].raw;
    const isHtml = DEMO_HTML_OPEN_RE.test(lines[i].trimmed);
    for (i++; i < lines.length && lines[i].trimmed; i++) {
      endByte = lines[i].endByte;
      raw += lines[i].raw;
    }
    blocks.push({ blockType: isHtml ? 'html' : 'markdown', startByte, endByte, startLine: startIdx + 1, endLine: i, raw });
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

  let prefix = 0;
  while (prefix < oldBlocks.length && prefix < newBlocks.length && oldBlocks[prefix].raw === newBlocks[prefix].raw) {
    prefix++;
  }
  let oldTail = oldBlocks.length - 1;
  let newTail = newBlocks.length - 1;
  while (oldTail >= prefix && newTail >= prefix && oldBlocks[oldTail].raw === newBlocks[newTail].raw) {
    oldTail--;
    newTail--;
  }

  const oldMid = oldBlocks.slice(prefix, oldTail + 1);
  const newMid = newBlocks.slice(prefix, newTail + 1);
  const pairs = Math.min(oldMid.length, newMid.length);
  const diffs: FileBlockDiffs['diffs'] = [];
  let seq = 0;
  const push = (
    kind: 'modified' | 'removed' | 'added',
    blockType: 'markdown' | 'html',
    oldText: string,
    newText: string,
    oldStartByte: number,
    oldEndByte: number,
    newStartByte: number,
    newEndByte: number,
    newStartLine: number,
    newEndLine: number
  ) =>
    diffs.push({
      blockId: `diff-${++seq}`,
      blockIndex: diffs.length,
      kind,
      blockType,
      oldText,
      newText,
      oldStartByte,
      oldEndByte,
      newStartByte,
      newEndByte,
      newStartLine,
      newEndLine,
    });

  for (let k = 0; k < pairs; k++) {
    const o = oldMid[k];
    const nw = newMid[k];
    push('modified', nw.blockType, o.raw, nw.raw, o.startByte, o.endByte, nw.startByte, nw.endByte, nw.startLine, nw.endLine);
  }
  for (let k = pairs; k < oldMid.length; k++) {
    const o = oldMid[k];
    const insByte = newBlocks[prefix + pairs]?.startByte ?? utf8Len(newContent);
    const insLine = newBlocks[prefix + pairs]?.startLine ?? 1;
    push('removed', o.blockType, o.raw, '', o.startByte, o.endByte, insByte, insByte, insLine, insLine);
  }
  for (let k = pairs; k < newMid.length; k++) {
    const nw = newMid[k];
    const oldIns = oldBlocks[prefix + pairs]?.startByte ?? utf8Len(oldContent);
    push('added', nw.blockType, '', nw.raw, oldIns, oldIns, nw.startByte, nw.endByte, nw.startLine, nw.endLine);
  }
  return diffs.length > 0 ? [{ path: filePath, relPath: toDemoRelPath(filePath), diffs }] : [];
}

export function cancelDemoTurn(turnId: string): boolean {
  const simTurn = activeSimulatedTurns.get(turnId);
  if (!simTurn) return false;
  simTurn.cancelled = true;
  for (const timer of simTurn.timers) clearTimeout(timer);
  simTurn.timers.clear();
  const pendingResolvers = Array.from(simTurn.resolvers);
  simTurn.resolvers.clear();
  activeSimulatedTurns.delete(turnId);
  for (const resolveStep of pendingResolvers) resolveStep();
  return true;
}

export async function sendDemoAgentTurn(
  request: SendAgentTurnRequest,
  sessionId: string,
  strippedPrompt: string,
  onEvent: (ev: UnifiedAgentEvent) => void,
  activeVaultRoot: string,
  notifyTurnDiffs: (payload: TurnDiffsPayload) => void
): Promise<string> {
  const normalizedModel = request.model?.trim() || null;
  const vaultRoot = request.vaultPath || DEMO_VAULT_ROOT;
  const turnState: SimulatedTurnState = { cancelled: false, timers: new Set(), resolvers: new Set() };
  activeSimulatedTurns.set(request.turnId, turnState);

  const scheduleStep = (delayMs: number, fn: () => void) =>
    new Promise<void>((resolve, reject) => {
      if (turnState.cancelled) return resolve();
      const cancelResolve = () => {
        turnState.resolvers.delete(cancelResolve);
        resolve();
      };
      const timer = setTimeout(() => {
        turnState.timers.delete(timer);
        turnState.resolvers.delete(cancelResolve);
        if (turnState.cancelled) return resolve();
        try {
          fn();
          resolve();
        } catch (err) {
          reject(err);
        }
      }, delayMs);
      turnState.timers.add(timer);
      turnState.resolvers.add(cancelResolve);
    });

  const demoFiles = getDemoFiles();
  const targetPath =
    request.activePath && demoFiles.has(request.activePath)
      ? request.activePath
      : `${DEMO_VAULT_ROOT}/Welcome to BeRead.md`;
  const currentContent = demoFiles.get(targetPath) ?? '';
  const fileName = targetPath.split('/').pop() ?? targetPath;

  const emitStep = async (delayMs: number, ev: UnifiedAgentEvent): Promise<boolean> => {
    await scheduleStep(delayMs, () => onEvent(ev));
    return turnState.cancelled;
  };

  try {
    const builtinModel =
      normalizedModel ??
      (demoBuiltinVendors[demoActiveBuiltinVendor].defaultModel ||
        DEMO_BUILTIN_VENDOR_DEFAULTS[demoActiveBuiltinVendor].defaultModel ||
        'builtin-preview');
    onEvent({
      type: 'session_ready',
      sessionId,
      providerId: request.providerId,
      model: request.providerId === 'builtin' ? builtinModel : (normalizedModel ?? `${request.providerId}-preview`),
    });
    if (await emitStep(140, { type: 'thinking_delta', turnId: request.turnId, text: `Inspecting ${fileName} in ${vaultRoot} (${currentContent.length} chars)...\n` })) {
      return sessionId;
    }

    const readCallId = `call-read-${request.turnId}`;
    const readToolName = request.providerId === 'builtin' ? 'read_document' : 'Read';
    if (await emitStep(160, { type: 'tool_call_start', turnId: request.turnId, callId: readCallId, toolName: readToolName, inputPreview: targetPath })) {
      return sessionId;
    }
    if (await emitStep(180, { type: 'tool_call_end', turnId: request.turnId, callId: readCallId, ok: true, summary: `Read ${currentContent.split('\n').length} lines` })) {
      return sessionId;
    }

    const plannedEdit = pickSimulatedEditForDemo(targetPath, currentContent, strippedPrompt);
    let replyChunks: string[];
    if (plannedEdit) {
      const editCallId = `call-edit-${request.turnId}`;
      const editToolName = request.providerId === 'builtin' ? 'surgical_patch' : 'Edit';
      if (await emitStep(160, { type: 'tool_call_start', turnId: request.turnId, callId: editCallId, toolName: editToolName, inputPreview: `${targetPath} — ${plannedEdit.summary}` })) {
        return sessionId;
      }
      await scheduleStep(240, () => {
        setDemoFile(targetPath, plannedEdit.nextContent);
        const diffs = buildDemoFileBlockDiff(targetPath, currentContent, plannedEdit.nextContent);
        if (diffs.length > 0) demoTurnDiffs.set(request.turnId, diffs);
        onEvent({ type: 'file_touched', turnId: request.turnId, path: targetPath, kind: 'write' });
        notifyDemoWatchers([targetPath], 'modified');
        onEvent({ type: 'tool_call_end', turnId: request.turnId, callId: editCallId, ok: true, summary: plannedEdit.summary });
      });
      if (turnState.cancelled) return sessionId;
      replyChunks = [
        `已完成对 **${fileName}** 的更新：\n\n`,
        `- ${plannedEdit.summary}\n`,
        `- 其余 Markdown 段落、Frontmatter 与 HTML 注释均保持原样。\n\n`,
        `你可以直接在画布中点击卡片文字做进一步微调，或点击下方 **Revert** 一键回退本轮修改。`,
      ];
    } else {
      const headings = currentContent
        .split('\n')
        .filter((line) => /^#{1,3}\s+/.test(line))
        .slice(0, 4)
        .map((line) => line.replace(/^#+\s+/, '').trim());
      const adapterSummary =
        request.providerId === 'builtin'
          ? `BeRead 内置助手 · ${demoActiveBuiltinVendor} Demo 模拟`
          : `${request.providerId} Demo 适配器`;
      replyChunks = [
        `我已读取 **${fileName}**（共 ${currentContent.split('\n').length} 行）。`,
        headings.length > 0 ? `\n\n文档主要结构包括：${headings.map((h) => `「${h}」`).join('、')}。` : '',
        `\n\n当前为浏览器预览模式（${adapterSummary}）。如果你希望我直接改写文档中的卡片或段落，可以输入例如：「*更新 KPI 卡片延迟指标*」或「*在文末加一段 AI 总结卡片*」。`,
      ];
    }

    for (const chunk of replyChunks) {
      if (chunk && (await emitStep(110, { type: 'text_delta', turnId: request.turnId, text: chunk }))) {
        return sessionId;
      }
    }

    await scheduleStep(80, () => {
      const diffs = demoTurnDiffs.get(request.turnId);
      if (diffs && diffs.length > 0) {
        const diffRoot = activeVaultRoot || vaultRoot;
        onEvent({ type: 'turn_diffs', turnId: request.turnId, vaultRoot: diffRoot, diffs });
        notifyTurnDiffs({ turnId: request.turnId, vaultRoot: diffRoot, diffs });
      }
      onEvent({ type: 'turn_complete', turnId: request.turnId, usage: { inputTokens: 420, outputTokens: 168 } });
    });
    return sessionId;
  } finally {
    for (const timer of turnState.timers) clearTimeout(timer);
    turnState.timers.clear();
    turnState.resolvers.clear();
    if (activeSimulatedTurns.get(request.turnId) === turnState) {
      activeSimulatedTurns.delete(request.turnId);
    }
  }
}

export function loadVaultChatSessionsRaw(vaultPath: string): unknown {
  const storage = getStorage();
  if (!storage || !vaultPath) return null;
  try {
    const raw = storage.getItem(chatSessionStorageKey(vaultPath));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveVaultChatSession(
  vaultPath: string,
  persisted: PersistedChatSession,
  activeSessionId: string | null,
  normalize: (vaultPath: string, raw: unknown) => VaultChatStoreData
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const key = chatSessionStorageKey(vaultPath);
    const raw = storage.getItem(key);
    const existing = normalize(vaultPath, raw ? JSON.parse(raw) : null);
    const nextSessions = existing.sessions
      .filter((s) => s.id !== persisted.id)
      .concat(persisted)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    storage.setItem(
      key,
      JSON.stringify(
        normalize(vaultPath, {
          version: existing.version || 1,
          vaultPath,
          activeSessionId,
          sessions: nextSessions.slice(0, 50),
        })
      )
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function saveVaultChatSessions(vaultPath: string, normalized: VaultChatStoreData): void {
  const storage = getStorage();
  if (!storage || !vaultPath) return;
  try {
    storage.setItem(chatSessionStorageKey(vaultPath), JSON.stringify(normalized));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function getChatHistoryStorageUsage(vaultPath?: string | null): StorageUsageInfo {
  const storage = getStorage();
  if (!storage) return storageUsage('chat-sessions');
  try {
    const keys = listChatStorageKeys(vaultPath);
    let totalBytes = 0;
    for (const key of keys) totalBytes += utf8Len(storage.getItem(key) ?? '');
    return storageUsage('chat-sessions', totalBytes, keys.length);
  } catch {
    return storageUsage('chat-sessions');
  }
}

export function clearChatHistoryStorage(vaultPath?: string | null): StorageUsageInfo {
  const storage = getStorage();
  try {
    for (const key of listChatStorageKeys(vaultPath)) storage?.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
  return storageUsage('chat-sessions');
}

export function getSnapshotStorageUsage(): StorageUsageInfo {
  let totalBytes = 0;
  let fileCount = 0;
  for (const snap of demoSnapshots.values()) {
    for (const content of snap.values()) {
      totalBytes += utf8Len(content);
      fileCount += 1;
    }
  }
  for (const content of demoBackups.values()) {
    totalBytes += utf8Len(content);
    fileCount += 1;
  }
  return storageUsage('snapshots', totalBytes, fileCount);
}

export function clearSnapshotStorage(): StorageUsageInfo {
  demoSnapshots.clear();
  demoBackups.clear();
  demoTurnDiffs.clear();
  demoAcceptedBlocks.clear();
  return storageUsage('snapshots');
}

export function computeTurnDiffs(turnId: string): FileTurnDiff[] {
  const snap = demoSnapshots.get(turnId);
  if (!snap) return demoTurnDiffs.get(turnId) ?? [];

  const demoFiles = getDemoFiles();
  const refreshed: FileTurnDiff[] = [];
  for (const [filePath, oldContent] of snap.entries()) {
    const fileDiffs = buildDemoFileBlockDiff(filePath, oldContent, demoFiles.get(filePath) ?? '');
    const acceptedSet = demoAcceptedBlocks.get(`${turnId}::${filePath}`);
    for (const fd of fileDiffs) {
      const remaining = acceptedSet
        ? fd.diffs.filter((b) => !b.blockId || !acceptedSet.has(b.blockId))
        : fd.diffs;
      if (remaining.length > 0) refreshed.push({ ...fd, diffs: remaining });
    }
  }
  if (refreshed.length > 0) demoTurnDiffs.set(turnId, refreshed);
  else demoTurnDiffs.delete(turnId);
  return refreshed;
}

export function acceptBlockDiff(turnId: string, filePath: string, blockId: string): void {
  try {
    const key = `${turnId}::${resolveDemoPath(filePath)}`;
    let setForFile = demoAcceptedBlocks.get(key);
    if (!setForFile) {
      setForFile = new Set<string>();
      demoAcceptedBlocks.set(key, setForFile);
    }
    setForFile.add(blockId);
  } catch {
    // Ignore invalid demo path in non-Tauri preview.
  }
}

export function acceptAllBlockDiffs(turnId: string): void {
  demoTurnDiffs.delete(turnId);
  clearDemoAcceptedBlocks(turnId);
}

export async function rejectBlockDiff(
  turnId: string,
  path: string,
  blockIndex: number,
  blockId?: string,
  expectedSha256?: string
): Promise<void> {
  const absPath = resolveDemoPath(path);
  const targetDiff = demoTurnDiffs
    .get(turnId)
    ?.find((d) => d.path === absPath || d.relPath === path || d.path === path);
  const block =
    (blockId ? targetDiff?.diffs?.find((b) => b.blockId === blockId) : undefined) ??
    targetDiff?.diffs?.[blockIndex];

  const currentContent = getDemoFiles().get(absPath);
  if (expectedSha256 && currentContent !== undefined && (await computeSha256Hex(currentContent)) !== expectedSha256) {
    throw new Error('该文件在 AI 修改后又被改动过，已停止撤销以免覆盖新内容。');
  }
  if (block && currentContent !== undefined) {
    const fileBytes = textEncoder.encode(currentContent);
    const inRange =
      block.newStartByte >= 0 && block.newEndByte >= block.newStartByte && block.newEndByte <= fileBytes.length;
    const stillAiText =
      inRange &&
      textDecoder.decode(fileBytes.subarray(block.newStartByte, block.newEndByte)) === (block.newText ?? '');
    if (!stillAiText) {
      throw new Error('该段内容在 AI 修改后又被改动过，已停止撤销以免覆盖新内容。');
    }
    setDemoFile(absPath, spliceUtf8Bytes(fileBytes, block.newStartByte, block.newEndByte, block.oldText ?? ''));
    notifyDemoWatchers([absPath], 'modified');
    return;
  }

  const original = demoSnapshots.get(turnId)?.get(absPath);
  if (original !== undefined) {
    setDemoFile(absPath, original);
    notifyDemoWatchers([absPath], 'modified');
  }
}

function buildDemoLogInfo(): LogInfo {
  const totalBytes = demoLogEntries.reduce((sum, entry) => sum + utf8Len(entry.raw) + 1, 0);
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

export function logFrontendEvent(level: LogLevel, target: string, message: string): void {
  if (LOG_LEVEL_SEVERITY[level] < LOG_LEVEL_SEVERITY[demoLogLevel]) return;
  const timestamp = new Date().toISOString();
  demoLogEntries.push({ timestamp, level, target, message, raw: `${timestamp} [${level.toUpperCase()}] ${target}: ${message}` });
  if (demoLogEntries.length > MAX_DEMO_LOG_ENTRIES) {
    demoLogEntries.splice(0, demoLogEntries.length - MAX_DEMO_LOG_ENTRIES);
  }
}

export const getLogInfo = (): LogInfo => buildDemoLogInfo();

export function setLogLevel(level: LogLevel): LogInfo {
  demoLogLevel = level;
  return buildDemoLogInfo();
}

export function readRecentLogs(maxLines?: number, minLevel?: LogLevel): LogEntry[] {
  const threshold = minLevel ? LOG_LEVEL_SEVERITY[minLevel] : 0;
  const filtered = demoLogEntries.filter((entry) => LOG_LEVEL_SEVERITY[entry.level] >= threshold);
  return maxLines !== undefined ? (maxLines <= 0 ? [] : filtered.slice(-maxLines)) : [...filtered];
}

export function clearOldLogs(): LogInfo {
  demoLogEntries.length = 0;
  return buildDemoLogInfo();
}

export const getDiagnosticsSummary = (): string =>
  [
    'BeRead Diagnostics Summary (Browser Preview)',
    `Version: ${DEMO_UPDATE_SNAPSHOT.currentVersion} (${DEMO_UPDATE_SNAPSHOT.edition})`,
    `Log Level: ${demoLogLevel}`,
    `Log Entries: ${demoLogEntries.length}`,
    `Update Check Status: ${DEMO_UPDATE_SNAPSHOT.checkStatus}`,
  ].join('\n');

export function exportDiagnosticsLog(): string | null {
  const lines = demoLogEntries.map((entry) => entry.raw);
  const content = [
    getDiagnosticsSummary(),
    '',
    '--- In-Memory Ring Buffer ---',
    ...(lines.length > 0 ? lines : ['(no buffered entries)']),
    '',
  ].join('\n');
  return triggerBrowserDownload(
    `beread-diagnostics-${new Date().toISOString().slice(0, 10)}.log`,
    content,
    'text/plain;charset=utf-8'
  );
}

export const getAppUpdateState = (): AppUpdateSnapshot => ({
  ...DEMO_UPDATE_SNAPSHOT,
  installProgress: { ...DEMO_UPDATE_SNAPSHOT.installProgress },
  changelogEntries: [],
});

export const getUpdateCacheUsage = (): StorageUsageInfo => storageUsage('updates');

export function openReleasePage(url: string): void {
  if (typeof window !== 'undefined' && /^https?:\/\//i.test(url)) {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

// --- S3 Sync demo fallbacks ---

const demoS3Configs = new Map<string, S3VaultConfigView>();
const demoS3E2eeSecrets = new Map<string, { passphrase?: string; recoveryKey: string }>();

export function resetDemoS3State(): void {
  demoS3Configs.clear();
  demoS3E2eeSecrets.clear();
}

function normalizeDemoS3VaultKey(vaultPath: string): string {
  const trimmed = vaultPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return trimmed || vaultPath.trim();
}

function formatDemoAccessKeyPreview(accessKeyId: string): string {
  const trimmed = accessKeyId.trim();
  if (!trimmed) return '';
  return trimmed.length <= 8
    ? `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`
    : `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

function makeDemoCommandError(code: string, message: string): Error & { code: string } {
  const err = new Error(`[${code}] ${message}`) as Error & { code: string };
  err.code = code;
  return err;
}

function makeDemoRecoveryKey(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const randomBytes = new Uint8Array(28);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(randomBytes);
  } else {
    for (let i = 0; i < randomBytes.length; i += 1) randomBytes[i] = (i * 37 + 19) & 0xff;
  }
  const groups: string[] = [];
  for (let g = 0; g < 7; g += 1) {
    let chunk = '';
    for (let c = 0; c < 4; c += 1) chunk += alphabet[randomBytes[g * 4 + c] % alphabet.length];
    groups.push(chunk);
  }
  return `BRK2-${groups.join('-')}`;
}

function deriveDemoMigratedE2eePrefix(previousPrefix: string, explicitNewPrefix?: string): string {
  const explicitTrimmed = explicitNewPrefix?.trim().replace(/^\/+|\/+$/g, '');
  if (explicitTrimmed) return `${explicitTrimmed}/`;
  const prevTrimmed = previousPrefix.trim().replace(/^\/+|\/+$/g, '');
  if (!prevTrimmed) return 'beread/demo-e2ee/';
  return prevTrimmed.endsWith('-e2ee') ? `${prevTrimmed}/` : `${prevTrimmed}-e2ee/`;
}

function encodeBase64UrlUtf8(payload: string): string {
  const bytes = textEncoder.encode(payload);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return typeof btoa === 'function'
    ? btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    : Buffer.from(bytes).toString('base64url');
}

function makeEmptyDemoS3ConfigView(): S3VaultConfigView {
  return {
    configured: false,
    provider: 'cloudflare-r2',
    endpoint: '',
    region: 'auto',
    bucket: '',
    prefix: '',
    addressingStyle: 'auto',
    accessKeyId: '',
    accessKeyIdPreview: '',
    hasSecretKey: false,
    autoSyncEnabled: true,
    deviceId: 'demo-device',
    deviceName: 'Browser Preview',
    lastSyncedAtMs: null,
    trackedFileCount: 0,
    encryptionMode: 'standard',
    e2eeUnlocked: true,
    rememberDeviceKey: false,
    vaultId: '',
    generatedRecoveryKey: null,
    legacyPlaintextPrefix: null,
  };
}

function verifyDemoE2eeCredentials(
  secret: { passphrase?: string; recoveryKey: string } | undefined,
  passphrase: string | undefined,
  recoveryKey: string | undefined,
  passphraseErrMsg: string
): void {
  if (!secret) return;
  if (passphrase && secret.passphrase && passphrase !== secret.passphrase) {
    throw makeDemoCommandError('E2EE_AUTH_FAILED', passphraseErrMsg);
  }
  if (recoveryKey?.trim() && secret.recoveryKey && recoveryKey.trim() !== secret.recoveryKey) {
    throw makeDemoCommandError('E2EE_AUTH_FAILED', '恢复密钥不正确');
  }
}

function requireConfiguredDemoS3(key: string): S3VaultConfigView {
  const existing = demoS3Configs.get(key);
  if (!existing || !existing.configured) {
    throw new Error('S3 sync is not configured for this vault');
  }
  return existing;
}

export function s3GetVaultConfig(vaultPath: string): S3VaultConfigView {
  const existing = demoS3Configs.get(normalizeDemoS3VaultKey(vaultPath));
  return existing ? { ...existing } : makeEmptyDemoS3ConfigView();
}

export function s3SaveVaultConfig(vaultPath: string, input: S3VaultConfigInput): S3VaultConfigView {
  const key = normalizeDemoS3VaultKey(vaultPath);
  const prev = demoS3Configs.get(key);
  const accessKeyId = input.accessKeyId.trim();
  const hasSecretKey = Boolean(
    input.secretAccessKey?.trim() || (input.useExistingSecret && prev?.hasSecretKey)
  );
  const encryptionMode: S3EncryptionMode = input.encryptionMode ?? prev?.encryptionMode ?? 'standard';
  let e2eeUnlocked = true;
  let rememberDeviceKey = false;
  let generatedRecoveryKey: string | null = null;

  if (encryptionMode === 'e2ee') {
    rememberDeviceKey = input.rememberDeviceKey ?? prev?.rememberDeviceKey ?? true;
    const prevSecret = demoS3E2eeSecrets.get(key);
    const hasPassphrase = Boolean(input.e2eePassphrase);
    const hasRecoveryKey = Boolean(input.e2eeRecoveryKey?.trim());

    if (hasPassphrase && !hasRecoveryKey && (!prevSecret || prev?.encryptionMode !== 'e2ee')) {
      const recoveryKey = makeDemoRecoveryKey();
      demoS3E2eeSecrets.set(key, { passphrase: input.e2eePassphrase, recoveryKey });
      generatedRecoveryKey = recoveryKey;
    } else if (hasPassphrase || hasRecoveryKey) {
      if (prevSecret) {
        verifyDemoE2eeCredentials(prevSecret, input.e2eePassphrase, input.e2eeRecoveryKey, '同步加密密码不正确');
      } else {
        demoS3E2eeSecrets.set(key, {
          passphrase: input.e2eePassphrase,
          recoveryKey: input.e2eeRecoveryKey?.trim() || makeDemoRecoveryKey(),
        });
      }
    } else {
      e2eeUnlocked = prev?.e2eeUnlocked ?? false;
    }
  } else {
    demoS3E2eeSecrets.delete(key);
  }

  const stored: S3VaultConfigView = {
    configured: true,
    provider: input.provider,
    endpoint: input.endpoint.trim(),
    region: input.region?.trim() || 'auto',
    bucket: input.bucket.trim(),
    prefix: input.prefix?.trim() ?? '',
    addressingStyle: input.addressingStyle ?? 'auto',
    accessKeyId,
    accessKeyIdPreview: formatDemoAccessKeyPreview(accessKeyId),
    hasSecretKey,
    autoSyncEnabled: input.autoSyncEnabled ?? true,
    deviceId: prev?.deviceId ?? 'demo-device',
    deviceName: prev?.deviceName ?? 'Browser Preview',
    lastSyncedAtMs: prev?.lastSyncedAtMs ?? null,
    trackedFileCount: prev?.trackedFileCount ?? 0,
    encryptionMode,
    e2eeUnlocked,
    rememberDeviceKey,
    vaultId: prev?.vaultId || 'demo-vault',
    generatedRecoveryKey: null,
    legacyPlaintextPrefix:
      encryptionMode === 'e2ee' ? (prev?.legacyPlaintextPrefix ?? null) : null,
  };
  demoS3Configs.set(key, stored);
  return { ...stored, generatedRecoveryKey };
}

export function s3DeleteVaultConfig(vaultPath: string): void {
  const key = normalizeDemoS3VaultKey(vaultPath);
  demoS3Configs.delete(key);
  demoS3E2eeSecrets.delete(key);
}

export function s3TestConnection(input: S3VaultConfigInput): S3ConnectionProbeResult {
  const endpoint = input.endpoint.trim();
  const bucket = input.bucket.trim();
  const ok = Boolean(endpoint && bucket && input.accessKeyId.trim());
  return {
    ok,
    resolvedEndpoint: endpoint,
    resolvedRegion: input.region?.trim() || 'auto',
    resolvedAddressingStyle: input.addressingStyle ?? 'auto',
    bucket,
    prefix: input.prefix?.trim() ?? '',
    latencyMs: 1,
    existingVaultName: null,
    remoteFileCount: 0,
    remoteEncryption: 'none',
    passphraseVerified: null,
    message: ok
      ? 'Demo preview: S3 connection test requires desktop runtime'
      : 'Missing required S3 endpoint, bucket, or access key ID',
  };
}

export const s3ListBuckets = (): string[] => [];

export function s3SyncVault(vaultPath: string): S3SyncResult {
  const key = normalizeDemoS3VaultKey(vaultPath);
  const existing = demoS3Configs.get(key);
  if (existing?.encryptionMode === 'e2ee' && existing.e2eeUnlocked === false) {
    throw makeDemoCommandError('E2EE_KEY_LOCKED', '端到端加密密钥已锁定，请在同步设置中输入密码解锁');
  }
  const now = Date.now();
  if (existing) demoS3Configs.set(key, { ...existing, lastSyncedAtMs: now });
  return {
    uploadedCount: 0,
    downloadedCount: 0,
    deletedLocalCount: 0,
    deletedRemoteCount: 0,
    conflictCount: 0,
    conflictPaths: [],
    modifiedLocalPaths: [],
    deletedLocalPaths: [],
    lastSyncedAtMs: now,
    summary: 'DemoVault (S3 sync unavailable in browser preview)',
  };
}

export function s3GetVaultStatus(vaultPath: string): S3VaultStatusInfo {
  const existing = demoS3Configs.get(normalizeDemoS3VaultKey(vaultPath));
  if (existing) {
    const mode: S3EncryptionMode = existing.encryptionMode ?? 'standard';
    return {
      configured: existing.configured,
      provider: existing.provider,
      bucket: existing.bucket,
      prefix: existing.prefix,
      autoSyncEnabled: existing.autoSyncEnabled,
      lastSyncedAtMs: existing.lastSyncedAtMs,
      trackedFileCount: existing.trackedFileCount,
      encryptionMode: mode,
      e2eeUnlocked: mode === 'e2ee' ? (existing.e2eeUnlocked ?? false) : true,
    };
  }
  return {
    configured: false,
    provider: null,
    bucket: '',
    prefix: '',
    autoSyncEnabled: false,
    lastSyncedAtMs: null,
    trackedFileCount: 0,
    encryptionMode: 'standard',
    e2eeUnlocked: true,
  };
}

export function s3ExportSyncKey(vaultPath: string): string {
  const existing = requireConfiguredDemoS3(normalizeDemoS3VaultKey(vaultPath));
  if (existing.encryptionMode === 'e2ee') {
    return `bereadsync2:${encodeBase64UrlUtf8(
      JSON.stringify({
        v: 2,
        provider: existing.provider,
        endpoint: existing.endpoint,
        region: existing.region,
        bucket: existing.bucket,
        prefix: existing.prefix,
        addressingStyle: existing.addressingStyle,
        accessKeyId: existing.accessKeyId,
        encryptionMode: 'e2ee',
        ...(existing.vaultId ? { vaultId: existing.vaultId } : {}),
      })
    )}`;
  }
  return `bereadsync1:${encodeBase64UrlUtf8(
    JSON.stringify({
      v: 1,
      provider: existing.provider,
      endpoint: existing.endpoint,
      region: existing.region,
      bucket: existing.bucket,
      prefix: existing.prefix,
    })
  )}`;
}

export const s3ParseSmartPaste = (): S3ParsedPasteResult => ({
  matched: false,
  sourceKind: 'none',
  summary: 'Smart paste parsing requires desktop runtime',
});

export function s3UnlockE2eeVault(
  vaultPath: string,
  options: { passphrase?: string; recoveryKey?: string; rememberDeviceKey?: boolean }
): S3VaultConfigView {
  const key = normalizeDemoS3VaultKey(vaultPath);
  const existing = requireConfiguredDemoS3(key);
  if (!options.passphrase && !options.recoveryKey?.trim()) {
    throw makeDemoCommandError('E2EE_PASSPHRASE_REQUIRED', '请输入加密密码或恢复密钥');
  }
  verifyDemoE2eeCredentials(
    demoS3E2eeSecrets.get(key),
    options.passphrase,
    options.recoveryKey,
    '同步加密密码不正确'
  );
  const next: S3VaultConfigView = {
    ...existing,
    encryptionMode: 'e2ee',
    e2eeUnlocked: true,
    rememberDeviceKey: options.rememberDeviceKey ?? true,
    generatedRecoveryKey: null,
  };
  demoS3Configs.set(key, next);
  return { ...next };
}

export function s3LockE2eeVault(vaultPath: string): S3VaultConfigView {
  const key = normalizeDemoS3VaultKey(vaultPath);
  const existing = requireConfiguredDemoS3(key);
  const next: S3VaultConfigView = {
    ...existing,
    encryptionMode: existing.encryptionMode ?? 'e2ee',
    e2eeUnlocked: false,
    rememberDeviceKey: false,
    generatedRecoveryKey: null,
  };
  demoS3Configs.set(key, next);
  return { ...next };
}

export function s3ChangeE2eePassphrase(
  vaultPath: string,
  options: { currentPassphrase?: string; recoveryKey?: string; newPassphrase: string }
): S3VaultConfigView {
  const key = normalizeDemoS3VaultKey(vaultPath);
  const existing = requireConfiguredDemoS3(key);
  if (!options.newPassphrase || options.newPassphrase.length < 8) {
    throw makeDemoCommandError('E2EE_PASSPHRASE_TOO_SHORT', '新加密密码至少需要 8 位字符');
  }
  if (!options.currentPassphrase && !options.recoveryKey?.trim()) {
    throw makeDemoCommandError('E2EE_PASSPHRASE_REQUIRED', '请输入当前加密密码或恢复密钥');
  }
  const secret = demoS3E2eeSecrets.get(key);
  if (secret) {
    verifyDemoE2eeCredentials(secret, options.currentPassphrase, options.recoveryKey, '当前加密密码不正确');
    demoS3E2eeSecrets.set(key, { ...secret, passphrase: options.newPassphrase });
  } else {
    demoS3E2eeSecrets.set(key, {
      passphrase: options.newPassphrase,
      recoveryKey: options.recoveryKey?.trim() || makeDemoRecoveryKey(),
    });
  }
  const next: S3VaultConfigView = {
    ...existing,
    encryptionMode: 'e2ee',
    e2eeUnlocked: true,
    generatedRecoveryKey: null,
  };
  demoS3Configs.set(key, next);
  return { ...next };
}

export function s3MigrateVaultToE2ee(
  vaultPath: string,
  options: { passphrase: string; rememberDeviceKey?: boolean; newPrefix?: string }
): S3E2eeMigrationResult {
  const key = normalizeDemoS3VaultKey(vaultPath);
  const existing = requireConfiguredDemoS3(key);
  if (!options.passphrase || options.passphrase.length < 8) {
    throw makeDemoCommandError('E2EE_PASSPHRASE_TOO_SHORT', '加密密码至少需要 8 位字符');
  }
  const previousPrefix = existing.prefix;
  const newPrefix = deriveDemoMigratedE2eePrefix(previousPrefix, options.newPrefix);
  const recoveryKey = makeDemoRecoveryKey();
  const now = Date.now();
  demoS3E2eeSecrets.set(key, { passphrase: options.passphrase, recoveryKey });
  const stored: S3VaultConfigView = {
    ...existing,
    prefix: newPrefix,
    encryptionMode: 'e2ee',
    e2eeUnlocked: true,
    rememberDeviceKey: options.rememberDeviceKey ?? true,
    vaultId: existing.vaultId || 'demo-vault-e2ee',
    lastSyncedAtMs: now,
    generatedRecoveryKey: null,
    legacyPlaintextPrefix: previousPrefix || null,
  };
  demoS3Configs.set(key, stored);
  return {
    config: { ...stored, generatedRecoveryKey: recoveryKey },
    previousPrefix,
    newPrefix,
    recoveryKey,
    syncResult: {
      uploadedCount: existing.trackedFileCount,
      downloadedCount: 0,
      deletedLocalCount: 0,
      deletedRemoteCount: 0,
      conflictCount: 0,
      conflictPaths: [],
      modifiedLocalPaths: [],
      deletedLocalPaths: [],
      lastSyncedAtMs: now,
      summary: 'DemoVault migrated to E2EE (browser preview)',
    },
  };
}

export function s3CleanupLegacyPlaintext(vaultPath: string): S3VaultConfigView {
  const key = normalizeDemoS3VaultKey(vaultPath);
  const existing = requireConfiguredDemoS3(key);
  const next: S3VaultConfigView = {
    ...existing,
    legacyPlaintextPrefix: null,
    generatedRecoveryKey: null,
  };
  demoS3Configs.set(key, next);
  return { ...next };
}
