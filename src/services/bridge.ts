import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core';
import { getResolvedLocale } from '../i18n';
import type {
  AgentPermissionMode,
  AgentProviderCapabilities,
  AgentProviderId,
  AgentProviderInfo,
  AgentProviderModel,
  AgentTurnRequest,
  AiProvidersConfigView,
  AppUpdateSnapshot,
  ColorMode,
  CustomAcpConfigView,
  DiskChangeEvent,
  ExternalFileEntry,
  FileTurnDiff,
  GitStatusInfo,
  GitSyncResult,
  LocalPickerSelection,
  LogEntry,
  LogInfo,
  LogLevel,
  PersistedChatSession,
  S3BucketDiscoveryInput,
  S3ConnectionProbeResult,
  S3E2eeMigrationResult,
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
  UpdateChannel,
  VaultAssetEntry,
  VaultChatStoreData,
  VaultInfo,
  VaultSummary,
} from '../types';
import type { ChatConversation } from '../stores/agentStore';
import { decodeFileUrlToPosixPath, isFilesystemRootPath } from '../utils/markdownLink';
import { isPathWithinVault, normalizePosixPath, toVaultRelativePath } from '../utils/vaultPath';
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

export type PatchDocumentResult = DocumentWriteResult;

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
export type PastedMediaKind = 'image' | 'video' | 'audio' | 'pdf';

export const MAX_PASTED_MEDIA_BYTES = 256 * 1024 * 1024;

const DEMO_VAULT_ROOT = '/DemoVault';
const SCRATCH_VAULT_ROOT = '__scratch__';
const MAC_PRIVATE_PREFIX_RE = /^\/private(?=\/(?:tmp|var)(?:\/|$))/;
const textEncoder = new TextEncoder();

type DemoBridgeModule = typeof import('./demoBridge');

let demoBridgePromise: Promise<DemoBridgeModule> | null = null;
let loadedDemoBridge: DemoBridgeModule | null = null;
let activeVaultRoot = '';

function loadDemoBridge(): Promise<DemoBridgeModule> {
  if (!demoBridgePromise) {
    demoBridgePromise = import('./demoBridge')
      .then((mod) => ((loadedDemoBridge = mod), mod))
      .catch((err) => {
        demoBridgePromise = null;
        throw err;
      });
  }
  return demoBridgePromise;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const isDemoPath = (path: string): boolean =>
  path === DEMO_VAULT_ROOT || path.startsWith(`${DEMO_VAULT_ROOT}/`);

const stripMacPrivate = (p: string): string => p.replace(MAC_PRIVATE_PREFIX_RE, '');

function normalizeInputPath(p: string): string {
  const unix = (p || '').replace(/\\/g, '/').trim();
  return unix ? normalizePosixPath(unix) : '';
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

const isTauriForOptionalVault = (vaultPath?: string | null): boolean =>
  isTauriRuntime() && (!vaultPath || !isDemoPath(vaultPath));

const invokeTauri = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
  args === undefined ? invoke<T>(cmd) : invoke<T>(cmd, args);

async function callBridge<T>(
  useTauri: boolean,
  cmd: string,
  args: Record<string, unknown> | undefined,
  demoFallback: (demo: DemoBridgeModule) => T | Promise<T>
): Promise<T> {
  return useTauri ? invokeTauri<T>(cmd, args) : demoFallback(await loadDemoBridge());
}

async function invokeTauriVoid(
  useTauri: boolean,
  cmd: string,
  args?: Record<string, unknown>
): Promise<void> {
  if (useTauri) await invokeTauri(cmd, args);
}

const tauriOrDemo = <T>(
  cmd: string,
  demoFn: (d: DemoBridgeModule) => T | Promise<T>,
  args?: Record<string, unknown>
): Promise<T> => callBridge(isTauriRuntime(), cmd, args, demoFn);

const pathBridge = <T>(
  path: string | undefined,
  cmd: string,
  demoFn: (d: DemoBridgeModule) => T | Promise<T>,
  args?: Record<string, unknown>
): Promise<T> => callBridge(shouldUseTauriForPath(path), cmd, args, demoFn);

const storageBridge = (
  vaultPath: string | null | undefined,
  cmd: string,
  demoFn: (d: DemoBridgeModule) => StorageUsageInfo
): Promise<StorageUsageInfo> =>
  callBridge(isTauriForOptionalVault(vaultPath), cmd, { vaultPath: vaultPath ?? null }, demoFn);

const updaterBridge = (cmd: string, args?: Record<string, unknown>): Promise<AppUpdateSnapshot> =>
  tauriOrDemo(cmd, (d) => d.getAppUpdateState(), args);

const isMarkdownFilename = (name: string): boolean => /\.(md|markdown|mdx)$/i.test(name);

interface TauriEventSubscription {
  ready: Promise<void>;
  dispose: () => void;
}

/**
 * Race-safe wrapper around Tauri's async `listen(...)`: invoking `dispose()` before
 * `listen` resolves suppresses event delivery immediately and unregisters as soon as
 * the Promise settles.
 */
function createTauriEventSubscription<T>(
  eventName: string,
  onPayload: (payload: T) => void
): TauriEventSubscription {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const fn = unlisten;
    unlisten = null;
    fn?.();
  };
  const ready = import('@tauri-apps/api/event').then(async ({ listen }) => {
    if (disposed) return;
    const fn = await listen<T>(eventName, (event) => {
      if (!disposed) onPayload(event.payload);
    });
    if (disposed) fn();
    else unlisten = fn;
  });
  return { ready, dispose };
}

export async function pickVaultFolder(): Promise<string | null> {
  if (!isTauriRuntime()) return DEMO_VAULT_ROOT;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({ directory: true, multiple: false, title: 'Open Markdown Vault' });
  return typeof selected === 'string' ? selected : null;
}

export async function pickLocalVaultOrFiles(): Promise<LocalPickerSelection | null> {
  if (!isTauriRuntime()) return { directories: [DEMO_VAULT_ROOT], files: [] };
  const picked = await invoke<LocalPickerSelection | null>('pick_local_vault_or_files');
  if (!picked) return null;
  const filterNonEmpty = (items: unknown): string[] =>
    Array.isArray(items)
      ? items.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
  const directories = filterNonEmpty(picked.directories);
  const files = filterNonEmpty(picked.files);
  return directories.length === 0 && files.length === 0 ? null : { directories, files };
}

export async function openVault(path: string): Promise<VaultInfo> {
  if (isTauriRuntime() && !isDemoPath(path)) {
    const info = await invoke<VaultInfo>('open_vault', { path });
    activeVaultRoot = info.rootPath || path;
    return info;
  }
  activeVaultRoot = DEMO_VAULT_ROOT;
  return { rootPath: DEMO_VAULT_ROOT, name: 'DemoVault', isIcloudDrive: false };
}

function synthesizeVaultSummary(path: string): VaultSummary {
  const trimmed = path.replace(/\/+$/, '') || path;
  const name = trimmed.split('/').filter(Boolean).pop() || trimmed;
  return {
    path,
    rootPath: path,
    name,
    exists: true,
    isIcloudDrive: path.includes('com~apple~CloudDocs'),
    gitStatus: null,
  };
}

export async function inspectVaults(paths: string[]): Promise<VaultSummary[]> {
  if (paths.length === 0) return [];
  const nonDemoPaths = isTauriRuntime() ? paths.filter((p) => !isDemoPath(p)) : [];
  if (nonDemoPaths.length === 0) return paths.map(synthesizeVaultSummary);

  const inspected = await invoke<VaultSummary[]>('inspect_vaults', { paths: nonDemoPaths });
  const byPath = new Map(inspected.map((item) => [item.path, item]));
  let cursor = 0;
  return paths.map((p) => {
    if (isDemoPath(p)) return synthesizeVaultSummary(p);
    const positional = inspected[cursor++];
    if (positional && (positional.path === p || inspected.length === nonDemoPaths.length)) {
      return positional;
    }
    return byPath.get(p) ?? { ...synthesizeVaultSummary(p), exists: false };
  });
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
    return mapEntries(await invoke<RustVaultEntry[]>('list_vault_tree'));
  }
  return (await loadDemoBridge()).listVaultTree(rootPath);
}

export const readDocument = (path: string): Promise<DocumentReadResult> =>
  pathBridge(path, 'read_vault_file', (d) => d.readDocument(path), { path });

export const statVaultFile = (path: string): Promise<FileStatResult | null> =>
  pathBridge(path, 'stat_vault_file', (d) => d.statVaultFile(path), { path });

export const writeDocumentAtomic = (
  path: string,
  content: string,
  expectedSha256?: string
): Promise<DocumentWriteResult> =>
  pathBridge(path, 'write_vault_file', (d) => d.writeDocumentAtomic(path, content, expectedSha256), {
    path,
    content,
    expectedSha256: expectedSha256 ?? null,
  });

export async function patchDocumentBytes(
  patch: SurgicalPatchRequest,
  expectedBaseSha256?: string
): Promise<PatchDocumentResult> {
  if (shouldUseTauriForPath(patch.filePath)) {
    const res = await invoke<{ path: string; newSha256: string }>('surgical_patch_file', {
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
    });
    return { path: res.path, sha256: res.newSha256 };
  }
  return (await loadDemoBridge()).patchDocumentBytes(patch, expectedBaseSha256);
}

export const createVaultFile = (relPath: string, content = ''): Promise<DocumentWriteResult> =>
  pathBridge(relPath, 'create_vault_file', (d) => d.createVaultFile(relPath, content), {
    path: relPath,
    content,
  });

export const createVaultFolder = (relPath: string): Promise<void> =>
  pathBridge<void>(relPath, 'create_vault_folder', (d) => d.createVaultFolder(relPath), { relPath });

export const renameVaultEntry = (fromPath: string, toPath: string): Promise<string> =>
  callBridge(
    shouldUseTauriForPath(fromPath) && shouldUseTauriForPath(toPath),
    'rename_vault_entry',
    { fromPath, toPath },
    (d) => d.renameVaultEntry(fromPath, toPath)
  );

export const deleteVaultEntry = (path: string): Promise<void> =>
  pathBridge<void>(path, 'delete_vault_entry', (d) => d.deleteVaultEntry(path), { path });

export const deleteEmptyVaultDir = (path: string): Promise<boolean> =>
  pathBridge(path, 'delete_empty_vault_dir', (d) => d.deleteEmptyVaultDir(path), { path });

export const duplicateVaultFile = (path: string): Promise<DocumentWriteResult> =>
  pathBridge(path, 'duplicate_vault_file', (d) => d.duplicateVaultFile(path), { path });

export async function readVaultBinaryBase64(path: string): Promise<string | null> {
  if (shouldUseTauriForPath(path)) {
    try {
      return await invoke<string>('read_vault_binary_base64', { path });
    } catch {
      return null;
    }
  }
  return (await loadDemoBridge()).readVaultBinaryBase64(path);
}

export const exportHtmlDocument = (defaultName: string, htmlContent: string): Promise<string | null> =>
  tauriOrDemo('export_html_document', (d) => d.exportHtmlDocument(defaultName, htmlContent), {
    defaultName,
    htmlContent,
  });

export const revealInFinder = (path: string): Promise<void> =>
  invokeTauriVoid(shouldUseTauriForPath(path), 'reveal_in_finder', { path });

export const downloadIcloudFile = (path: string): Promise<void> =>
  invokeTauriVoid(shouldUseTauriForPath(path), 'download_icloud_file', { path });

export const searchVault = (query: string): Promise<SearchMatch[]> =>
  pathBridge(undefined, 'search_vault', (d) => d.searchVault(query), { query });

export const saveUnsavedBackup = (path: string, content: string): Promise<string> =>
  pathBridge(path, 'save_unsaved_backup', (d) => d.saveUnsavedBackup(path, content), {
    path,
    content,
  });

export const gitStatus = (vaultPath?: string): Promise<GitStatusInfo> =>
  pathBridge(vaultPath, 'git_status', (d) => d.gitStatus(), { vaultPath: vaultPath ?? null });

export const gitSync = (message?: string, vaultPath?: string): Promise<GitSyncResult> =>
  pathBridge(vaultPath, 'git_sync', (d) => d.gitSync(), {
    message: message ?? null,
    vaultPath: vaultPath ?? null,
  });

export const registerExternalFiles = (paths: string[]): Promise<ExternalFileEntry[]> =>
  tauriOrDemo('register_external_files', (d) => d.registerExternalFiles(paths), { paths });

export const unregisterExternalFile = (path: string): Promise<void> =>
  invokeTauriVoid(isTauriRuntime(), 'unregister_external_file', { path });

let externalFilesHandler: ((events: DiskChangeEvent[]) => void) | null = null;
let externalFilesSubscription: TauriEventSubscription | null = null;

/** Watches files outside the vault. Works on its own, so it also covers having no vault open. */
export async function watchExternalFiles(
  paths: string[],
  onChanged: (events: DiskChangeEvent[]) => void
): Promise<void> {
  if (!isTauriRuntime()) return;
  externalFilesHandler = onChanged;
  externalFilesSubscription ??= subscribeVaultFileChanged((events) => {
    const external = events.filter((item) => item.vaultRoot === SCRATCH_VAULT_ROOT);
    if (external.length > 0) externalFilesHandler?.(external);
  });
  const sub = externalFilesSubscription;
  try {
    await sub.ready;
  } catch (err) {
    sub.dispose();
    if (externalFilesSubscription === sub) externalFilesSubscription = null;
    throw err;
  }
  await invokeTauriVoid(true, 'watch_external_files', { paths });
}

export const takePendingOpenedFiles = async (): Promise<string[]> =>
  isTauriRuntime() ? invoke<string[]>('take_pending_opened_files') : [];

export async function setWindowAppearance(mode: ColorMode): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('set_window_appearance', { mode });
  } catch {
    // Non-fatal if unavailable in web preview or test environments.
  }
}

export const writeLooseAsset = (
  fileName: string,
  base64Data: string,
  notePath?: string
): Promise<string> =>
  tauriOrDemo(
    'write_loose_asset',
    (d) => {
      const safeName = fileName.split(/[\\/]/).pop() || `asset-${nextUniqueAssetSuffix()}`;
      return d.writeLooseAsset(safeName, base64Data, inferMimeFromExtension(safeName));
    },
    { fileName, base64Data, notePath: notePath ?? null }
  );

export const listVaultAssets = (): Promise<VaultAssetEntry[]> =>
  pathBridge(undefined, 'list_vault_assets', (d) => d.listVaultAssets());

function resolveRootAssetPath(
  decodedPath: string,
  vaultPath: string,
  activeOutsideVault: boolean
): string {
  const normalizedAbs = normalizePosixPath(decodedPath);
  const normalizedVault = normalizeInputPath(vaultPath);
  if (
    activeOutsideVault ||
    !normalizedVault ||
    isPathWithinVault(stripMacPrivate(normalizedAbs), stripMacPrivate(normalizedVault)) ||
    isFilesystemRootPath(normalizedAbs, normalizedVault)
  ) {
    return normalizedAbs;
  }
  const rel = normalizedAbs.replace(/^\/+/, '');
  return rel ? `${normalizedVault}/${rel}` : normalizedVault;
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
    trimmed.startsWith('//') ||
    /^(https?:\/\/|data:|blob:|asset:|tauri:)/i.test(trimmed)
  ) {
    return rawSrc;
  }

  const normalizedActive = normalizeInputPath(activeFilePath);
  const normalizedVault = normalizeInputPath(vaultPath);
  const hasRealExternalActive =
    isTauriRuntime() && normalizedActive.startsWith('/') && !isDemoPath(normalizedActive);
  const isDemo =
    !isTauriRuntime() ||
    (!hasRealExternalActive && (isDemoPath(normalizedVault) || isDemoPath(normalizedActive)));
  if (isDemo && !loadedDemoBridge) return rawSrc;

  const match = trimmed.match(/^([^?#]+)([?#].*)?$/);
  const rawPathPart = match ? match[1] : trimmed;
  const suffix = match?.[2] ?? '';

  let decodedPath = rawPathPart;
  try {
    decodedPath = decodeURIComponent(rawPathPart);
  } catch {
    decodedPath = rawPathPart;
  }

  const effectiveVault = isDemo
    ? normalizedVault || DEMO_VAULT_ROOT
    : hasRealExternalActive && isDemoPath(normalizedVault)
      ? ''
      : normalizedVault;
  const activeOutsideVault =
    normalizedActive.startsWith('/') &&
    (!effectiveVault ||
      !isPathWithinVault(stripMacPrivate(normalizedActive), stripMacPrivate(effectiveVault)));

  let absPath: string;
  if (/^file:\/\//i.test(rawPathPart)) {
    if (isDemo) return rawSrc;
    const filePosix = decodeFileUrlToPosixPath(rawPathPart);
    if (!filePosix) return rawSrc;
    absPath = filePosix;
  } else if (decodedPath.startsWith('/')) {
    absPath = resolveRootAssetPath(decodedPath, effectiveVault, activeOutsideVault);
  } else {
    let baseDir = effectiveVault;
    if (normalizedActive) {
      const fullActive = normalizedActive.startsWith('/')
        ? normalizedActive
        : effectiveVault
          ? normalizePosixPath(`${effectiveVault}/${normalizedActive}`)
          : normalizedActive;
      const lastSlash = fullActive.lastIndexOf('/');
      if (lastSlash === 0) baseDir = '/';
      else if (lastSlash > 0) baseDir = fullActive.slice(0, lastSlash);
    }
    if (!baseDir) return rawSrc;
    absPath = normalizePosixPath(`${baseDir}/${decodedPath}`);
  }

  return isDemo
    ? loadedDemoBridge!.getDemoBinaryAsset(absPath) ?? rawSrc
    : `${convertFileSrc(absPath)}${suffix}`;
}

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
  tiff: 'image/tiff', tif: 'image/tiff', heic: 'image/heic', heif: 'image/heif',
  ico: 'image/x-icon', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  m4v: 'video/x-m4v', ogv: 'video/ogg', mp3: 'audio/mpeg', wav: 'audio/wav',
  m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac',
  pdf: 'application/pdf',
};

const MIME_TO_MEDIA_EXT: Record<string, string> = {
  'image/jpg': 'jpg', 'image/vnd.microsoft.icon': 'ico', 'audio/mp3': 'mp3',
  'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a', 'audio/x-flac': 'flac',
};
for (const [ext, mime] of Object.entries(EXT_TO_MIME)) {
  if (!(mime in MIME_TO_MEDIA_EXT)) MIME_TO_MEDIA_EXT[mime] = ext;
}

const FALLBACK_STEM_BY_KIND: Record<PastedMediaKind, string> = {
  pdf: 'document',
  video: 'video',
  audio: 'audio',
  image: 'image',
};

function inferMediaKindFromExtOrMime(ext: string, mime?: string): PastedMediaKind {
  const extMime = EXT_TO_MIME[ext];
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (extMime?.startsWith('video/') || mime?.startsWith('video/')) return 'video';
  if (extMime?.startsWith('audio/') || mime?.startsWith('audio/')) return 'audio';
  return 'image';
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x2000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length))));
  }
  return btoa(chunks.join(''));
}

function inferMimeFromExtension(path: string): string {
  const match = path.toLowerCase().match(/\.([a-z0-9]+)$/);
  return (match && EXT_TO_MIME[match[1]]) || 'application/octet-stream';
}

function inferMediaExtension(file: Blob, nameHint?: string): string {
  if (nameHint) {
    const base = nameHint.split(/[\\/]/).pop() ?? '';
    const dot = base.lastIndexOf('.');
    if (dot > 0 && dot < base.length - 1) {
      const candidate = base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (candidate && EXT_TO_MIME[candidate]) return candidate;
    }
  }
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  return (mime && MIME_TO_MEDIA_EXT[mime]) || 'png';
}

function sanitizeAssetStem(nameHint?: string, fallbackStem = 'image'): string {
  const base = (nameHint ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  return cleaned || fallbackStem;
}

const encodeMarkdownAssetPath = (rawPath: string): string =>
  rawPath.startsWith('data:')
    ? rawPath
    : rawPath.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');

export function writeVaultBinaryAsset(relPath: string, bytes: Uint8Array): Promise<string> {
  const dataBase64 = uint8ArrayToBase64(bytes);
  return pathBridge(
    relPath,
    'write_vault_binary_file',
    (d) => d.writeVaultBinaryAsset(relPath, dataBase64, inferMimeFromExtension(relPath)),
    { relPath, dataBase64 }
  );
}

let assetUniqueSeq = 0;

function nextUniqueAssetSuffix(): string {
  assetUniqueSeq = (assetUniqueSeq + 1) & 0xffff;
  const randPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${Date.now()}-${assetUniqueSeq.toString(36)}-${randPart}`;
}

function isAlreadyExistsError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const obj = err as { code?: unknown; message?: unknown };
    if (
      (typeof obj.code === 'string' && /ALREADY_EXISTS/i.test(obj.code)) ||
      (typeof obj.message === 'string' && /ALREADY_EXISTS/i.test(obj.message))
    ) {
      return true;
    }
  }
  return /ALREADY_EXISTS/i.test(err instanceof Error ? err.message : String(err));
}

async function readBlobBytes(file: Blob): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') return new Uint8Array(await file.arrayBuffer());
  if (typeof FileReader !== 'undefined') {
    return new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error ?? new Error('Failed to read media blob'));
      reader.readAsArrayBuffer(file);
    });
  }
  return new Uint8Array(await new Response(file).arrayBuffer());
}

function assertMediaSizeWithinLimit(byteLen: number): void {
  if (byteLen > MAX_PASTED_MEDIA_BYTES) {
    const maxMb = Math.round(MAX_PASTED_MEDIA_BYTES / (1024 * 1024));
    throw new Error(`PAYLOAD_TOO_LARGE: 媒体文件超过 ${maxMb} MB 上限`);
  }
}

export async function savePastedMediaToVault(
  activeFilePath: string,
  vaultPath: string,
  file: Blob,
  suggestedName?: string
): Promise<{ relMarkdownPath: string; absPath: string; mediaKind: PastedMediaKind }> {
  const fileWithName = file as Blob & { name?: unknown };
  const fileNameHint =
    suggestedName ?? (typeof fileWithName.name === 'string' ? fileWithName.name : undefined);
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  const ext = inferMediaExtension(file, fileNameHint);
  const mediaKind = inferMediaKindFromExtOrMime(ext, mime);
  const stem = sanitizeAssetStem(fileNameHint, FALLBACK_STEM_BY_KIND[mediaKind]);

  const normalizedVault = normalizeInputPath(vaultPath);
  const normalizedActive = normalizeInputPath(activeFilePath);
  const comparableVault = stripMacPrivate(normalizedVault);

  let isInsideVault = false;
  let relFile = '';
  if (normalizedVault) {
    if (!normalizedActive) {
      isInsideVault = true;
    } else if (normalizedActive.startsWith('/')) {
      const comparableActive = stripMacPrivate(normalizedActive);
      if (isPathWithinVault(comparableActive, comparableVault)) {
        isInsideVault = true;
        relFile = toVaultRelativePath(comparableActive, comparableVault);
      }
    } else {
      const joined = normalizePosixPath(`${comparableVault}/${normalizedActive}`);
      if (isPathWithinVault(joined, comparableVault)) {
        isInsideVault = true;
        relFile = toVaultRelativePath(joined, comparableVault);
      }
    }
  }

  if (typeof file.size === 'number') assertMediaSizeWithinLimit(file.size);
  const bytes = await readBlobBytes(file);
  assertMediaSizeWithinLimit(bytes.byteLength);

  if (!isInsideVault) {
    const fileName = `${stem}-${nextUniqueAssetSuffix()}.${ext}`;
    const absPath = await writeLooseAsset(
      fileName,
      uint8ArrayToBase64(bytes),
      normalizedActive || undefined
    );
    const comparableSaved = stripMacPrivate(normalizeInputPath(absPath));
    const activeSlash = normalizedActive.lastIndexOf('/');
    const activeParentDir =
      normalizedActive.startsWith('/') && activeSlash >= 0
        ? stripMacPrivate(activeSlash === 0 ? '/' : normalizedActive.slice(0, activeSlash))
        : '';
    const relFromActive =
      activeParentDir && isPathWithinVault(comparableSaved, activeParentDir)
        ? toVaultRelativePath(comparableSaved, activeParentDir)
        : '';
    const portableTarget = /^assets\//i.test(relFromActive) ? `./${relFromActive}` : absPath;
    return { relMarkdownPath: encodeMarkdownAssetPath(portableTarget), absPath, mediaKind };
  }

  const lastSlash = relFile.lastIndexOf('/');
  const activeRelDir = lastSlash > 0 ? relFile.slice(0, lastSlash) : '';
  const folderDepth = activeRelDir ? activeRelDir.split('/').filter(Boolean).length : 0;
  const relPrefix = folderDepth === 0 ? './' : '../'.repeat(folderDepth);
  const forceDemo = isDemoPath(normalizedVault);

  const MAX_ATTEMPTS = 4;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const fileName = `${stem}-${nextUniqueAssetSuffix()}.${ext}`;
    const relAssetPath = `assets/${fileName}`;
    try {
      const absPath = forceDemo
        ? (await loadDemoBridge()).writeVaultBinaryAsset(
            relAssetPath,
            uint8ArrayToBase64(bytes),
            inferMimeFromExtension(relAssetPath)
          )
        : await writeVaultBinaryAsset(relAssetPath, bytes);
      return { relMarkdownPath: `${relPrefix}${relAssetPath}`, absPath, mediaKind };
    } catch (err) {
      if (attempt + 1 < MAX_ATTEMPTS && isAlreadyExistsError(err)) continue;
      throw err;
    }
  }
  throw new Error('Failed to allocate unique asset filename');
}

let activeTauriWatchToken = 0;
let hasActiveRealVaultWatch = false;
let desiredRealVaultWatch = false;
let pendingStopWatching: Promise<void> | null = null;
let activeWatchCleanup: (() => void) | null = null;

function releaseActiveWatch(): void {
  const prev = activeWatchCleanup;
  activeWatchCleanup = null;
  prev?.();
}

function requestStopTauriWatching(): Promise<void> {
  let raw: unknown;
  try {
    raw = invoke('stop_watching');
  } catch {
    return Promise.resolve();
  }
  const p = Promise.resolve(raw).then(() => undefined, () => undefined);
  pendingStopWatching = p;
  void p.finally(() => {
    if (pendingStopWatching === p) pendingStopWatching = null;
  });
  return p;
}

function normalizeDiskChangePayload(payload: DiskChangeEvent | DiskChangeEvent[]): DiskChangeEvent[] {
  if (Array.isArray(payload)) return payload.map((item) => ({ ...item }));
  if (payload && typeof payload === 'object' && 'path' in payload) return [{ ...payload }];
  return [];
}

function subscribeVaultFileChanged(
  onEvents: (events: DiskChangeEvent[]) => void
): TauriEventSubscription {
  return createTauriEventSubscription<DiskChangeEvent | DiskChangeEvent[]>(
    'vault:file-changed',
    (payload) => {
      const normalized = normalizeDiskChangePayload(payload);
      if (normalized.length > 0) onEvents(normalized);
    }
  );
}

export async function watchVault(
  rootPath: string,
  onChanged: (events: DiskChangeEvent[]) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return (await loadDemoBridge()).watchVault(rootPath, onChanged);
  }

  const token = ++activeTauriWatchToken;
  releaseActiveWatch();

  if (!isDemoPath(rootPath)) {
    desiredRealVaultWatch = true;
    const sub = subscribeVaultFileChanged((events) => {
      const inVault = events.filter((item) => item.vaultRoot !== SCRATCH_VAULT_ROOT);
      if (inVault.length > 0) onChanged(inVault);
    });
    let stopped = false;
    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      sub.dispose();
      if (activeWatchCleanup === cleanup) activeWatchCleanup = null;
      if (activeTauriWatchToken === token) {
        activeTauriWatchToken = 0;
        desiredRealVaultWatch = false;
        if (hasActiveRealVaultWatch) {
          hasActiveRealVaultWatch = false;
          void requestStopTauriWatching();
        }
      }
    };
    activeWatchCleanup = cleanup;

    try {
      await sub.ready;
    } catch (err) {
      cleanup();
      throw err;
    }
    if (stopped || activeTauriWatchToken !== token) {
      cleanup();
      return () => {};
    }
    if (pendingStopWatching) {
      await pendingStopWatching;
      if (stopped || activeTauriWatchToken !== token) {
        cleanup();
        return () => {};
      }
    }
    try {
      await invoke('start_watching', { path: rootPath });
    } catch (err) {
      cleanup();
      throw err;
    }
    if (stopped || activeTauriWatchToken !== token) {
      cleanup();
      if (!desiredRealVaultWatch) void requestStopTauriWatching();
      return () => {};
    }
    hasActiveRealVaultWatch = true;
    return cleanup;
  }

  desiredRealVaultWatch = false;
  if (hasActiveRealVaultWatch) {
    hasActiveRealVaultWatch = false;
    void requestStopTauriWatching();
  }

  const demo = await loadDemoBridge();
  if (activeTauriWatchToken !== token) return () => {};

  let stopped = false;
  const stopDemoWatch = demo.watchVault(rootPath, (events) => {
    if (!stopped && activeTauriWatchToken === token) onChanged(events);
  });
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    stopDemoWatch();
    if (activeWatchCleanup === cleanup) activeWatchCleanup = null;
    if (activeTauriWatchToken === token) activeTauriWatchToken = 0;
  };
  activeWatchCleanup = cleanup;
  return cleanup;
}

export function captureTurnSnapshot(turnId: string, paths: string[]): Promise<void> {
  const allDemo =
    paths.length === 0 ? !shouldUseTauriForPath() : paths.every((p) => !shouldUseTauriForPath(p));
  return callBridge<void>(
    isTauriRuntime() && !allDemo,
    'capture_pre_turn_snapshot',
    { turnId, paths },
    (d) => d.captureTurnSnapshot(turnId, paths)
  );
}

export async function revertTurnSnapshot(turnId: string): Promise<RevertTurnResult> {
  if (isTauriRuntime() && !(loadedDemoBridge?.hasDemoSnapshot(turnId) ?? false)) {
    const revertedPaths = await invoke<string[]>('revert_ai_turn', { turnId });
    return { turnId, revertedPaths };
  }
  return (await loadDemoBridge()).revertTurnSnapshot(turnId);
}

export async function detectAgents(): Promise<AgentProviderInfo[]> {
  if (isTauriRuntime()) {
    interface RustProviderInfo {
      id: AgentProviderId;
      displayName: string;
      available: boolean;
      executablePath?: string;
      version?: string;
      capabilities?: AgentProviderCapabilities;
      models?: Array<{
        id: string;
        label: string;
        providerName?: string | null;
        isDefault: boolean;
      }>;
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
  return (await loadDemoBridge()).detectAgents();
}

export const getAiProvidersConfig = (): Promise<AiProvidersConfigView> =>
  tauriOrDemo('get_ai_providers_config', (d) => d.getAiProvidersConfig());

export const saveBuiltinAiConfig = (
  input: SaveBuiltinAiConfigInput
): Promise<AiProvidersConfigView> =>
  tauriOrDemo('save_builtin_ai_config', (d) => d.saveBuiltinAiConfig(input), { input });

export async function testBuiltinAiConnection(): Promise<AgentProviderModel[]> {
  const raw = await tauriOrDemo<AgentProviderModel[]>(
    'test_builtin_ai_connection',
    (d) => d.testBuiltinAiConnection()
  );
  return (raw ?? []).map((m) => ({
    id: m.id,
    label: m.label,
    providerName: m.providerName ?? undefined,
    isDefault: Boolean(m.isDefault),
  }));
}

export const startOpenRouterPkceLogin = (
  locale: string = getResolvedLocale()
): Promise<AiProvidersConfigView> =>
  tauriOrDemo(
    'start_openrouter_pkce_login',
    (d) => d.startOpenRouterPkceLogin(),
    { locale }
  );

export const cancelOpenRouterPkceLogin = (): Promise<void> =>
  tauriOrDemo<void>('cancel_openrouter_pkce_login', (d) => d.cancelOpenRouterPkceLogin());

export const saveCustomAcpConfig = (
  input: CustomAcpConfigView
): Promise<AiProvidersConfigView> =>
  tauriOrDemo('save_custom_acp_config', (d) => d.saveCustomAcpConfig(input), { input });

const BEREAD_CONTEXT_HEADER_RE =
  /^(?:Active document: |Context \[(?:active_doc|file|html_block|selection)\]\s)/;

export function stripContextFromPrompt(wirePrompt: string): string {
  if (!BEREAD_CONTEXT_HEADER_RE.test(wirePrompt)) return wirePrompt;
  const lines = wirePrompt.split('\n');
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && lines[i] === '' && lines[i + 1] === 'User instruction:') {
      return lines.slice(i + 2).join('\n');
    }
  }
  return wirePrompt;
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

function normalizeRawFileBlockDiffs(rawDiffs?: RustFileBlockDiffs[]): FileTurnDiff[] {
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

const TURN_SCOPED_EVENT_TYPES = new Set<UnifiedAgentEvent['type']>([
  'thinking_delta', 'text_delta', 'tool_call_start', 'tool_call_end',
  'permission_request', 'file_touched', 'turn_diffs', 'turn_complete', 'turn_error',
]);

function normalizeIncomingAgentEvent(rawEv: UnifiedAgentEvent): UnifiedAgentEvent {
  if (rawEv.type !== 'turn_diffs') return rawEv;
  return {
    type: 'turn_diffs',
    turnId: rawEv.turnId,
    vaultRoot: rawEv.vaultRoot ?? '',
    diffs: normalizeRawFileBlockDiffs(rawEv.diffs as unknown as RustFileBlockDiffs[]),
  };
}

const NOOP_AGENT_EVENT_HANDLER = (): void => {};

function stopRustSessionBestEffort(sessionId: string): void {
  if (!sessionId || !isTauriRuntime() || sessionId.startsWith('demo-session-')) return;
  try {
    void Promise.resolve(invoke('stop_agent_session', { sessionId })).catch(() => {});
  } catch {
    // Ignore synchronous errors during best-effort cleanup.
  }
}

interface CachedAgentSession {
  sessionId: string;
  providerId: AgentProviderId;
  vaultPath: string;
  conversationKey: string;
  model: string | null;
  permissionMode: AgentPermissionMode;
}

interface SessionFilter {
  sessionId?: string;
  providerId?: string;
  vaultPath?: string;
  conversationKey?: string;
}

const agentSessions = new Map<string, CachedAgentSession>();
const tauriTurnToSession = new Map<string, string>();
const tauriTurnCleanups = new Map<string, () => void>();
const cancelledTurnIds = new Set<string>();
const localTurnDiffListeners = new Set<(payload: TurnDiffsPayload) => void>();

const notifyLocalTurnDiffs = (payload: TurnDiffsPayload): void => {
  for (const listener of localTurnDiffListeners) listener(payload);
};

function markTurnCancelled(turnId: string): void {
  if (!turnId) return;
  if (cancelledTurnIds.size >= 128) {
    const oldest = cancelledTurnIds.values().next().value;
    if (oldest !== undefined) cancelledTurnIds.delete(oldest);
  }
  cancelledTurnIds.add(turnId);
}

function cleanupSessionTurns(sessionId: string): void {
  for (const [turnId, sid] of Array.from(tauriTurnToSession.entries())) {
    if (sid === sessionId) {
      tauriTurnToSession.delete(turnId);
      tauriTurnCleanups.get(turnId)?.();
    }
  }
}

function evictAgentSessions(filter?: SessionFilter, stopRust = true): void {
  const evictedSessionIds = new Set<string>();
  for (const [key, entry] of Array.from(agentSessions.entries())) {
    if (
      filter &&
      ((filter.sessionId !== undefined && entry.sessionId !== filter.sessionId) ||
        (filter.providerId !== undefined && entry.providerId !== filter.providerId) ||
        (filter.vaultPath !== undefined && entry.vaultPath !== filter.vaultPath) ||
        (filter.conversationKey !== undefined && entry.conversationKey !== filter.conversationKey))
    ) {
      continue;
    }
    agentSessions.delete(key);
    evictedSessionIds.add(entry.sessionId);
  }
  for (const sid of evictedSessionIds) {
    cleanupSessionTurns(sid);
    if (stopRust) stopRustSessionBestEffort(sid);
  }
  if (filter?.sessionId && !evictedSessionIds.has(filter.sessionId)) {
    cleanupSessionTurns(filter.sessionId);
  }
}

export function invalidateCachedAgentSessions(filter?: SessionFilter): void {
  evictAgentSessions(filter, true);
}

const toPositiveLine = (value?: number | null): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;

function normalizeLineRange(
  start?: number | null,
  end?: number | null
): { startLine: number; endLine: number } {
  const validStart = toPositiveLine(start);
  const validEnd = toPositiveLine(end);
  const startLine = validStart ?? validEnd ?? 1;
  return { startLine, endLine: validEnd !== null ? Math.max(startLine, validEnd) : startLine };
}

function mapContextChipsForRust(chips: SendAgentTurnRequest['contextChips']): unknown[] {
  return (chips ?? []).map((chip) => {
    if (chip.kind === 'active_doc') {
      return { kind: 'active_doc', path: chip.path, cursorLine: toPositiveLine(chip.cursorLine) };
    }
    if (chip.kind === 'html_block') {
      return {
        kind: 'html_block',
        path: chip.path,
        ...normalizeLineRange(chip.startLine, chip.endLine),
        focusedNodeText: chip.focusedNodeText ?? null,
        rawHtmlByteLen:
          chip.rawHtmlByteLen ?? (chip.excerpt ? textEncoder.encode(chip.excerpt).length : null),
        excerpt: chip.excerpt ?? null,
      };
    }
    if (chip.kind === 'selection') {
      return {
        kind: 'selection',
        path: chip.path,
        ...normalizeLineRange(chip.startLine, chip.endLine),
        excerpt: chip.excerpt ?? '',
      };
    }
    return { kind: 'file', path: chip.path };
  });
}

function isPathStrictlyInsideDemo(rawPath: string | null | undefined): boolean {
  if (!rawPath || !rawPath.trim()) return false;
  const normalized = normalizeInputPath(rawPath);
  return isDemoPath(normalized);
}

function shouldUseDemoAgentTurn(request: SendAgentTurnRequest): boolean {
  if (!isTauriRuntime()) return true;
  if (!isPathStrictlyInsideDemo(request.vaultPath)) return false;
  if (request.activePath && !isPathStrictlyInsideDemo(request.activePath)) return false;
  for (const chip of request.contextChips ?? []) {
    if (chip.path && !isPathStrictlyInsideDemo(chip.path)) return false;
  }
  return true;
}

export async function sendAgentTurn(
  request: SendAgentTurnRequest,
  onEvent: (ev: UnifiedAgentEvent) => void
): Promise<string> {
  const useDemoTurn = shouldUseDemoAgentTurn(request);
  const isRealVault = !useDemoTurn;
  const normalizedModel = request.model?.trim() || null;
  const conversationKey = request.conversationId ?? '';
  const effectivePermissionMode: AgentPermissionMode = request.permissionMode ?? 'full_access';
  const { turnId } = request;

  if (cancelledTurnIds.delete(turnId)) return '';

  const effectiveVaultPath = isRealVault
    ? (request.vaultPath && !isPathStrictlyInsideDemo(request.vaultPath) ? request.vaultPath : '')
    : (request.vaultPath || DEMO_VAULT_ROOT);
  const sessionKey = `${request.providerId}::${effectiveVaultPath}::${conversationKey}::${normalizedModel ?? ''}::${effectivePermissionMode}`;

  let requestedSessionId = request.sessionId;
  for (const entry of Array.from(agentSessions.values())) {
    const sameScope =
      entry.providerId === request.providerId &&
      entry.vaultPath === effectiveVaultPath &&
      entry.conversationKey === conversationKey;
    const sameSessionId = requestedSessionId !== undefined && entry.sessionId === requestedSessionId;
    if (
      (sameScope || sameSessionId) &&
      (entry.permissionMode !== effectivePermissionMode || entry.model !== normalizedModel)
    ) {
      if (sameSessionId) requestedSessionId = undefined;
      evictAgentSessions({ sessionId: entry.sessionId }, true);
    }
  }

  const cachedEntry = agentSessions.get(sessionKey);

  if (isRealVault) {
    let turnEnded = false;
    let listenersReleased = false;
    let sessionChannel: Channel<UnifiedAgentEvent> | undefined;
    const turnChannel = new Channel<UnifiedAgentEvent>();

    const releaseTurnListeners = () => {
      if (listenersReleased) return;
      listenersReleased = true;
      turnChannel.onmessage = NOOP_AGENT_EVENT_HANDLER;
      if (sessionChannel) sessionChannel.onmessage = NOOP_AGENT_EVENT_HANDLER;
      if (tauriTurnCleanups.get(turnId) === releaseTurnListeners) tauriTurnCleanups.delete(turnId);
    };

    const dispatchTurnEvent = (rawEv: UnifiedAgentEvent) => {
      const ev = normalizeIncomingAgentEvent(rawEv);
      if (TURN_SCOPED_EVENT_TYPES.has(ev.type) && (!('turnId' in ev) || ev.turnId !== turnId)) {
        return;
      }
      const isTerminal = ev.type === 'turn_complete' || ev.type === 'turn_error';
      if (isTerminal) {
        turnEnded = true;
        tauriTurnToSession.delete(turnId);
      }
      try {
        onEvent(ev);
      } finally {
        if (isTerminal) releaseTurnListeners();
      }
    };

    let sessionId = requestedSessionId || cachedEntry?.sessionId;
    if (!sessionId) {
      evictAgentSessions(
        { providerId: request.providerId, vaultPath: effectiveVaultPath, conversationKey },
        true
      );
      // Rust drops `start_agent_session`'s Channel on return; use a dedicated Channel here
      // and a fresh `turnChannel` for `send_agent_turn`.
      sessionChannel = new Channel<UnifiedAgentEvent>();
      sessionChannel.onmessage = dispatchTurnEvent;
      try {
        sessionId = await invoke<string>('start_agent_session', {
          config: {
            providerId: request.providerId,
            vaultPath: effectiveVaultPath || null,
            model: normalizedModel,
            executableOverride: null,
            resumeSessionId: request.resumeSessionId ?? null,
            permissionMode: effectivePermissionMode,
          },
          onEvent: sessionChannel,
        });
      } catch (err) {
        releaseTurnListeners();
        throw err;
      }
      if (cancelledTurnIds.delete(turnId)) {
        releaseTurnListeners();
        stopRustSessionBestEffort(sessionId);
        return '';
      }
      agentSessions.set(sessionKey, {
        sessionId,
        providerId: request.providerId,
        vaultPath: effectiveVaultPath,
        conversationKey,
        model: normalizedModel,
        permissionMode: effectivePermissionMode,
      });
    } else if (cancelledTurnIds.delete(turnId)) {
      releaseTurnListeners();
      return '';
    }

    turnChannel.onmessage = dispatchTurnEvent;
    cleanupSessionTurns(sessionId);
    if (tauriTurnToSession.size >= 64) {
      const oldestTurnId = tauriTurnToSession.keys().next().value;
      if (oldestTurnId !== undefined) {
        tauriTurnToSession.delete(oldestTurnId);
        tauriTurnCleanups.get(oldestTurnId)?.();
      }
    }
    tauriTurnToSession.set(turnId, sessionId);
    tauriTurnCleanups.set(turnId, releaseTurnListeners);

    let invokeSucceeded = false;
    try {
      await invoke<string>('send_agent_turn', {
        sessionId,
        turnId,
        prompt: stripContextFromPrompt(request.prompt),
        context: mapContextChipsForRust(request.contextChips),
        handoff: request.handoff ?? null,
        fallbackHandoff: request.fallbackHandoff ?? null,
        surface: request.surface ?? null,
        onEvent: turnChannel,
      });
      invokeSucceeded = true;
      return sessionId;
    } catch (err) {
      releaseTurnListeners();
      evictAgentSessions({ sessionId }, false);
      tauriTurnToSession.delete(turnId);
      stopRustSessionBestEffort(sessionId);
      throw err;
    } finally {
      cancelledTurnIds.delete(turnId);
      if (!invokeSucceeded || turnEnded) {
        tauriTurnToSession.delete(turnId);
        releaseTurnListeners();
      }
    }
  }

  const demo = await loadDemoBridge();
  if (cancelledTurnIds.delete(turnId)) return '';
  const demoSessionId =
    requestedSessionId ||
    cachedEntry?.sessionId ||
    `demo-session-${request.providerId}-${conversationKey || 'default'}`;
  agentSessions.set(sessionKey, {
    sessionId: demoSessionId,
    providerId: request.providerId,
    vaultPath: effectiveVaultPath,
    conversationKey,
    model: normalizedModel,
    permissionMode: effectivePermissionMode,
  });
  return demo.sendDemoAgentTurn(
    request,
    demoSessionId,
    stripContextFromPrompt(request.prompt),
    onEvent,
    isTauriRuntime() ? DEMO_VAULT_ROOT : activeVaultRoot,
    notifyLocalTurnDiffs
  );
}

export async function cancelAgentTurn(turnId: string): Promise<void> {
  if (loadedDemoBridge?.cancelDemoTurn(turnId)) {
    cancelledTurnIds.delete(turnId);
    return;
  }
  if (isTauriRuntime()) {
    const sessionId = tauriTurnToSession.get(turnId);
    if (sessionId) {
      await invoke('cancel_agent_turn', { sessionId });
      tauriTurnToSession.delete(turnId);
      tauriTurnCleanups.get(turnId)?.();
      return;
    }
  }
  markTurnCancelled(turnId);
}

export const respondAgentPermission = (
  sessionId: string,
  requestId: string,
  approved: boolean
): Promise<void> =>
  invokeTauriVoid(
    isTauriRuntime() && !sessionId.startsWith('demo-session-'),
    'respond_agent_permission',
    { sessionId, requestId, approved }
  );

export async function stopAgentSession(sessionId: string): Promise<void> {
  evictAgentSessions({ sessionId }, false);
  await invokeTauriVoid(
    isTauriRuntime() && !sessionId.startsWith('demo-session-'),
    'stop_agent_session',
    { sessionId }
  );
}

function normalizeVaultChatStoreData(vaultPath: string, raw: unknown): VaultChatStoreData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: 1, vaultPath, activeSessionId: null, sessions: [] };
  }
  const obj = raw as Partial<VaultChatStoreData>;
  return {
    version: typeof obj.version === 'number' && Number.isFinite(obj.version) ? obj.version : 1,
    vaultPath,
    activeSessionId:
      typeof obj.activeSessionId === 'string' && obj.activeSessionId.length > 0
        ? obj.activeSessionId
        : null,
    sessions: Array.isArray(obj.sessions)
      ? obj.sessions.filter(
          (s): s is PersistedChatSession =>
            Boolean(s && typeof s === 'object' && typeof s.id === 'string')
        )
      : [],
  };
}

export async function loadVaultChatSessions(vaultPath: string): Promise<VaultChatStoreData> {
  const raw = await callBridge<unknown>(
    isTauriRuntime() && Boolean(vaultPath) && !isDemoPath(vaultPath),
    'load_vault_chat_sessions',
    { vaultPath },
    (d) => d.loadVaultChatSessionsRaw(vaultPath)
  );
  return normalizeVaultChatStoreData(vaultPath, raw);
}

export function saveVaultChatSession(
  vaultPath: string,
  session: ChatConversation | PersistedChatSession,
  activeSessionId: string | null
): Promise<void> {
  if (!vaultPath) return Promise.resolve();
  const persisted: PersistedChatSession = {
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
  return callBridge<void>(
    isTauriRuntime() && !isDemoPath(vaultPath),
    'save_vault_chat_session',
    { vaultPath, session: persisted, activeSessionId },
    (d) => d.saveVaultChatSession(vaultPath, persisted, activeSessionId, normalizeVaultChatStoreData)
  );
}

export function saveVaultChatSessions(vaultPath: string, data: VaultChatStoreData): Promise<void> {
  const normalized = normalizeVaultChatStoreData(vaultPath, data);
  return callBridge<void>(
    isTauriRuntime() && Boolean(vaultPath) && !isDemoPath(vaultPath),
    'save_vault_chat_sessions',
    { vaultPath, data: normalized },
    (d) => d.saveVaultChatSessions(vaultPath, normalized)
  );
}

export const getChatHistoryStorageUsage = (vaultPath?: string | null): Promise<StorageUsageInfo> =>
  storageBridge(vaultPath, 'get_chat_history_storage_usage', (d) =>
    d.getChatHistoryStorageUsage(vaultPath)
  );

export const clearChatHistoryStorage = (vaultPath?: string | null): Promise<StorageUsageInfo> =>
  storageBridge(vaultPath, 'clear_chat_history_storage', (d) =>
    d.clearChatHistoryStorage(vaultPath)
  );

export const getSnapshotStorageUsage = (vaultPath?: string | null): Promise<StorageUsageInfo> =>
  storageBridge(vaultPath, 'get_snapshot_storage_usage', (d) => d.getSnapshotStorageUsage());

export const clearSnapshotStorage = (vaultPath?: string | null): Promise<StorageUsageInfo> =>
  storageBridge(vaultPath, 'clear_snapshot_storage', (d) => d.clearSnapshotStorage());

export const pruneVaultSnapshots = (vaultPath?: string | null): Promise<StorageUsageInfo> =>
  storageBridge(vaultPath, 'prune_vault_snapshots', (d) => d.getSnapshotStorageUsage());

export async function computeTurnDiffs(turnId: string): Promise<FileTurnDiff[]> {
  if (!(loadedDemoBridge?.hasDemoTurnData(turnId) ?? false) && shouldUseTauriForPath()) {
    return normalizeRawFileBlockDiffs(
      await invoke<RustFileBlockDiffs[]>('compute_turn_diffs', { turnId })
    );
  }
  return (await loadDemoBridge()).computeTurnDiffs(turnId);
}

export const acceptBlockDiff = (
  vaultPath: string,
  turnId: string,
  filePath: string,
  blockId: string
): Promise<void> =>
  callBridge<void>(
    isTauriRuntime() && !isDemoPath(vaultPath) && !isDemoPath(filePath),
    'accept_block_diff',
    { vaultRoot: vaultPath, turnId, filePath, blockId },
    (d) => d.acceptBlockDiff(turnId, filePath, blockId)
  );

export const acceptAllBlockDiffs = (turnId: string, vaultRoot?: string | null): Promise<void> =>
  callBridge<void>(
    isTauriRuntime() && !isDemoPath(vaultRoot?.trim() || activeVaultRoot),
    'accept_all_block_diffs',
    { turnId, vaultRoot: vaultRoot ?? null },
    (d) => d.acceptAllBlockDiffs(turnId)
  );

export const rejectBlockDiff = (
  turnId: string,
  path: string,
  blockIndex: number,
  blockId?: string,
  expectedSha256?: string
): Promise<void> =>
  callBridge<void>(
    !(loadedDemoBridge?.hasDemoTurnData(turnId) ?? false) && shouldUseTauriForPath(path),
    'reject_block_diff',
    {
      turnId,
      filePath: path,
      blockId: blockId ?? `blk-${blockIndex}`,
      expectedSha256: expectedSha256 ?? null,
    },
    (d) => d.rejectBlockDiff(turnId, path, blockIndex, blockId, expectedSha256)
  );

export async function listenTurnDiffs(
  onDiffs: (payload: TurnDiffsPayload) => void
): Promise<() => void> {
  interface RustTurnDiffsPayload {
    turnId: string;
    vaultRoot?: string;
    diffs: RustFileBlockDiffs[];
  }
  localTurnDiffListeners.add(onDiffs);
  let sub: TauriEventSubscription | null = null;
  if (isTauriRuntime()) {
    sub = createTauriEventSubscription<RustTurnDiffsPayload>('agent:turn-diffs', (payload) => {
      if (!payload) return;
      onDiffs({
        turnId: payload.turnId,
        vaultRoot: payload.vaultRoot,
        diffs: normalizeRawFileBlockDiffs(payload.diffs),
      });
    });
    try {
      await sub.ready;
    } catch (err) {
      localTurnDiffListeners.delete(onDiffs);
      sub.dispose();
      throw err;
    }
  }
  return () => {
    localTurnDiffListeners.delete(onDiffs);
    sub?.dispose();
  };
}

// --- Diagnostics logging & App updater IPC bridges ---

export const logFrontendEvent = (
  level: LogLevel,
  target: string,
  message: string
): Promise<void> =>
  tauriOrDemo<void>('log_frontend_event', (d) => d.logFrontendEvent(level, target, message), {
    level,
    target,
    message,
  });

export async function getLogInfo(): Promise<LogInfo> {
  const info = await tauriOrDemo('get_log_info', (d) => d.getLogInfo());
  if (info?.level) setCachedFrontendLogLevel(info.level);
  return info;
}

export async function setLogLevel(level: LogLevel): Promise<LogInfo> {
  const info = await tauriOrDemo('set_log_level', (d) => d.setLogLevel(level), { level });
  setCachedFrontendLogLevel(info?.level ?? level);
  return info;
}

export const readRecentLogs = (maxLines?: number, minLevel?: LogLevel): Promise<LogEntry[]> =>
  tauriOrDemo('read_recent_logs', (d) => d.readRecentLogs(maxLines, minLevel), {
    maxLines: maxLines ?? null,
    minLevel: minLevel ?? null,
  });

export const openLogDir = (): Promise<void> => invokeTauriVoid(isTauriRuntime(), 'open_log_dir');

export const clearOldLogs = (): Promise<LogInfo> =>
  tauriOrDemo('clear_old_logs', (d) => d.clearOldLogs());

export const getDiagnosticsSummary = (): Promise<string> =>
  tauriOrDemo('get_diagnostics_summary', (d) => d.getDiagnosticsSummary());

export const exportDiagnosticsLog = (): Promise<string | null> =>
  tauriOrDemo('export_diagnostics_log', (d) => d.exportDiagnosticsLog());

export const getAppUpdateState = (): Promise<AppUpdateSnapshot> =>
  updaterBridge('get_app_update_state');

export const checkForUpdates = (manual?: boolean): Promise<AppUpdateSnapshot> =>
  updaterBridge('check_for_updates', { manual: Boolean(manual) });

export const setAutoUpdateEnabled = (enabled: boolean): Promise<AppUpdateSnapshot> =>
  updaterBridge('set_auto_update_enabled', { enabled });

export const setUpdateChannel = (channel: UpdateChannel): Promise<AppUpdateSnapshot> =>
  updaterBridge('set_update_channel', { channel });

export async function syncInstallBlockers(
  hasUnsavedEdits: boolean,
  hasActiveAgentTurn: boolean
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('sync_install_blockers', { hasUnsavedEdits, hasActiveAgentTurn });
  } catch {
    // Non-fatal; installAvailableUpdate also passes blocker flags explicitly.
  }
}

export const installAvailableUpdate = (
  hasUnsavedEdits: boolean,
  hasActiveAgentTurn: boolean
): Promise<AppUpdateSnapshot> =>
  updaterBridge('install_available_update', { hasUnsavedEdits, hasActiveAgentTurn });

export const dismissWhatsNew = (version: string): Promise<AppUpdateSnapshot> =>
  updaterBridge('dismiss_whats_new', { version });

export const getUpdateCacheUsage = (): Promise<StorageUsageInfo> =>
  tauriOrDemo('get_update_cache_usage', (d) => d.getUpdateCacheUsage());

export const clearUpdateCache = (): Promise<StorageUsageInfo> =>
  tauriOrDemo('clear_update_cache', (d) => d.getUpdateCacheUsage());

export const openReleasePage = (url: string): Promise<void> =>
  tauriOrDemo<void>('open_release_page', (d) => d.openReleasePage(url), { url });

export async function listenUpdaterState(
  onChange: (snapshot: AppUpdateSnapshot) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const sub = createTauriEventSubscription<AppUpdateSnapshot>('updater:state-changed', (payload) => {
    if (payload) onChange(payload);
  });
  await sub.ready;
  return sub.dispose;
}

// --- S3 Sync IPC bridges ---

const s3VaultBridge = <T>(
  vaultPath: string,
  cmd: string,
  demoFn: (d: DemoBridgeModule) => T | Promise<T>,
  args?: Record<string, unknown>
): Promise<T> => callBridge(isTauriRuntime() && !isDemoPath(vaultPath), cmd, args ?? { vaultPath }, demoFn);

export const s3GetVaultConfig = (vaultPath: string): Promise<S3VaultConfigView> =>
  s3VaultBridge(vaultPath, 's3_get_vault_config', (d) => d.s3GetVaultConfig(vaultPath));

export const s3SaveVaultConfig = (
  vaultPath: string,
  input: S3VaultConfigInput,
  verify = true
): Promise<S3VaultConfigView> =>
  s3VaultBridge(
    vaultPath,
    's3_save_vault_config',
    (d) => d.s3SaveVaultConfig(vaultPath, input),
    { vaultPath, input, verify }
  );

export async function s3DeleteVaultConfig(vaultPath: string): Promise<void> {
  await s3VaultBridge<unknown>(vaultPath, 's3_delete_vault_config', (d) =>
    d.s3DeleteVaultConfig(vaultPath)
  );
}

export const s3TestConnection = (
  vaultPath: string | null,
  input: S3VaultConfigInput
): Promise<S3ConnectionProbeResult> =>
  callBridge(
    isTauriForOptionalVault(vaultPath),
    's3_test_connection',
    { vaultPath, input },
    (d) => d.s3TestConnection(input)
  );

export const s3ListBuckets = (input: S3BucketDiscoveryInput): Promise<string[]> =>
  tauriOrDemo('s3_list_buckets', (d) => d.s3ListBuckets(), { input });

export const s3SyncVault = (vaultPath: string): Promise<S3SyncResult> =>
  s3VaultBridge(vaultPath, 's3_sync_vault', (d) => d.s3SyncVault(vaultPath));

export const s3GetVaultStatus = (vaultPath: string): Promise<S3VaultStatusInfo> =>
  s3VaultBridge(vaultPath, 's3_get_vault_status', (d) => d.s3GetVaultStatus(vaultPath));

export const s3ExportSyncKey = (vaultPath: string): Promise<string> =>
  s3VaultBridge(vaultPath, 's3_export_sync_key', (d) => d.s3ExportSyncKey(vaultPath));

export const s3ParseSmartPaste = (
  rawText: string,
  vaultName?: string | null
): Promise<S3ParsedPasteResult> =>
  tauriOrDemo('s3_parse_smart_paste', (d) => d.s3ParseSmartPaste(), {
    rawText,
    vaultName: vaultName ?? null,
  });

export const s3UnlockE2eeVault = (
  vaultPath: string,
  options: { passphrase?: string; recoveryKey?: string; rememberDeviceKey?: boolean }
): Promise<S3VaultConfigView> =>
  s3VaultBridge(
    vaultPath,
    's3_unlock_e2ee_vault',
    (d) => d.s3UnlockE2eeVault(vaultPath, options),
    {
      vaultPath,
      passphrase: options.passphrase ?? null,
      recoveryKey: options.recoveryKey ?? null,
      rememberDeviceKey: options.rememberDeviceKey ?? true,
    }
  );

export const s3LockE2eeVault = (vaultPath: string): Promise<S3VaultConfigView> =>
  s3VaultBridge(vaultPath, 's3_lock_e2ee_vault', (d) => d.s3LockE2eeVault(vaultPath));

export const s3ChangeE2eePassphrase = (
  vaultPath: string,
  options: { currentPassphrase?: string; recoveryKey?: string; newPassphrase: string }
): Promise<S3VaultConfigView> =>
  s3VaultBridge(
    vaultPath,
    's3_change_e2ee_passphrase',
    (d) => d.s3ChangeE2eePassphrase(vaultPath, options),
    {
      vaultPath,
      currentPassphrase: options.currentPassphrase ?? null,
      recoveryKey: options.recoveryKey ?? null,
      newPassphrase: options.newPassphrase,
    }
  );

export const s3MigrateVaultToE2ee = (
  vaultPath: string,
  options: { passphrase: string; rememberDeviceKey?: boolean; newPrefix?: string }
): Promise<S3E2eeMigrationResult> =>
  s3VaultBridge(
    vaultPath,
    's3_migrate_vault_to_e2ee',
    (d) => d.s3MigrateVaultToE2ee(vaultPath, options),
    {
      vaultPath,
      passphrase: options.passphrase,
      rememberDeviceKey: options.rememberDeviceKey ?? true,
      newPrefix: options.newPrefix ?? null,
    }
  );

export const s3CleanupLegacyPlaintext = (vaultPath: string): Promise<S3VaultConfigView> =>
  s3VaultBridge(vaultPath, 's3_cleanup_legacy_plaintext', (d) =>
    d.s3CleanupLegacyPlaintext(vaultPath)
  );

export function resetDemoS3State(): void {
  loadedDemoBridge?.resetDemoS3State();
}
