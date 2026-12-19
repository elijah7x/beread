import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/settings.css';
import {
  PANEL_OPACITY_DEFAULT,
  PANEL_OPACITY_MAX,
  PANEL_OPACITY_MIN,
  clampPanelOpacity,
  useVaultStore,
} from '../stores/vaultStore';
import {
  FALLBACK_PROVIDERS,
  supportsProviderFullAccess,
  useAgentStore,
  type AssistantLayoutMode,
} from '../stores/agentStore';
import { useAppMetaStore } from '../stores/appMetaStore';
import * as bridge from '../services/bridge';
import type {
  AgentPermissionMode,
  AgentProviderId,
  AiProvidersConfigView,
  BuiltinVendor,
  ColorMode,
  CustomAcpConfigView,
  CustomizableShortcutId,
  GitStatusInfo,
  PageWidth,
  S3AddressingStyle,
  S3BucketDiscoveryInput,
  S3ConnectionProbeResult,
  S3EncryptionMode,
  S3ParsedPasteResult,
  S3ProviderPreset,
  S3VaultConfigInput,
  S3VaultConfigView,
  S3VaultRuntimeState,
  SaveBuiltinAiConfigInput,
  ShortcutOverrides,
  StorageUsageInfo,
  VaultSyncMode,
} from '../types';
import { copyTextToClipboard } from '../utils/clipboard';
import { lazyComponent } from '../utils/lazyComponent';
import { applyPanelOpacity } from '../utils/panelOpacity';
import { renderQrSvgPath } from '../utils/qrCode';
import { formatBytes } from '../utils/releaseNotes';
import {
  SHORTCUT_CATEGORIES,
  SHORTCUT_DEFINITIONS,
  findConflictingShortcuts,
  findEditorFormattingConflicts,
  formatFamilyModifierPrefix,
  formatShortcutForDisplay,
  getShortcutDefinition,
  keyboardEventToBinding,
  keyboardEventToFamilyBinding,
  matchesIndexedFamilyShortcut,
  resolveShortcut,
  type ShortcutDefinition,
} from '../utils/shortcuts';
import { AssetManagerModal } from './AssetManagerModal';
import {
  CheckmarkIcon,
  ChevronDownIcon,
  ChevronRightSmallIcon,
  CloseIcon,
  CopyIcon,
  ResetCounterClockwiseIcon,
  SettingsBackMark,
} from './ChromeIcons';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { OverlayScrollbar } from './OverlayScrollbar';
import {
  SettingsButton,
  SettingsInlineConfirmAction,
  SettingsNotice,
  SettingsPanel,
  SettingsRow,
  SettingsSection,
  SettingsSegmentedSelect,
  SettingsSelectButton,
  SettingsStorageRow,
  SettingsToggle,
  formatErrorMessage,
} from './SettingsPrimitives';

const DiagnosticsSettingsTab = lazyComponent(() =>
  import('./DiagnosticsSettingsTab').then((m) => m.DiagnosticsSettingsTab)
);

const VersionSettingsTab = lazyComponent(() =>
  import('./VersionSettingsTab').then((m) => m.VersionSettingsTab)
);

export type SettingsTab =
  | 'appearance'
  | 'ai'
  | 'vault'
  | 'shortcuts'
  | 'diagnostics'
  | 'version';

interface SettingsViewProps {
  open: boolean;
  initialTab?: SettingsTab;
  enableDevDiagnostics?: boolean;
  onClose: () => void;
}

type AiMenuKind = 'provider' | 'permission';

function resolveTab(
  tab: SettingsTab | undefined,
  allowDiagnostics: boolean
): SettingsTab {
  return tab && (tab !== 'diagnostics' || allowDiagnostics) ? tab : 'appearance';
}

const NAV_TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'appearance', label: '外观' },
  { id: 'ai', label: 'AI 助手' },
  { id: 'vault', label: 'Vault 管理' },
  { id: 'shortcuts', label: '快捷键' },
  { id: 'version', label: '版本' },
];

const DEV_DIAGNOSTICS_TAB: { id: SettingsTab; label: string } = {
  id: 'diagnostics',
  label: '日志与诊断',
};

const EMPTY_STRING_ARRAY: string[] = [];
const SETTINGS_NAV_ROW_HEIGHT = 28;
const SETTINGS_NAV_ROW_GAP = 1;
const SETTINGS_NAV_PITCH = SETTINGS_NAV_ROW_HEIGHT + SETTINGS_NAV_ROW_GAP;

function condenseVaultPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
}

function getVaultDisplayName(path: string, fallback = path): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || fallback;
}

function detectExternalCloudDriveLabel(
  path: string | undefined | null,
  isIcloud: boolean
): string | null {
  if (isIcloud) return 'iCloud Drive';
  if (!path) return null;
  const normalized = path.replace(/\\/g, '/');
  if (
    normalized.includes('/Library/Mobile Documents/') ||
    normalized.includes('com~apple~CloudDocs')
  ) {
    return 'iCloud Drive';
  }
  const cloudStorageMatch = /\/Library\/CloudStorage\/([^/]+)(?:\/|$)/i.exec(
    normalized
  );
  const candidate = cloudStorageMatch ? cloudStorageMatch[1] : normalized;
  if (/(?:^|\/|-)Dropbox(?:[-_\s/]|$)/i.test(candidate)) return 'Dropbox';
  if (/(?:^|\/|-)OneDrive(?:[-_\s/]|$)/i.test(candidate)) return 'OneDrive';
  if (/(?:^|\/|-)Google\s*Drive(?:[-_\s/]|$)/i.test(candidate)) {
    return 'Google Drive';
  }
  if (/(?:^|\/|-)Box(?:[-_\s/]|$)/i.test(candidate) && cloudStorageMatch) {
    return 'Box';
  }
  if (/(?:^|\/)(?:Nutstore|坚果云)(?:[-_\s/]|$)/i.test(candidate)) {
    return '坚果云';
  }
  if (cloudStorageMatch) {
    return '系统云盘';
  }
  return null;
}

function getVaultSyncModeLabel(item: {
  path?: string;
  syncMode: VaultSyncMode;
  isIcloud: boolean;
  gitStatus: GitStatusInfo | null;
}): string {
  if (item.syncMode === 's3') {
    return 'S3';
  }
  if (item.syncMode === 'git') {
    const branch =
      item.gitStatus?.isRepo && item.gitStatus.branch
        ? ` · ${item.gitStatus.branch}`
        : '';
    return `Git${branch}`;
  }
  if (item.isIcloud) {
    return 'iCloud';
  }
  const cloudLabel = detectExternalCloudDriveLabel(item.path, false);
  if (cloudLabel) {
    return cloudLabel;
  }
  return '直读写';
}

function isGitStatusClean(status: GitStatusInfo | null): boolean {
  return Boolean(
    status &&
      status.dirtyCount === 0 &&
      status.ahead === 0 &&
      status.behind === 0
  );
}

function hasClearableUsage(
  vaultPath: string,
  usage: StorageUsageInfo | null
): boolean {
  return (
    Boolean(vaultPath) &&
    ((usage?.totalBytes ?? 0) > 0 ||
      (usage?.fileCount ?? 0) > 0 ||
      (usage?.cleanableBytes ?? 0) > 0)
  );
}

function formatStorageStat(
  vaultPath: string,
  usage: StorageUsageInfo | null,
  unit: string
): string {
  if (!usage) return vaultPath ? '正在读取占用…' : '未打开 Vault';
  return `共 ${formatBytes(usage.totalBytes ?? 0)}（${usage.fileCount ?? 0} 个${unit}）`;
}

const SYNC_MODE_OPTIONS: Array<{ id: VaultSyncMode; label: string }> = [
  { id: 'local', label: '本地 / 云盘' },
  { id: 'git', label: 'Git 仓库' },
  { id: 's3', label: 'S3 存储' },
];

interface S3ProviderPresetMeta {
  id: S3ProviderPreset;
  pillLabel: string;
  displayName: string;
  endpointLabel: string;
  endpointPlaceholder: string;
  regionPlaceholder: string;
  defaultRegion: string;
  defaultAddressing: S3AddressingStyle;
  helperHint: string;
}

const S3_PROVIDER_PRESETS: S3ProviderPresetMeta[] = [
  {
    id: 'cloudflare-r2',
    pillLabel: 'Cloudflare R2（推荐）',
    displayName: 'Cloudflare R2',
    endpointLabel: 'R2 Account ID 或 Endpoint',
    endpointPlaceholder: '32 位 Account ID 或 https://<account-id>.r2.cloudflarestorage.com',
    regionPlaceholder: 'auto',
    defaultRegion: 'auto',
    defaultAddressing: 'auto',
    helperHint: '零出口流量费（含 10 GB 免费额度），填写 32 位 Account ID 或 R2 Endpoint URL 即可自动补全。',
  },
  {
    id: 'aliyun-oss',
    pillLabel: '阿里云 OSS',
    displayName: '阿里云 OSS',
    endpointLabel: 'OSS Endpoint 或存储桶域名',
    endpointPlaceholder: 'oss-cn-hangzhou.aliyuncs.com 或 bucket.oss-cn-hangzhou.aliyuncs.com',
    regionPlaceholder: '自动识别（如 oss-cn-hangzhou）',
    defaultRegion: '',
    defaultAddressing: 'virtual-hosted',
    helperHint: '支持直接粘贴地域 Endpoint 或存储桶外网域名，国内访问低延迟。',
  },
  {
    id: 'tencent-cos',
    pillLabel: '腾讯云 COS',
    displayName: '腾讯云 COS',
    endpointLabel: 'COS Endpoint 或存储桶域名',
    endpointPlaceholder: 'cos.ap-shanghai.myqcloud.com 或 bucket-125xxx.cos.ap-shanghai.myqcloud.com',
    regionPlaceholder: '自动识别（如 ap-shanghai）',
    defaultRegion: '',
    defaultAddressing: 'virtual-hosted',
    helperHint: '支持粘贴 COS 地域 Endpoint 或完整存储桶访问域名，系统会自动解析地域。',
  },
  {
    id: 'aws-s3',
    pillLabel: 'AWS S3',
    displayName: 'AWS S3',
    endpointLabel: 'S3 Endpoint',
    endpointPlaceholder: 's3.us-east-1.amazonaws.com',
    regionPlaceholder: 'us-east-1',
    defaultRegion: 'us-east-1',
    defaultAddressing: 'virtual-hosted',
    helperHint: '标准 Amazon S3，可在下方高级选项中指定 AWS Region（如 us-east-1 / ap-northeast-1）。',
  },
  {
    id: 'backblaze-b2',
    pillLabel: 'Backblaze B2',
    displayName: 'Backblaze B2',
    endpointLabel: 'B2 S3 Endpoint',
    endpointPlaceholder: 's3.us-west-004.backblazeb2.com',
    regionPlaceholder: '自动识别（如 us-west-004）',
    defaultRegion: '',
    defaultAddressing: 'path',
    helperHint: '请使用 B2 S3 兼容 Endpoint 及 Application Key（keyID 与 applicationKey）。',
  },
  {
    id: 'custom',
    pillLabel: '自定义 / MinIO',
    displayName: '自定义 / MinIO',
    endpointLabel: 'S3 兼容 Endpoint URL',
    endpointPlaceholder: 'https://s3.example.com 或 http://127.0.0.1:9000',
    regionPlaceholder: 'us-east-1',
    defaultRegion: 'us-east-1',
    defaultAddressing: 'path',
    helperHint: '兼容 MinIO、Ceph、Garage 等自建对象存储，可在高级选项中按需切换 Path / Virtual-Hosted 寻址风格。',
  },
];

const S3_ADDRESSING_OPTIONS: Array<{ id: S3AddressingStyle; label: string }> = [
  { id: 'auto', label: '自动' },
  { id: 'virtual-hosted', label: 'Virtual-Hosted' },
  { id: 'path', label: 'Path' },
];

const S3_ENCRYPTION_MODE_OPTIONS: Array<{
  id: S3EncryptionMode;
  label: string;
}> = [
  { id: 'standard', label: '标准同步（明文）' },
  { id: 'e2ee', label: '端到端加密（零知识 · 推荐）' },
];

type S3E2eeSetupIntent = 'create' | 'existing';
type S3E2eeCredentialKind = 'passphrase' | 'recovery';

interface S3FormState {
  provider: S3ProviderPreset;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  addressingStyle: S3AddressingStyle;
  autoSyncEnabled: boolean;
  encryptionMode: S3EncryptionMode;
  e2eeSetupIntent: S3E2eeSetupIntent;
  e2eeUnlockKind: S3E2eeCredentialKind;
  e2eePassphrase: string;
  e2eePassphraseConfirm: string;
  e2eeRecoveryKey: string;
  rememberDeviceKey: boolean;
}

function createEmptyS3FormState(
  provider: S3ProviderPreset = 'cloudflare-r2'
): S3FormState {
  const meta =
    S3_PROVIDER_PRESETS.find((item) => item.id === provider) ??
    S3_PROVIDER_PRESETS[0];
  return {
    provider: meta.id,
    endpoint: '',
    region: meta.defaultRegion,
    bucket: '',
    prefix: '',
    accessKeyId: '',
    secretAccessKey: '',
    addressingStyle: meta.defaultAddressing,
    autoSyncEnabled: true,
    encryptionMode: 'standard',
    e2eeSetupIntent: 'create',
    e2eeUnlockKind: 'passphrase',
    e2eePassphrase: '',
    e2eePassphraseConfirm: '',
    e2eeRecoveryKey: '',
    rememberDeviceKey: true,
  };
}

function getS3ProviderMeta(
  provider: S3ProviderPreset | string | undefined
): S3ProviderPresetMeta {
  return (
    S3_PROVIDER_PRESETS.find((item) => item.id === provider) ??
    S3_PROVIDER_PRESETS[S3_PROVIDER_PRESETS.length - 1]
  );
}

function normalizeS3LookupPath(path: string): string {
  const trimmed = path.trim();
  return trimmed.replace(/\/+$/, '') || trimmed;
}

function getS3StatusForPath(
  s3Statuses: Record<string, S3VaultRuntimeState> | undefined,
  path: string | null | undefined
): S3VaultRuntimeState | null {
  if (!s3Statuses || !path) return null;
  const trimmed = path.trim();
  const norm = normalizeS3LookupPath(trimmed);
  return s3Statuses[norm] ?? s3Statuses[trimmed] ?? null;
}

function normalizeS3ConfigView(raw: unknown): S3VaultConfigView | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (rec.configured === false) return null;
  const endpoint = typeof rec.endpoint === 'string' ? rec.endpoint : '';
  const bucket = typeof rec.bucket === 'string' ? rec.bucket : '';
  const accessKeyId = typeof rec.accessKeyId === 'string' ? rec.accessKeyId : '';
  if (!endpoint && !bucket && !accessKeyId) return null;
  return raw as S3VaultConfigView;
}

function extractBucketNames(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (
          item &&
          typeof item === 'object' &&
          'name' in item &&
          typeof (item as { name?: unknown }).name === 'string'
        ) {
          return (item as { name: string }).name.trim();
        }
        return '';
      })
      .filter(Boolean);
  }
  if (
    raw &&
    typeof raw === 'object' &&
    'buckets' in raw &&
    Array.isArray((raw as { buckets?: unknown }).buckets)
  ) {
    return extractBucketNames((raw as { buckets: unknown }).buckets);
  }
  return [];
}

function isS3EncryptionMode(value: unknown): value is S3EncryptionMode {
  return value === 'standard' || value === 'e2ee';
}

function extractS3ErrorInfo(err: unknown): { code: string; message: string } {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown; error?: unknown };
    const code = typeof rec.code === 'string' ? rec.code : '';
    const msg =
      typeof rec.message === 'string'
        ? rec.message
        : typeof rec.error === 'string'
          ? rec.error
          : err instanceof Error
            ? err.message
            : '';
    if (code || msg) {
      return { code, message: msg || code };
    }
  }
  return {
    code: '',
    message: formatErrorMessage(err),
  };
}

function extractSyncKeyPayload(raw: unknown): {
  syncKey: string;
  qrUri: string;
  encryptionMode?: S3EncryptionMode;
} {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { syncKey: '', qrUri: '' };
    const deepLinkMatch = /beread:\/\/[^\s]*?[?&]key=([^&#\s]+)/i.exec(trimmed);
    if (deepLinkMatch) {
      let key = deepLinkMatch[1];
      try {
        key = decodeURIComponent(key);
      } catch {
        // Keep raw key token if percent-decoding fails
      }
      const fullUriMatch = /beread:\/\/[^\s]+/i.exec(trimmed);
      const qrUri = fullUriMatch ? fullUriMatch[0] : `beread://sync?key=${key}`;
      const encryptionMode: S3EncryptionMode | undefined = /^bereadsync2:/i.test(
        key
      )
        ? 'e2ee'
        : /^bereadsync1:/i.test(key)
          ? 'standard'
          : undefined;
      return {
        syncKey: key,
        qrUri,
        ...(encryptionMode ? { encryptionMode } : {}),
      };
    }
    if (trimmed.startsWith('beread://')) {
      return { syncKey: trimmed, qrUri: trimmed };
    }
    const syncTokenMatch = /\b(bereadsync([12]):[A-Za-z0-9_+/=-]+)/i.exec(
      trimmed
    );
    if (syncTokenMatch) {
      const key = syncTokenMatch[1];
      const encryptionMode: S3EncryptionMode =
        syncTokenMatch[2] === '2' ? 'e2ee' : 'standard';
      return {
        syncKey: key,
        qrUri: `beread://sync?key=${key}`,
        encryptionMode,
      };
    }
    return { syncKey: trimmed, qrUri: `beread://sync?key=${trimmed}` };
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const key =
      typeof rec.syncKey === 'string'
        ? rec.syncKey.trim()
        : typeof rec.key === 'string'
          ? rec.key.trim()
          : '';
    if (key.startsWith('beread://')) {
      return extractSyncKeyPayload(key);
    }
    const uri =
      typeof rec.uri === 'string' && rec.uri.trim()
        ? rec.uri.trim()
        : key
          ? `beread://sync?key=${key}`
          : '';
    const encryptionMode: S3EncryptionMode | undefined = isS3EncryptionMode(
      rec.encryptionMode
    )
      ? rec.encryptionMode
      : /^bereadsync2:/i.test(key)
        ? 'e2ee'
        : /^bereadsync1:/i.test(key)
          ? 'standard'
          : undefined;
    return {
      syncKey: key,
      qrUri: uri,
      ...(encryptionMode ? { encryptionMode } : {}),
    };
  }
  return { syncKey: '', qrUri: '' };
}

function formatS3ProbeResult(probe: S3ConnectionProbeResult): {
  ok: boolean;
  message: string;
} {
  const rec = (probe ?? {}) as unknown as Record<string, unknown>;
  const ok = typeof rec.ok === 'boolean' ? rec.ok : true;
  if (!ok) {
    const errText =
      (typeof rec.error === 'string' && rec.error) ||
      (typeof rec.message === 'string' && rec.message) ||
      '连接测试未通过，请检查 Endpoint、密钥与存储桶权限';
    return { ok: false, message: errText };
  }
  const passphraseVerified =
    typeof rec.passphraseVerified === 'boolean' ? rec.passphraseVerified : null;
  if (passphraseVerified === false) {
    return {
      ok: false,
      message: '存储桶连接成功，但端到端加密密码或恢复密钥验证未通过',
    };
  }
  const remoteEncryption =
    rec.remoteEncryption === 'none' ||
    rec.remoteEncryption === 'standard-v1' ||
    rec.remoteEncryption === 'e2ee-v2'
      ? rec.remoteEncryption
      : undefined;
  const latency =
    typeof rec.latencyMs === 'number'
      ? rec.latencyMs
      : typeof rec.elapsedMs === 'number'
        ? rec.elapsedMs
        : typeof rec.durationMs === 'number'
          ? rec.durationMs
          : null;
  const remoteFileCount =
    typeof rec.remoteFileCount === 'number'
      ? rec.remoteFileCount
      : typeof rec.objectCount === 'number'
        ? rec.objectCount
        : typeof rec.fileCount === 'number'
          ? rec.fileCount
          : null;
  const hasExisting = Boolean(
    rec.hasExistingVault ??
      rec.hasRemoteManifest ??
      rec.hasExistingManifest ??
      rec.remoteVaultFound ??
      rec.existingVault
  );

  const parts: string[] = ['连接成功'];
  if (latency !== null && Number.isFinite(latency)) {
    parts.push(`延迟 ${Math.round(latency)} ms`);
  }
  if (remoteFileCount !== null && Number.isFinite(remoteFileCount)) {
    parts.push(`远端 ${remoteFileCount} 个文件`);
  }
  if (remoteEncryption === 'e2ee-v2') {
    parts.push('检测到远端端到端加密库');
    if (passphraseVerified === true) {
      parts.push('密钥验证通过');
    } else {
      parts.push('请输入加密密码或恢复密钥解锁');
    }
  } else if (remoteEncryption === 'standard-v1') {
    parts.push('检测到远端标准明文库，开启后将自动合并');
  } else if (hasExisting) {
    parts.push('检测到已有知识库记录，开启后将自动合并');
  } else if (remoteFileCount === 0) {
    parts.push('远端前缀为空，开启后将上传本地文档');
  } else if (typeof rec.message === 'string' && rec.message.trim()) {
    parts.push(rec.message.trim());
  }
  return { ok: true, message: parts.join(' · ') };
}

function isS3ProviderPreset(value: unknown): value is S3ProviderPreset {
  return (
    value === 'cloudflare-r2' ||
    value === 'aliyun-oss' ||
    value === 'tencent-cos' ||
    value === 'aws-s3' ||
    value === 'backblaze-b2' ||
    value === 'custom'
  );
}

function isS3AddressingStyle(value: unknown): value is S3AddressingStyle {
  return value === 'auto' || value === 'path' || value === 'virtual-hosted';
}

function extractParsedSmartPaste(parsed: S3ParsedPasteResult): {
  patch: Partial<S3FormState>;
  matchedLabels: string[];
  summary?: string;
} {
  const rec = (parsed ?? {}) as unknown as Record<string, unknown>;
  const src =
    rec.config && typeof rec.config === 'object'
      ? (rec.config as Record<string, unknown>)
      : rec;

  const patch: Partial<S3FormState> = {};
  const matchedLabels: string[] = [];

  if (isS3ProviderPreset(src.provider)) {
    patch.provider = src.provider;
    matchedLabels.push(getS3ProviderMeta(src.provider).displayName);
  }
  if (typeof src.endpoint === 'string' && src.endpoint.trim()) {
    patch.endpoint = src.endpoint.trim();
    matchedLabels.push('Endpoint');
  }
  if (typeof src.region === 'string' && src.region.trim()) {
    patch.region = src.region.trim();
  }
  if (typeof src.bucket === 'string' && src.bucket.trim()) {
    patch.bucket = src.bucket.trim();
    matchedLabels.push('Bucket');
  }
  if (typeof src.prefix === 'string' && src.prefix.trim()) {
    patch.prefix = src.prefix.trim();
  }
  if (typeof src.accessKeyId === 'string' && src.accessKeyId.trim()) {
    patch.accessKeyId = src.accessKeyId.trim();
    matchedLabels.push('Access Key');
  }
  if (typeof src.secretAccessKey === 'string' && src.secretAccessKey.trim()) {
    patch.secretAccessKey = src.secretAccessKey.trim();
    matchedLabels.push('Secret Key');
  }
  if (isS3AddressingStyle(src.addressingStyle)) {
    patch.addressingStyle = src.addressingStyle;
  }
  if (typeof src.autoSyncEnabled === 'boolean') {
    patch.autoSyncEnabled = src.autoSyncEnabled;
  }
  if (isS3EncryptionMode(src.encryptionMode)) {
    patch.encryptionMode = src.encryptionMode;
    if (src.encryptionMode === 'e2ee') {
      patch.e2eeSetupIntent = 'existing';
      matchedLabels.push('端到端加密');
    }
  }

  const summary =
    typeof rec.summary === 'string' && rec.summary.trim()
      ? rec.summary.trim()
      : undefined;
  return { patch, matchedLabels, summary };
}

const COLOR_OPTIONS: Array<{ id: ColorMode; label: string }> = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '亮' },
  { id: 'dark', label: '暗' },
];

const PAGE_WIDTH_OPTIONS: Array<{ id: PageWidth; label: string }> = [
  { id: 'standard', label: '820' },
  { id: 'wide', label: '1020' },
  { id: 'full', label: '全宽' },
];

interface BuiltinVendorMeta {
  id: BuiltinVendor;
  label: string;
  defaultBaseUrl: string;
  defaultModelPlaceholder: string;
  apiKeyPlaceholder: string;
  requiresApiKey: boolean;
}

const BUILTIN_VENDORS: ReadonlyArray<BuiltinVendorMeta> = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModelPlaceholder: '如 anthropic/claude-sonnet-4（可选）',
    apiKeyPlaceholder: 'sk-or-v1-...',
    requiresApiKey: true,
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModelPlaceholder: '如 qwen2.5:14b（留空自动选用首个本地模型）',
    apiKeyPlaceholder: '',
    requiresApiKey: false,
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModelPlaceholder: '如 claude-sonnet-4-20250514（可选）',
    apiKeyPlaceholder: 'sk-ant-...',
    requiresApiKey: true,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModelPlaceholder: '如 gpt-4.1（可选）',
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
  },
  {
    id: 'gemini',
    label: 'Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModelPlaceholder: '如 gemini-2.5-pro（可选）',
    apiKeyPlaceholder: 'AIza...',
    requiresApiKey: true,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModelPlaceholder: '如 deepseek-chat（可选）',
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
  },
  {
    id: 'custom_openai',
    label: '自定义 OpenAI 兼容接口',
    defaultBaseUrl: '',
    defaultModelPlaceholder: '如 deepseek-chat 或模型 ID（可选）',
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
  },
];

function getBuiltinVendorMeta(vendor: BuiltinVendor): BuiltinVendorMeta {
  return (
    BUILTIN_VENDORS.find((item) => item.id === vendor) ?? BUILTIN_VENDORS[0]
  );
}

function parseAcpArgsInput(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\' && !inSingle && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '"' || next === "'" || next === '\\' || /\s/.test(next)) {
        current += next;
        hasToken = true;
        i += 1;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

function formatAcpArgsForInput(args: string[]): string {
  return args
    .map((arg) => {
      if (!arg) return '""';
      if (/[\s"']/.test(arg)) {
        return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(' ');
}

function isCancelledPkceError(err: unknown): boolean {
  const msg = formatErrorMessage(err);
  return /CANCELLED|取消/i.test(msg);
}

function formatProviderUnavailableHint(providerId: AgentProviderId): string {
  if (providerId === 'builtin') {
    return '尚未配置内置助手模型服务（支持 OpenRouter 一键登录、本地 Ollama 或 API Key）';
  }
  if (providerId === 'custom_acp') {
    return '尚未配置自定义 ACP 助手的启动命令，或可执行文件不可用';
  }
  if (providerId === 'tivano') {
    return '未检测到可用的 Tivano（需要安装并更新 Tivano）';
  }
  return `未检测到 ${providerId} CLI，请确认已安装并加入 PATH`;
}

const PERMISSION_MODE_OPTIONS: Array<{
  id: AgentPermissionMode;
  label: string;
  menuLabel: string;
}> = [
  {
    id: 'full_access',
    label: '完全访问',
    menuLabel: '完全访问（允许外部目录与终端命令）',
  },
  {
    id: 'vault_only',
    label: '仅当前库',
    menuLabel: '仅当前库（仅读写当前库，禁用终端）',
  },
];

const ASSISTANT_LAYOUT_OPTIONS: Array<{
  id: AssistantLayoutMode;
  label: string;
}> = [
  { id: 'floating', label: '悬浮窗' },
  { id: 'sidebar', label: '右侧边栏' },
];

interface PanelOpacityControlProps {
  open: boolean;
}

const PanelOpacityControl = React.memo<PanelOpacityControlProps>(({ open }) => {
  const panelOpacity = useVaultStore((s) => s.panelOpacity);
  const [draftPanelOpacity, setDraftPanelOpacity] = useState<number>(panelOpacity);
  const draftPanelOpacityRef = useRef<number>(panelOpacity);
  const hasPendingOpacityCommitRef = useRef(false);
  const pendingPanelOpacityPreviewRef = useRef<number | null>(null);
  const panelOpacityPreviewRafRef = useRef<number | null>(null);

  const clearPanelOpacityPreview = useCallback(() => {
    if (panelOpacityPreviewRafRef.current !== null) {
      window.cancelAnimationFrame(panelOpacityPreviewRafRef.current);
      panelOpacityPreviewRafRef.current = null;
    }
    pendingPanelOpacityPreviewRef.current = null;
    document.documentElement.removeAttribute('data-panel-opacity-preview');
  }, []);

  const commitPanelOpacity = useCallback(() => {
    const next = draftPanelOpacityRef.current;
    const hasPendingCommit = hasPendingOpacityCommitRef.current;
    clearPanelOpacityPreview();
    if (!hasPendingCommit) return;

    hasPendingOpacityCommitRef.current = false;
    applyPanelOpacity(document.documentElement, next);
    const store = useVaultStore.getState();
    if (next !== store.panelOpacity) {
      store.setPanelOpacity(next);
    }
  }, [clearPanelOpacityPreview]);

  useEffect(() => {
    clearPanelOpacityPreview();
    draftPanelOpacityRef.current = panelOpacity;
    hasPendingOpacityCommitRef.current = false;
    setDraftPanelOpacity(panelOpacity);
  }, [panelOpacity, clearPanelOpacityPreview]);

  useEffect(() => {
    if (!open) {
      commitPanelOpacity();
    }
  }, [open, commitPanelOpacity]);

  useEffect(() => () => commitPanelOpacity(), [commitPanelOpacity]);

  const handlePanelOpacityChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextOpacity = clampPanelOpacity(Number(e.target.value));
    draftPanelOpacityRef.current = nextOpacity;
    hasPendingOpacityCommitRef.current = true;
    pendingPanelOpacityPreviewRef.current = nextOpacity;
    setDraftPanelOpacity(nextOpacity);
    document.documentElement.setAttribute('data-panel-opacity-preview', 'true');

    if (panelOpacityPreviewRafRef.current !== null) return;
    panelOpacityPreviewRafRef.current = window.requestAnimationFrame(() => {
      panelOpacityPreviewRafRef.current = null;
      const pendingOpacity = pendingPanelOpacityPreviewRef.current;
      if (pendingOpacity === null) return;
      pendingPanelOpacityPreviewRef.current = null;
      applyPanelOpacity(document.documentElement, pendingOpacity);
    });
  };

  const handleResetPanelOpacity = () => {
    clearPanelOpacityPreview();
    draftPanelOpacityRef.current = PANEL_OPACITY_DEFAULT;
    hasPendingOpacityCommitRef.current = false;
    setDraftPanelOpacity(PANEL_OPACITY_DEFAULT);
    applyPanelOpacity(document.documentElement, PANEL_OPACITY_DEFAULT);
    useVaultStore.getState().setPanelOpacity(PANEL_OPACITY_DEFAULT);
  };

  const isOffDefaultPanelOpacity =
    Math.abs(draftPanelOpacity - PANEL_OPACITY_DEFAULT) >= 0.005;
  const opacityPercent = Math.round(draftPanelOpacity * 100);
  const fillPercent =
    PANEL_OPACITY_MAX > PANEL_OPACITY_MIN
      ? ((draftPanelOpacity - PANEL_OPACITY_MIN) /
          (PANEL_OPACITY_MAX - PANEL_OPACITY_MIN)) *
        100
      : 0;

  return (
    <div className="beread-settings-range-wrap">
      {isOffDefaultPanelOpacity && (
        <button
          type="button"
          className="beread-settings-range-reset"
          title="恢复默认不透明度"
          aria-label="恢复默认窗口不透明度"
          onClick={handleResetPanelOpacity}
        >
          <ResetCounterClockwiseIcon size={12} />
        </button>
      )}
      <svg
        className="beread-settings-range-icon"
        width={12}
        height={12}
        viewBox="0 0 12 12"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="6"
          cy="6"
          r="4.5"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeDasharray="1.4 2.134"
        />
      </svg>
      <input
        type="range"
        className="beread-settings-range"
        min={PANEL_OPACITY_MIN}
        max={PANEL_OPACITY_MAX}
        step={0.01}
        value={draftPanelOpacity}
        style={{ '--fill': `${fillPercent}%` } as React.CSSProperties}
        aria-label="窗口不透明度"
        aria-valuetext={`${opacityPercent}%`}
        onChange={handlePanelOpacityChange}
        onPointerUp={commitPanelOpacity}
        onPointerCancel={commitPanelOpacity}
        onKeyUp={commitPanelOpacity}
        onBlur={commitPanelOpacity}
      />
      <svg
        className="beread-settings-range-icon"
        width={12}
        height={12}
        viewBox="0 0 12 12"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="6" cy="6" r="5" fill="currentColor" />
      </svg>
    </div>
  );
});
PanelOpacityControl.displayName = 'PanelOpacityControl';

export const SettingsView: React.FC<SettingsViewProps> = ({
  open,
  initialTab,
  enableDevDiagnostics = false,
  onClose,
}) => {
  const [devDiagnosticsUnlocked, setDevDiagnosticsUnlocked] = useState(false);
  const showDiagnosticsTab = Boolean(enableDevDiagnostics || devDiagnosticsUnlocked);
  const visibleNavTabs = useMemo(
    () => (showDiagnosticsTab ? [...NAV_TABS, DEV_DIAGNOSTICS_TAB] : NAV_TABS),
    [showDiagnosticsTab]
  );

  const [activeTab, setActiveTab] = useState<SettingsTab>(() =>
    resolveTab(initialTab, enableDevDiagnostics)
  );
  const [hoveredNavIndex, setHoveredNavIndex] = useState<number | null>(null);
  const navItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);
  const [assetManagerOpen, setAssetManagerOpen] = useState(false);
  const [vaultPopoverOpen, setVaultPopoverOpen] = useState(false);
  const vaultPopoverContainerRef = useRef<HTMLDivElement>(null);
  const vaultPopoverTriggerRef = useRef<HTMLButtonElement>(null);
  const [chatUsage, setChatUsage] = useState<StorageUsageInfo | null>(null);
  const [snapshotUsage, setSnapshotUsage] = useState<StorageUsageInfo | null>(null);
  const [confirmClearChat, setConfirmClearChat] = useState(false);
  const [confirmClearSnapshots, setConfirmClearSnapshots] = useState(false);
  const [isClearingChat, setIsClearingChat] = useState(false);
  const [isClearingSnapshots, setIsClearingSnapshots] = useState(false);
  const [storageFeedback, setStorageFeedback] = useState<string | null>(null);
  const [openAiMenu, setOpenAiMenu] = useState<{
    kind: AiMenuKind;
    x: number;
    y: number;
  } | null>(null);
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [aiProvidersConfig, setAiProvidersConfig] =
    useState<AiProvidersConfigView | null>(null);
  const [builtinVendor, setBuiltinVendor] = useState<BuiltinVendor>('openrouter');
  const [builtinBaseUrl, setBuiltinBaseUrl] = useState<string>(
    getBuiltinVendorMeta('openrouter').defaultBaseUrl
  );
  const [builtinDefaultModel, setBuiltinDefaultModel] = useState<string>('');
  const [builtinApiKeyDraft, setBuiltinApiKeyDraft] = useState<string>('');
  const [builtinClearApiKey, setBuiltinClearApiKey] = useState(false);
  const [showBuiltinApiKey, setShowBuiltinApiKey] = useState(false);
  const [showBuiltinBaseUrl, setShowBuiltinBaseUrl] = useState(false);
  const [showOpenRouterManualKey, setShowOpenRouterManualKey] = useState(false);
  const [isSavingBuiltin, setIsSavingBuiltin] = useState(false);
  const [isTestingBuiltin, setIsTestingBuiltin] = useState(false);
  const [isOpenRouterAuthorizing, setIsOpenRouterAuthorizing] = useState(false);
  const isOpenRouterAuthorizingRef = useRef(false);
  isOpenRouterAuthorizingRef.current = isOpenRouterAuthorizing;
  const [builtinFeedback, setBuiltinFeedback] = useState<{
    tone: 'ok' | 'info' | 'error';
    message: string;
  } | null>(null);
  const pkceAttemptSeqRef = useRef(0);
  const [customAcpCommand, setCustomAcpCommand] = useState<string>('');
  const [customAcpArgs, setCustomAcpArgs] = useState<string>('');
  const [customAcpDisplayLabel, setCustomAcpDisplayLabel] = useState<string>('');
  const [isSavingCustomAcp, setIsSavingCustomAcp] = useState(false);
  const [customAcpFeedback, setCustomAcpFeedback] = useState<{
    tone: 'ok' | 'info' | 'error';
    message: string;
  } | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const providerBtnRef = useRef<HTMLButtonElement>(null);
  const permissionBtnRef = useRef<HTMLButtonElement>(null);
  const detailScrollRef = useRef<HTMLDivElement>(null);

  const handleUnlockDiagnostics = useCallback(() => {
    setDevDiagnosticsUnlocked(true);
  }, []);

  // App keeps this mounted through the closing fade, so reopening within that
  // window must behave like a fresh open.
  useEffect(() => {
    if (open) {
      setActiveTab(resolveTab(initialTab, enableDevDiagnostics));
    } else {
      setHoveredNavIndex(null);
      setDevDiagnosticsUnlocked(false);
    }
  }, [open]);

  useEffect(() => {
    if (!showDiagnosticsTab && activeTab === 'diagnostics') {
      setActiveTab('appearance');
    }
  }, [showDiagnosticsTab, activeTab]);

  const hasVersionUpdateDot = useAppMetaStore((s) =>
    Boolean(s.updateState?.availableUpdate && s.updateState?.allowsAppUpdates)
  );

  const colorMode = useVaultStore((s) => s.colorMode);
  const pageWidth = useVaultStore((s) => s.pageWidth);
  const topBarAutoHide = useVaultStore((s) => s.topBarAutoHide);
  const sidebarWidth = useVaultStore((s) => s.sidebarWidth);
  const shortcutOverrides = useVaultStore((s) => s.shortcutOverrides);
  const setShortcutBinding = useVaultStore((s) => s.setShortcutBinding);
  const resetShortcutBinding = useVaultStore((s) => s.resetShortcutBinding);
  const resetAllShortcuts = useVaultStore((s) => s.resetAllShortcuts);

  const activeShortcutOverrides = useMemo<ShortcutOverrides>(
    () => shortcutOverrides ?? {},
    [shortcutOverrides]
  );
  const hasShortcutOverrides = Object.keys(activeShortcutOverrides).length > 0;

  const [recordingId, setRecordingId] = useState<CustomizableShortcutId | null>(null);
  const [shortcutNotice, setShortcutNotice] = useState<{
    tone: 'info' | 'hint';
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!open || activeTab !== 'shortcuts') {
      setRecordingId(null);
      setShortcutNotice(null);
    }
  }, [open, activeTab]);

  useEffect(() => {
    if (!open || activeTab !== 'shortcuts' || recordingId === null) {
      delete document.body.dataset.bereadShortcutRecording;
      return;
    }
    document.body.dataset.bereadShortcutRecording = 'true';
    return () => {
      delete document.body.dataset.bereadShortcutRecording;
    };
  }, [open, activeTab, recordingId]);

  const buildShortcutConflictNotice = useCallback(
    (
      targetId: CustomizableShortcutId,
      binding: string,
      conflicts: readonly ShortcutDefinition[],
      prefixVerb: '已绑定为' | '已恢复为'
    ): { tone: 'info'; message: string } | null => {
      const editorConflicts =
        targetId === 'toggleReadSource' && binding === 'Mod+KeyE'
          ? []
          : findEditorFormattingConflicts(binding);
      if (conflicts.length === 0 && editorConflicts.length === 0) {
        return null;
      }
      const segments: string[] = [];
      if (conflicts.length > 0) {
        segments.push(
          `原冲突项「${conflicts.map((c) => c.label).join('、')}」已自动设为未设置`
        );
      }
      if (editorConflicts.length > 0) {
        segments.push(
          `可视化编辑器内将优先执行此操作并覆盖「${editorConflicts
            .map((c) => c.label)
            .join('、')}」格式快捷键`
        );
      }
      return {
        tone: 'info',
        message: `${prefixVerb} ${formatShortcutForDisplay(binding)}，${segments.join(
          '；'
        )}`,
      };
    },
    []
  );

  useEffect(() => {
    if (!open || activeTab !== 'shortcuts' || recordingId === null) {
      return;
    }

    const handleShortcutRecordKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') {
        e.stopImmediatePropagation();
      }

      if (e.key === 'Escape') {
        setRecordingId(null);
        setShortcutNotice(null);
        return;
      }

      if (
        (e.key === 'Backspace' || e.key === 'Delete') &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        setShortcutBinding(recordingId, null);
        setRecordingId(null);
        setShortcutNotice(null);
        return;
      }

      const targetDef = getShortcutDefinition(recordingId);
      const res =
        targetDef.kind === 'family'
          ? keyboardEventToFamilyBinding(e)
          : keyboardEventToBinding(e);
      if (!res.ok) {
        if (res.reason === 'modifier-only') {
          return;
        }
        setShortcutNotice({
          tone: 'hint',
          message:
            targetDef.kind === 'family'
              ? '请按下 ⌘ / ⌃ / ⌥（可含 ⇧）加数字键 1–9，或按 Delete 留空、Esc 取消'
              : '请配合 ⌘ / ⌃ / ⌥ / ⇧ 组合键，或按 Delete 留空、Esc 取消',
        });
        return;
      }

      const conflicts = findConflictingShortcuts(
        recordingId,
        res.binding,
        activeShortcutOverrides
      );
      setShortcutBinding(recordingId, res.binding, { unbindConflicts: true });
      setRecordingId(null);
      setShortcutNotice(
        buildShortcutConflictNotice(
          recordingId,
          res.binding,
          conflicts,
          '已绑定为'
        )
      );
    };

    window.addEventListener('keydown', handleShortcutRecordKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleShortcutRecordKeyDown, true);
    };
  }, [
    open,
    activeTab,
    recordingId,
    activeShortcutOverrides,
    setShortcutBinding,
    buildShortcutConflictNotice,
  ]);

  const vaultPath = useVaultStore((s) => s.vaultPath);
  const storeVaultName = useVaultStore((s) => s.vaultName);
  const isIcloudDrive = useVaultStore((s) => s.isIcloudDrive);
  const gitStatus = useVaultStore((s) => s.gitStatus);
  const rawRecentPaths = useVaultStore((s) => s.recentPaths);
  const rawPinnedVaults = useVaultStore((s) => s.pinnedVaults);
  const vaultSummaries = useVaultStore((s) => s.vaultSummaries);
  const vaultSyncConfigs = useVaultStore((s) => s.vaultSyncConfigs);
  const getVaultSyncConfig = useVaultStore((s) => s.getVaultSyncConfig);
  const setVaultSyncMode = useVaultStore((s) => s.setVaultSyncMode);
  const s3Statuses = useVaultStore((s) => s.s3Statuses);
  const refreshS3VaultStatus = useVaultStore((s) => s.refreshS3VaultStatus);
  const syncVaultS3 = useVaultStore((s) => s.syncVaultS3);
  const disconnectVaultS3 = useVaultStore((s) => s.disconnectVaultS3);
  const switchVault = useVaultStore((s) => s.switchVault);
  const togglePinVault = useVaultStore((s) => s.togglePinVault);
  const removeRecentVault = useVaultStore((s) => s.removeRecentVault);
  const refreshVaultSummaries = useVaultStore((s) => s.refreshVaultSummaries);
  const addVaultFromPicker = useVaultStore((s) => s.addVaultFromPicker);
  const syncVaultGit = useVaultStore((s) => s.syncVaultGit);
  const syncGit = useVaultStore((s) => s.syncGit);
  const isSwitchingVault = useVaultStore((s) => s.isSwitchingVault);

  const providers = useAgentStore((s) => s.providers);
  const activeProvider = useAgentStore((s) => s.activeProvider);
  const permissionMode = useAgentStore((s) => s.permissionMode);
  const defaultAssistantLayout = useAgentStore((s) => s.defaultAssistantLayout);
  const isAgentStreaming = useAgentStore((s) => s.isStreaming);

  const applyAiProvidersConfig = useCallback(
    (
      cfg: AiProvidersConfigView,
      opts?: { preserveOpenRouterManual?: boolean }
    ) => {
      setAiProvidersConfig(cfg);
      const nextVendor = cfg.builtin.vendor;
      const meta = getBuiltinVendorMeta(nextVendor);
      const vendorStatus = cfg.builtin.vendors?.[nextVendor] ?? cfg.builtin;
      const nextBaseUrl = vendorStatus.baseUrl || meta.defaultBaseUrl;
      setBuiltinVendor(nextVendor);
      setBuiltinBaseUrl(nextBaseUrl);
      setBuiltinDefaultModel(vendorStatus.defaultModel || '');
      setBuiltinApiKeyDraft('');
      setBuiltinClearApiKey(false);
      setShowBuiltinApiKey(false);
      setShowBuiltinBaseUrl(
        nextVendor === 'custom_openai' ||
          nextVendor === 'ollama' ||
          Boolean(
            vendorStatus.baseUrl &&
              meta.defaultBaseUrl &&
              vendorStatus.baseUrl !== meta.defaultBaseUrl
          )
      );
      if (!opts?.preserveOpenRouterManual) {
        setShowOpenRouterManualKey(
          nextVendor === 'openrouter' && vendorStatus.authMethod === 'api_key'
        );
      }
      setCustomAcpCommand(cfg.customAcp.command ?? '');
      setCustomAcpArgs(formatAcpArgsForInput(cfg.customAcp.args ?? []));
      setCustomAcpDisplayLabel(cfg.customAcp.displayLabel ?? '');
    },
    []
  );

  const handleRefreshProviders = useCallback(async () => {
    setIsRefreshingProviders(true);
    try {
      await useAgentStore
        .getState()
        .refreshProviders({ persistPrefs: false, preserveSelection: true });
    } catch {
      // Non-fatal; preserve existing provider list on probe failure.
    } finally {
      if (isMountedRef.current) {
        setIsRefreshingProviders(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open || activeTab !== 'ai') return;
    let cancelled = false;
    void handleRefreshProviders();
    if (typeof bridge.getAiProvidersConfig === 'function') {
      void Promise.resolve(bridge.getAiProvidersConfig())
        .then((cfg) => {
          if (cancelled || !isMountedRef.current || !cfg) return;
          applyAiProvidersConfig(cfg);
        })
        .catch(() => {
          // Non-fatal; keep existing form state if config read fails.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, activeTab, handleRefreshProviders, applyAiProvidersConfig]);

  useEffect(() => {
    if (!open || activeTab !== 'ai' || isAgentStreaming) {
      setOpenAiMenu(null);
    }
    if (isAgentStreaming) {
      setConfirmClearSnapshots(false);
    }
  }, [open, activeTab, isAgentStreaming]);

  const recentPaths = rawRecentPaths ?? EMPTY_STRING_ARRAY;
  const pinnedVaults = rawPinnedVaults ?? EMPTY_STRING_ARRAY;

  const resolveSyncMode = useCallback(
    (path: string): VaultSyncMode =>
      !path
        ? 'local'
        : typeof getVaultSyncConfig === 'function'
          ? getVaultSyncConfig(path)?.mode ?? 'local'
          : vaultSyncConfigs?.[path]?.mode ?? 'local',
    [getVaultSyncConfig, vaultSyncConfigs]
  );

  const pinnedVaultJumpBinding = resolveShortcut(
    'pinnedVaultJump',
    activeShortcutOverrides
  );
  const pinnedVaultJumpPrefix = formatFamilyModifierPrefix(pinnedVaultJumpBinding);
  const pinnedVaultJumpDisplay = pinnedVaultJumpBinding
    ? formatShortcutForDisplay(pinnedVaultJumpBinding)
    : null;

  const knownVaultItems = useMemo(() => {
    const pinnedOrder = new Map<string, number>();
    const ordered: string[] = [];
    const seen = new Set<string>();
    let pinRank = 0;

    for (const p of pinnedVaults) {
      if (p && !seen.has(p)) {
        pinRank += 1;
        pinnedOrder.set(p, pinRank);
        seen.add(p);
        ordered.push(p);
      }
    }
    if (vaultPath && !seen.has(vaultPath)) {
      seen.add(vaultPath);
      ordered.push(vaultPath);
    }
    for (const p of recentPaths) {
      if (p && !seen.has(p)) {
        seen.add(p);
        ordered.push(p);
      }
    }

    return ordered.map((path) => {
      const isActive = path === vaultPath;
      const summary = vaultSummaries?.[path];
      const name =
        (isActive ? storeVaultName : summary?.name) || getVaultDisplayName(path);
      const itemGitStatus = isActive
        ? gitStatus ?? summary?.gitStatus ?? null
        : summary?.gitStatus ?? null;
      const pinIndex = pinnedOrder.get(path) ?? null;
      const pinShortcut =
        pinIndex !== null && pinIndex <= 9 && pinnedVaultJumpPrefix
          ? `${pinnedVaultJumpPrefix}${pinIndex}`
          : null;
      return {
        path,
        name,
        condensedPath: condenseVaultPath(path),
        isActive,
        isCurrent: isActive,
        isPinned: pinIndex !== null,
        pinIndex,
        pinShortcut,
        isIcloud: isActive ? isIcloudDrive : Boolean(summary?.isIcloudDrive),
        exists: summary ? summary.exists !== false : true,
        syncMode: resolveSyncMode(path),
        gitStatus: itemGitStatus,
      };
    });
  }, [
    pinnedVaults,
    vaultPath,
    recentPaths,
    vaultSummaries,
    storeVaultName,
    resolveSyncMode,
    gitStatus,
    isIcloudDrive,
    pinnedVaultJumpPrefix,
  ]);

  useEffect(() => {
    if (!open || activeTab !== 'vault') {
      setVaultPopoverOpen(false);
    }
  }, [open, activeTab]);

  useEffect(() => {
    if (!vaultPopoverOpen) return;

    const handleOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (vaultPopoverContainerRef.current?.contains(target)) return;
      setVaultPopoverOpen(false);
    };

    const handleEscapeKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') {
          e.stopImmediatePropagation();
        }
        setVaultPopoverOpen(false);
        vaultPopoverTriggerRef.current?.focus();
      }
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleEscapeKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleEscapeKeyDown, true);
    };
  }, [vaultPopoverOpen]);

  const [selectedVaultPath, setSelectedVaultPath] = useState<string>(vaultPath);
  const [inspectedGitStatus, setInspectedGitStatus] = useState<GitStatusInfo | null>(
    null
  );
  const [isLoadingSelectedGit, setIsLoadingSelectedGit] = useState(false);

  // S3 Sync panel state (per selected vault)
  const [s3Config, setS3Config] = useState<S3VaultConfigView | null>(null);
  const [isLoadingS3Config, setIsLoadingS3Config] = useState(false);
  const [isEditingS3, setIsEditingS3] = useState(false);
  const [s3Form, setS3Form] = useState<S3FormState>(() => createEmptyS3FormState());
  const [showS3Secret, setShowS3Secret] = useState(false);
  const [showE2eeSecret, setShowE2eeSecret] = useState(false);
  const [showS3Advanced, setShowS3Advanced] = useState(false);
  const [showQuickPasteBox, setShowQuickPasteBox] = useState(false);
  const [quickPasteDraft, setQuickPasteDraft] = useState('');
  const [s3PasteFeedback, setS3PasteFeedback] = useState<{
    tone: 'ok' | 'info' | 'error';
    message: string;
  } | null>(null);
  const [discoveredBuckets, setDiscoveredBuckets] = useState<string[]>([]);
  const [isListingBuckets, setIsListingBuckets] = useState(false);
  const [bucketDiscoveryFeedback, setBucketDiscoveryFeedback] = useState<string | null>(
    null
  );
  const [isTestingS3, setIsTestingS3] = useState(false);
  const [s3TestFeedback, setS3TestFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [isSavingS3, setIsSavingS3] = useState(false);
  const [s3FormError, setS3FormError] = useState<string | null>(null);
  const [confirmExistingRemoteMsg, setConfirmExistingRemoteMsg] = useState<string | null>(
    null
  );
  const [s3ActionError, setS3ActionError] = useState<string | null>(null);
  const [s3ActionSuccess, setS3ActionSuccess] = useState<string | null>(null);
  const [isUpdatingS3AutoSync, setIsUpdatingS3AutoSync] = useState(false);
  const [isTriggeringS3Sync, setIsTriggeringS3Sync] = useState(false);
  const [confirmDisconnectS3, setConfirmDisconnectS3] = useState(false);
  const [isDisconnectingS3, setIsDisconnectingS3] = useState(false);
  const [confirmCleanupLegacyPlaintext, setConfirmCleanupLegacyPlaintext] =
    useState(false);
  const [isCleaningLegacyPlaintext, setIsCleaningLegacyPlaintext] =
    useState(false);
  const [showPairingPanel, setShowPairingPanel] = useState(false);
  const [isLoadingPairingKey, setIsLoadingPairingKey] = useState(false);
  const [pairingPayload, setPairingPayload] = useState<{
    syncKey: string;
    qrUri: string;
    encryptionMode?: S3EncryptionMode;
  } | null>(null);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [copiedPairingKey, setCopiedPairingKey] = useState(false);
  const copiedPairingTimerRef = useRef<number | null>(null);

  // One-time recovery key backup banner (kept in memory until explicitly dismissed)
  const [pendingRecoveryKeyByVault, setPendingRecoveryKeyByVault] = useState<
    Record<string, string>
  >({});
  const [copiedRecoveryKey, setCopiedRecoveryKey] = useState(false);
  const copiedRecoveryTimerRef = useRef<number | null>(null);

  // Connected E2EE inline unlock bar state
  const unlockPassphraseInputRef = useRef<HTMLInputElement>(null);
  const [unlockKind, setUnlockKind] = useState<S3E2eeCredentialKind>('passphrase');
  const [unlockPassphrase, setUnlockPassphrase] = useState('');
  const [unlockRecoveryKey, setUnlockRecoveryKey] = useState('');
  const [unlockRememberDevice, setUnlockRememberDevice] = useState(true);
  const [showUnlockSecret, setShowUnlockSecret] = useState(false);
  const [isUnlockingE2ee, setIsUnlockingE2ee] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [isLockingE2ee, setIsLockingE2ee] = useState(false);

  // Connected E2EE inline passphrase change drawer state
  const [showChangePassphrasePanel, setShowChangePassphrasePanel] = useState(false);
  const [changeVerifyKind, setChangeVerifyKind] =
    useState<S3E2eeCredentialKind>('passphrase');
  const [changeCurrentPassphrase, setChangeCurrentPassphrase] = useState('');
  const [changeRecoveryKey, setChangeRecoveryKey] = useState('');
  const [changeNewPassphrase, setChangeNewPassphrase] = useState('');
  const [changeNewPassphraseConfirm, setChangeNewPassphraseConfirm] = useState('');
  const [showChangeSecret, setShowChangeSecret] = useState(false);
  const [isChangingPassphrase, setIsChangingPassphrase] = useState(false);
  const [changePassphraseError, setChangePassphraseError] = useState<string | null>(
    null
  );

  // Connected Standard -> E2EE inline migration drawer state
  const [showMigrateE2eePanel, setShowMigrateE2eePanel] = useState(false);
  const [migratePassphrase, setMigratePassphrase] = useState('');
  const [migratePassphraseConfirm, setMigratePassphraseConfirm] = useState('');
  const [migrateRememberDevice, setMigrateRememberDevice] = useState(true);
  const [showMigrateSecret, setShowMigrateSecret] = useState(false);
  const [isMigratingE2ee, setIsMigratingE2ee] = useState(false);
  const [migrateE2eeError, setMigrateE2eeError] = useState<string | null>(null);

  useEffect(() => {
    const stillKnown =
      selectedVaultPath &&
      knownVaultItems.some((item) => item.path === selectedVaultPath);
    if (!stillKnown) {
      setSelectedVaultPath(vaultPath || knownVaultItems[0]?.path || '');
    }
  }, [vaultPath, knownVaultItems, selectedVaultPath]);

  const prevVaultPathRef = useRef(vaultPath);
  useEffect(() => {
    if (vaultPath && vaultPath !== prevVaultPathRef.current) {
      setSelectedVaultPath(vaultPath);
      setVaultPopoverOpen(false);
    }
    prevVaultPathRef.current = vaultPath;
  }, [vaultPath]);

  useEffect(() => {
    if (!open || recordingId !== null || !pinnedVaultJumpBinding) return;

    const handlePinnedVaultShortcut = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      const digit = matchesIndexedFamilyShortcut(e, pinnedVaultJumpBinding);
      if (digit === null) return;
      const targetPath = pinnedVaults[digit - 1];
      if (!targetPath) return;
      e.preventDefault();
      setVaultPopoverOpen(false);
      setSelectedVaultPath(targetPath);
      void switchVault(targetPath);
    };

    window.addEventListener('keydown', handlePinnedVaultShortcut);
    return () => {
      window.removeEventListener('keydown', handlePinnedVaultShortcut);
    };
  }, [
    open,
    recordingId,
    pinnedVaultJumpBinding,
    pinnedVaults,
    switchVault,
  ]);

  const effectiveSelectedVaultPath = selectedVaultPath || vaultPath || '';
  const selectedVaultItem = useMemo(
    () =>
      knownVaultItems.find((item) => item.path === effectiveSelectedVaultPath) ?? null,
    [knownVaultItems, effectiveSelectedVaultPath]
  );

  const selectedSyncMode = resolveSyncMode(effectiveSelectedVaultPath);

  useEffect(() => {
    if (!open || activeTab !== 'vault') return;
    void refreshVaultSummaries?.();
  }, [open, activeTab, refreshVaultSummaries]);

  useEffect(() => {
    if (!open || activeTab !== 'vault' || !effectiveSelectedVaultPath) {
      setInspectedGitStatus(null);
      setIsLoadingSelectedGit(false);
      return;
    }
    if (effectiveSelectedVaultPath === vaultPath) {
      setInspectedGitStatus(gitStatus);
      setIsLoadingSelectedGit(false);
      return;
    }
    if (selectedSyncMode !== 'git') {
      setInspectedGitStatus(
        vaultSummaries?.[effectiveSelectedVaultPath]?.gitStatus ?? null
      );
      setIsLoadingSelectedGit(false);
      return;
    }

    let cancelled = false;
    setIsLoadingSelectedGit(true);
    void bridge
      .gitStatus(effectiveSelectedVaultPath)
      .then((status) => {
        if (!cancelled) setInspectedGitStatus(status);
      })
      .catch(() => {
        if (!cancelled) setInspectedGitStatus(null);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingSelectedGit(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    open,
    activeTab,
    effectiveSelectedVaultPath,
    vaultPath,
    gitStatus,
    selectedSyncMode,
    vaultSummaries,
  ]);

  const selectedGitStatus: GitStatusInfo | null =
    effectiveSelectedVaultPath === vaultPath ? gitStatus : inspectedGitStatus;

  const selectedS3Status: S3VaultRuntimeState | null = useMemo(
    () => getS3StatusForPath(s3Statuses, effectiveSelectedVaultPath),
    [s3Statuses, effectiveSelectedVaultPath]
  );

  // Reset transient S3 UI states whenever the selected vault or sync mode changes
  useEffect(() => {
    setIsEditingS3(false);
    setShowS3Secret(false);
    setShowE2eeSecret(false);
    setShowS3Advanced(false);
    setShowQuickPasteBox(false);
    setQuickPasteDraft('');
    setS3PasteFeedback(null);
    setDiscoveredBuckets([]);
    setBucketDiscoveryFeedback(null);
    setS3TestFeedback(null);
    setS3FormError(null);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    setConfirmDisconnectS3(false);
    setConfirmCleanupLegacyPlaintext(false);
    setShowPairingPanel(false);
    setPairingPayload(null);
    setPairingError(null);
    setCopiedPairingKey(false);
    setCopiedRecoveryKey(false);
    setUnlockKind('passphrase');
    setUnlockPassphrase('');
    setUnlockRecoveryKey('');
    setUnlockRememberDevice(true);
    setShowUnlockSecret(false);
    setUnlockError(null);
    setShowChangePassphrasePanel(false);
    setChangeVerifyKind('passphrase');
    setChangeCurrentPassphrase('');
    setChangeRecoveryKey('');
    setChangeNewPassphrase('');
    setChangeNewPassphraseConfirm('');
    setShowChangeSecret(false);
    setChangePassphraseError(null);
    setShowMigrateE2eePanel(false);
    setMigratePassphrase('');
    setMigratePassphraseConfirm('');
    setMigrateRememberDevice(true);
    setShowMigrateSecret(false);
    setMigrateE2eeError(null);
  }, [effectiveSelectedVaultPath, selectedSyncMode]);

  const latestSelectedVaultPathRef = useRef(effectiveSelectedVaultPath);
  latestSelectedVaultPathRef.current = effectiveSelectedVaultPath;
  const s3ConfigRef = useRef<S3VaultConfigView | null>(s3Config);
  s3ConfigRef.current = s3Config;

  // Scrub typed passphrase inputs when settings sheet closes (keep unacknowledged recovery keys)
  useEffect(() => {
    if (open) return;
    setShowS3Secret(false);
    setShowE2eeSecret(false);
    setShowUnlockSecret(false);
    setShowChangeSecret(false);
    setShowMigrateSecret(false);
    setShowBuiltinApiKey(false);
    setBuiltinApiKeyDraft('');
    setBuiltinClearApiKey(false);
    setBuiltinFeedback(null);
    setCustomAcpFeedback(null);
    if (isOpenRouterAuthorizingRef.current) {
      pkceAttemptSeqRef.current += 1;
      setIsOpenRouterAuthorizing(false);
      if (typeof bridge.cancelOpenRouterPkceLogin === 'function') {
        void Promise.resolve(bridge.cancelOpenRouterPkceLogin()).catch(() => undefined);
      }
    }
    setUnlockPassphrase('');
    setUnlockRecoveryKey('');
    setChangeCurrentPassphrase('');
    setChangeRecoveryKey('');
    setChangeNewPassphrase('');
    setChangeNewPassphraseConfirm('');
    setMigratePassphrase('');
    setMigratePassphraseConfirm('');
    setS3Form((prev) =>
      prev.e2eePassphrase || prev.e2eePassphraseConfirm || prev.e2eeRecoveryKey
        ? {
            ...prev,
            e2eePassphrase: '',
            e2eePassphraseConfirm: '',
            e2eeRecoveryKey: '',
          }
        : prev
    );
  }, [open]);

  useEffect(() => {
    return () => {
      if (copiedPairingTimerRef.current !== null) {
        window.clearTimeout(copiedPairingTimerRef.current);
      }
      if (copiedRecoveryTimerRef.current !== null) {
        window.clearTimeout(copiedRecoveryTimerRef.current);
      }
    };
  }, []);

  // Sync runtime lock transition (e.g. E2EE_KEY_LOCKED caught during syncVaultS3) into s3Config
  const prevStoreLockSnapshotRef = useRef<{
    path: string;
    e2eeUnlocked: boolean | undefined;
  }>({ path: '', e2eeUnlocked: undefined });
  useEffect(() => {
    const prev = prevStoreLockSnapshotRef.current;
    const nextUnlocked = selectedS3Status?.e2eeUnlocked;
    prevStoreLockSnapshotRef.current = {
      path: effectiveSelectedVaultPath,
      e2eeUnlocked: nextUnlocked,
    };
    if (
      prev.path === effectiveSelectedVaultPath &&
      prev.e2eeUnlocked !== false &&
      selectedS3Status?.encryptionMode === 'e2ee' &&
      nextUnlocked === false
    ) {
      setS3Config((cfg) =>
        cfg && cfg.e2eeUnlocked !== false
          ? { ...cfg, encryptionMode: 'e2ee', e2eeUnlocked: false }
          : cfg
      );
    }
  }, [
    effectiveSelectedVaultPath,
    selectedS3Status?.encryptionMode,
    selectedS3Status?.e2eeUnlocked,
  ]);

  // Reload saved S3 config when store encryptionMode or prefix changes in the background (e.g. migration auto-follow)
  const prevS3StatusMetaRef = useRef<{
    path: string;
    configured: boolean;
    encryptionMode: S3EncryptionMode | undefined;
    prefix: string | undefined;
  }>({
    path: '',
    configured: false,
    encryptionMode: undefined,
    prefix: undefined,
  });

  useEffect(() => {
    const nextConfigured = Boolean(selectedS3Status?.configured);
    const nextMode = selectedS3Status?.encryptionMode;
    const nextPrefix = selectedS3Status?.prefix;
    const prev = prevS3StatusMetaRef.current;
    prevS3StatusMetaRef.current = {
      path: effectiveSelectedVaultPath,
      configured: nextConfigured,
      encryptionMode: nextMode,
      prefix: nextPrefix,
    };

    if (
      !open ||
      activeTab !== 'vault' ||
      !effectiveSelectedVaultPath ||
      selectedSyncMode !== 's3' ||
      isEditingS3 ||
      !nextConfigured
    ) {
      return;
    }

    const sameVault = prev.path === effectiveSelectedVaultPath;
    const metaChanged =
      sameVault &&
      (prev.encryptionMode !== nextMode || prev.prefix !== nextPrefix);
    if (!metaChanged) return;

    const currentCfg = s3ConfigRef.current;
    if (!currentCfg && !prev.configured) return;
    if (currentCfg) {
      const cfgMode: S3EncryptionMode =
        currentCfg.encryptionMode === 'e2ee' ? 'e2ee' : 'standard';
      const cfgPrefix = (currentCfg.prefix ?? '').trim();
      const targetMode: S3EncryptionMode =
        nextMode === 'e2ee' ? 'e2ee' : 'standard';
      const targetPrefix = (nextPrefix ?? '').trim();
      if (cfgMode === targetMode && cfgPrefix === targetPrefix) {
        return;
      }
    }

    let cancelled = false;
    const targetPath = effectiveSelectedVaultPath;
    void Promise.resolve(bridge.s3GetVaultConfig?.(targetPath))
      .then((rawCfg) => {
        if (cancelled || latestSelectedVaultPathRef.current !== targetPath) return;
        const normalized = normalizeS3ConfigView(rawCfg);
        if (!normalized) return;
        setS3Config(normalized);
        const mode: S3EncryptionMode =
          normalized.encryptionMode === 'e2ee' ? 'e2ee' : 'standard';
        setS3Form({
          provider: isS3ProviderPreset(normalized.provider)
            ? normalized.provider
            : 'custom',
          endpoint: normalized.endpoint ?? '',
          region: normalized.region ?? '',
          bucket: normalized.bucket ?? '',
          prefix: normalized.prefix ?? '',
          accessKeyId: normalized.accessKeyId ?? '',
          secretAccessKey: '',
          addressingStyle: isS3AddressingStyle(normalized.addressingStyle)
            ? normalized.addressingStyle
            : 'auto',
          autoSyncEnabled: normalized.autoSyncEnabled ?? true,
          encryptionMode: mode,
          e2eeSetupIntent: mode === 'e2ee' ? 'existing' : 'create',
          e2eeUnlockKind: 'passphrase',
          e2eePassphrase: '',
          e2eePassphraseConfirm: '',
          e2eeRecoveryKey: '',
          rememberDeviceKey: normalized.rememberDeviceKey ?? true,
        });
        setUnlockRememberDevice(normalized.rememberDeviceKey ?? true);
      })
      .catch(() => {
        // Keep current s3Config if background refresh fails
      });

    return () => {
      cancelled = true;
    };
  }, [
    open,
    activeTab,
    effectiveSelectedVaultPath,
    selectedSyncMode,
    isEditingS3,
    selectedS3Status?.configured,
    selectedS3Status?.encryptionMode,
    selectedS3Status?.prefix,
  ]);

  // Load saved S3 config & live status whenever S3 mode is active for the selected vault
  useEffect(() => {
    if (
      !open ||
      activeTab !== 'vault' ||
      !effectiveSelectedVaultPath ||
      selectedSyncMode !== 's3'
    ) {
      setIsLoadingS3Config(false);
      return;
    }

    let cancelled = false;
    setIsLoadingS3Config(true);
    setS3ActionError(null);
    void refreshS3VaultStatus?.(effectiveSelectedVaultPath);

    void Promise.resolve(bridge.s3GetVaultConfig?.(effectiveSelectedVaultPath))
      .then((rawCfg) => {
        if (cancelled) return;
        const normalized = normalizeS3ConfigView(rawCfg);
        setS3Config(normalized);
        if (normalized) {
          const mode: S3EncryptionMode =
            normalized.encryptionMode === 'e2ee' ? 'e2ee' : 'standard';
          setS3Form({
            provider: isS3ProviderPreset(normalized.provider)
              ? normalized.provider
              : 'custom',
            endpoint: normalized.endpoint ?? '',
            region: normalized.region ?? '',
            bucket: normalized.bucket ?? '',
            prefix: normalized.prefix ?? '',
            accessKeyId: normalized.accessKeyId ?? '',
            secretAccessKey: '',
            addressingStyle: isS3AddressingStyle(normalized.addressingStyle)
              ? normalized.addressingStyle
              : 'auto',
            autoSyncEnabled: normalized.autoSyncEnabled ?? true,
            encryptionMode: mode,
            e2eeSetupIntent: mode === 'e2ee' ? 'existing' : 'create',
            e2eeUnlockKind: 'passphrase',
            e2eePassphrase: '',
            e2eePassphraseConfirm: '',
            e2eeRecoveryKey: '',
            rememberDeviceKey: normalized.rememberDeviceKey ?? true,
          });
          setUnlockRememberDevice(normalized.rememberDeviceKey ?? true);
          if (
            typeof normalized.generatedRecoveryKey === 'string' &&
            normalized.generatedRecoveryKey.trim()
          ) {
            const normKey = normalizeS3LookupPath(effectiveSelectedVaultPath);
            const recovery = normalized.generatedRecoveryKey.trim();
            setPendingRecoveryKeyByVault((prev) => ({
              ...prev,
              [normKey]: recovery,
            }));
          }
        } else {
          setS3Form(createEmptyS3FormState());
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setS3Config(null);
        setS3Form(createEmptyS3FormState());
        setS3FormError(`读取 S3 配置失败：${formatErrorMessage(err)}`);
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingS3Config(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    open,
    activeTab,
    effectiveSelectedVaultPath,
    selectedSyncMode,
    refreshS3VaultStatus,
  ]);

  useEffect(() => {
    setSyncFeedback(null);
  }, [
    effectiveSelectedVaultPath,
    selectedSyncMode,
    selectedGitStatus?.isRepo,
    selectedGitStatus?.branch,
    selectedGitStatus?.dirtyCount,
    selectedGitStatus?.ahead,
    selectedGitStatus?.behind,
  ]);

  useEffect(() => {
    if (!open || activeTab !== 'ai') {
      setConfirmClearChat(false);
      setConfirmClearSnapshots(false);
      return;
    }
    if (!vaultPath) {
      setChatUsage(null);
      setSnapshotUsage(null);
      return;
    }

    let cancelled = false;
    setStorageFeedback(null);
    void Promise.all([
      bridge.getChatHistoryStorageUsage(vaultPath),
      bridge.getSnapshotStorageUsage(vaultPath),
    ])
      .then(([chatInfo, snapInfo]) => {
        if (cancelled) return;
        setChatUsage(chatInfo);
        setSnapshotUsage(snapInfo);
      })
      .catch((err) => {
        if (!cancelled) {
          setStorageFeedback(`读取存储占用失败：${formatErrorMessage(err)}`);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, activeTab, vaultPath]);

  const runStorageClear = async (
    busy: boolean,
    setBusy: (v: boolean) => void,
    setUsage: (v: StorageUsageInfo) => void,
    setConfirm: (v: boolean) => void,
    errorPrefix: string,
    task: () => Promise<StorageUsageInfo>
  ) => {
    if (!vaultPath || busy) return;
    setBusy(true);
    setStorageFeedback(null);
    try {
      setUsage(await task());
      setConfirm(false);
    } catch (err) {
      setStorageFeedback(`${errorPrefix}：${formatErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const activeVaultSyncMode = resolveSyncMode(vaultPath);
  const activeS3Status = useMemo(
    () => getS3StatusForPath(s3Statuses, vaultPath),
    [s3Statuses, vaultPath]
  );

  // Keep active vault S3 status fresh for the left-sidebar footer whenever settings opens
  useEffect(() => {
    if (!open || !vaultPath || activeVaultSyncMode !== 's3') return;
    void refreshS3VaultStatus?.(vaultPath);
  }, [open, vaultPath, activeVaultSyncMode, refreshS3VaultStatus]);

  const isActiveVaultE2eeLocked =
    activeS3Status?.encryptionMode === 'e2ee' &&
    activeS3Status?.e2eeUnlocked === false;

  const vaultBasename = vaultPath ? getVaultDisplayName(vaultPath, '') : '';
  const footerText = (() => {
    if (!vaultBasename) return '本地 .md · 原文件直读';
    if (activeVaultSyncMode === 's3') {
      if (activeS3Status?.phase === 'syncing') {
        return `${vaultBasename} · S3 同步中…`;
      }
      if (isActiveVaultE2eeLocked) {
        return `${vaultBasename} · S3 待解锁`;
      }
      if (activeS3Status?.phase === 'error') {
        return `${vaultBasename} · S3 同步异常`;
      }
      if (
        activeS3Status?.configured ||
        activeS3Status?.phase === 'synced' ||
        activeS3Status?.phase === 'idle'
      ) {
        return `${vaultBasename} · S3 已连接`;
      }
      return `${vaultBasename} · S3 待配置`;
    }
    return `${vaultBasename} · ${isIcloudDrive ? 'iCloud .md' : '本地 .md'}`;
  })();
  const footerDotClass = (() => {
    if (!vaultPath) return 'is-idle';
    if (activeVaultSyncMode === 's3') {
      if (activeS3Status?.phase === 'error') return 'is-error';
      if (isActiveVaultE2eeLocked) return 'is-warning';
      if (activeS3Status?.phase === 'syncing') return 'is-syncing';
      if (
        activeS3Status?.configured ||
        activeS3Status?.phase === 'synced' ||
        activeS3Status?.phase === 'idle'
      ) {
        return 'is-ok';
      }
      return 'is-idle';
    }
    return gitStatus?.isRepo && !isGitStatusClean(gitStatus)
      ? 'is-warning'
      : 'is-ok';
  })();

  const handleNavMove = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!Number.isFinite(e.clientY)) return;
      const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
      const totalHeight =
        visibleNavTabs.length * SETTINGS_NAV_PITCH - SETTINGS_NAV_ROW_GAP;
      if (!Number.isFinite(y) || y < 0 || y > totalHeight) {
        setHoveredNavIndex(null);
        return;
      }
      setHoveredNavIndex(
        Math.min(
          Math.max(0, Math.floor(y / SETTINGS_NAV_PITCH)),
          visibleNavTabs.length - 1
        )
      );
    },
    [visibleNavTabs.length]
  );

  const clearHoveredNav = useCallback(() => setHoveredNavIndex(null), []);

  const handleNavKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      const currentIndex = visibleNavTabs.findIndex((tab) => tab.id === activeTab);
      if (currentIndex === -1) return;

      const count = visibleNavTabs.length;
      const nextIndex =
        e.key === 'ArrowDown'
          ? (currentIndex + 1) % count
          : e.key === 'ArrowUp'
            ? (currentIndex - 1 + count) % count
            : e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? count - 1
                : null;
      if (nextIndex === null) return;

      e.preventDefault();
      setActiveTab(visibleNavTabs[nextIndex].id);
      navItemRefs.current[nextIndex]?.focus();
    },
    [activeTab, visibleNavTabs]
  );

  const gitStatusDesc = (() => {
    if (!effectiveSelectedVaultPath) return '请先选择或添加一个 Vault';
    if (isLoadingSelectedGit) return '正在检测 Git 仓库状态…';
    if (!selectedGitStatus?.isRepo) return '该目录不是 Git 仓库';
    if (syncFeedback) return syncFeedback;
    const parts: string[] = [];
    if (selectedGitStatus.dirtyCount > 0) {
      parts.push(`${selectedGitStatus.dirtyCount} 处未提交变更`);
    }
    if (selectedGitStatus.ahead > 0) {
      parts.push(`领先远端 ${selectedGitStatus.ahead} 个提交`);
    }
    if (selectedGitStatus.behind > 0) {
      parts.push(`落后远端 ${selectedGitStatus.behind} 个提交`);
    }
    return parts.length > 0 ? parts.join(' · ') : '工作区干净 · 与远端同步';
  })();

  const isGitSyncError = Boolean(syncFeedback && syncFeedback.startsWith('同步失败'));

  const selectedExternalCloudLabel = selectedVaultItem
    ? detectExternalCloudDriveLabel(
        selectedVaultItem.path,
        selectedVaultItem.isIcloud
      )
    : null;

  const handleAddVault = async () => {
    setVaultPopoverOpen(false);
    if (typeof addVaultFromPicker !== 'function') return;
    const addedPath = await addVaultFromPicker({ switchTo: false });
    if (addedPath) {
      setSelectedVaultPath(addedPath);
      void refreshVaultSummaries?.();
    }
  };

  const handleSyncNow = async () => {
    if (isSyncing || !effectiveSelectedVaultPath || !selectedGitStatus?.isRepo) return;
    setIsSyncing(true);
    setSyncFeedback(null);
    try {
      const res =
        typeof syncVaultGit === 'function'
          ? await syncVaultGit(effectiveSelectedVaultPath)
          : await syncGit();
      if (effectiveSelectedVaultPath !== vaultPath) {
        try {
          setInspectedGitStatus(await bridge.gitStatus(effectiveSelectedVaultPath));
        } catch {
          // Ignore refresh errors after sync
        }
      }
      setSyncFeedback(res?.summary || '已完成同步');
    } catch (err) {
      setSyncFeedback(`同步失败：${formatErrorMessage(err)}`);
    } finally {
      setIsSyncing(false);
    }
  };

  const activeS3PresetMeta = getS3ProviderMeta(s3Form.provider);
  const canUseExistingS3Secret = Boolean(
    isEditingS3 &&
      s3Config &&
      s3Form.endpoint.trim() === (s3Config.endpoint ?? '').trim() &&
      s3Form.accessKeyId.trim() === (s3Config.accessKeyId ?? '').trim()
  );
  const shouldUseExistingS3Secret =
    canUseExistingS3Secret && s3Form.secretAccessKey.trim() === '';

  const canReuseUnlockedE2eeSession = Boolean(
    isEditingS3 &&
      s3Config &&
      s3Config.encryptionMode === 'e2ee' &&
      s3Config.e2eeUnlocked !== false &&
      s3Form.bucket.trim() === (s3Config.bucket ?? '').trim() &&
      s3Form.prefix.trim() === (s3Config.prefix ?? '').trim()
  );

  const connectedEncryptionMode: S3EncryptionMode =
    s3Config?.encryptionMode === 'e2ee' ||
    selectedS3Status?.encryptionMode === 'e2ee'
      ? 'e2ee'
      : 'standard';

  const isConnectedE2eeLocked =
    connectedEncryptionMode === 'e2ee' &&
    (s3Config?.e2eeUnlocked === false ||
      (s3Config?.e2eeUnlocked === undefined &&
        selectedS3Status?.e2eeUnlocked === false));

  useEffect(() => {
    if (
      !open ||
      activeTab !== 'vault' ||
      selectedSyncMode !== 's3' ||
      isLoadingS3Config ||
      isEditingS3 ||
      s3Config?.encryptionMode !== 'e2ee' ||
      !isConnectedE2eeLocked ||
      unlockKind !== 'passphrase'
    ) {
      return;
    }
    unlockPassphraseInputRef.current?.focus();
  }, [
    open,
    activeTab,
    selectedSyncMode,
    effectiveSelectedVaultPath,
    isLoadingS3Config,
    isEditingS3,
    s3Config?.encryptionMode,
    isConnectedE2eeLocked,
    unlockKind,
  ]);

  const effectiveS3ModeForEngineDesc: S3EncryptionMode =
    s3Config && !isEditingS3 ? connectedEncryptionMode : s3Form.encryptionMode;

  const syncModeRowDesc =
    selectedSyncMode === 'local'
      ? selectedExternalCloudLabel
        ? `位于 ${selectedExternalCloudLabel} 云盘目录，由系统云盘自动同步`
        : '直接读写本地 Markdown 文件，未启用内置同步'
      : selectedSyncMode === 'git'
        ? '通过 Git 分支提交、拉取与推送笔记变更'
        : effectiveS3ModeForEngineDesc === 'e2ee'
          ? '直连对象存储（零知识端到端加密）'
          : '直连对象存储（HTTPS 传输，存储桶内明文存储）';

  const normalizedSelectedVaultKey = effectiveSelectedVaultPath
    ? normalizeS3LookupPath(effectiveSelectedVaultPath)
    : '';
  const activeRecoveryKey = normalizedSelectedVaultKey
    ? pendingRecoveryKeyByVault[normalizedSelectedVaultKey] ?? null
    : null;

  const patchStoreS3EncryptionState = useCallback(
    (
      targetVaultPath: string,
      patch: {
        encryptionMode: S3EncryptionMode;
        e2eeUnlocked: boolean;
        prefix?: string;
        clearLockError?: boolean;
      }
    ) => {
      const trimmed = targetVaultPath.trim();
      const norm = normalizeS3LookupPath(trimmed);
      useVaultStore.setState((state) => {
        const statuses = state.s3Statuses;
        if (!statuses) return state;
        const key = statuses[norm] ? norm : statuses[trimmed] ? trimmed : null;
        if (!key) return state;
        const existing = statuses[key];
        const shouldClearError =
          Boolean(patch.clearLockError) &&
          typeof existing.lastError === 'string' &&
          (existing.lastError.includes('已锁定') ||
            existing.lastError.includes('E2EE_KEY_LOCKED') ||
            existing.lastError.includes('E2EE_MIGRATION_FOLLOWED_LOCKED'));
        return {
          s3Statuses: {
            ...statuses,
            [key]: {
              ...existing,
              encryptionMode: patch.encryptionMode,
              e2eeUnlocked: patch.e2eeUnlocked,
              ...(typeof patch.prefix === 'string'
                ? { prefix: patch.prefix }
                : {}),
              ...(shouldClearError ? { lastError: null } : {}),
              ...(patch.e2eeUnlocked || patch.encryptionMode !== 'e2ee'
                ? { migrationFollowedNotice: false }
                : {}),
            },
          },
        };
      });
    },
    []
  );

  // Compatibility redline: omit all E2EE keys when encryptionMode === 'standard'
  const buildS3ConfigInput = (
    allowExistingRemoteVault?: boolean
  ): S3VaultConfigInput => {
    const base: S3VaultConfigInput = {
      provider: s3Form.provider,
      endpoint: s3Form.endpoint.trim(),
      region: s3Form.region.trim(),
      bucket: s3Form.bucket.trim(),
      prefix: s3Form.prefix.trim(),
      accessKeyId: s3Form.accessKeyId.trim(),
      secretAccessKey: shouldUseExistingS3Secret
        ? ''
        : s3Form.secretAccessKey.trim(),
      useExistingSecret: shouldUseExistingS3Secret,
      addressingStyle: s3Form.addressingStyle,
      autoSyncEnabled: s3Form.autoSyncEnabled,
      ...(allowExistingRemoteVault ? { allowExistingRemoteVault: true } : {}),
    };

    if (s3Form.encryptionMode !== 'e2ee') {
      return base;
    }

    const e2eeInput: S3VaultConfigInput = {
      ...base,
      encryptionMode: 'e2ee',
      rememberDeviceKey: s3Form.rememberDeviceKey,
    };

    if (s3Form.e2eeSetupIntent === 'create') {
      if (s3Form.e2eePassphrase) {
        e2eeInput.e2eePassphrase = s3Form.e2eePassphrase;
      }
    } else if (s3Form.e2eeUnlockKind === 'recovery') {
      const trimmedRecovery = s3Form.e2eeRecoveryKey.trim();
      if (trimmedRecovery) {
        e2eeInput.e2eeRecoveryKey = trimmedRecovery;
      }
    } else if (s3Form.e2eePassphrase) {
      e2eeInput.e2eePassphrase = s3Form.e2eePassphrase;
    }

    return e2eeInput;
  };

  const validateS3Form = (
    requireBucket: boolean,
    requireE2eeCredentials = false
  ): string | null => {
    const endpoint = s3Form.endpoint.trim();
    if (!endpoint && s3Form.provider !== 'aws-s3') {
      return s3Form.provider === 'cloudflare-r2'
        ? '请输入 R2 Account ID 或 Endpoint URL'
        : '请输入 S3 Endpoint';
    }
    if (s3Form.provider === 'aws-s3' && !endpoint && !s3Form.region.trim()) {
      return '请输入 AWS Endpoint 或在高级选项中填写 Region';
    }
    if (!s3Form.accessKeyId.trim()) {
      return '请输入 Access Key ID';
    }
    if (!shouldUseExistingS3Secret && !s3Form.secretAccessKey.trim()) {
      return '请输入 Secret Access Key';
    }
    if (requireBucket && !s3Form.bucket.trim()) {
      return '请输入或选择存储桶（Bucket）';
    }
    if (requireE2eeCredentials && s3Form.encryptionMode === 'e2ee') {
      if (s3Form.e2eeSetupIntent === 'create') {
        if (!s3Form.e2eePassphrase) {
          return '请设置同步加密密码（至少 8 位）';
        }
        if (s3Form.e2eePassphrase.length < 8) {
          return '同步加密密码长度至少为 8 位';
        }
        if (s3Form.e2eePassphrase !== s3Form.e2eePassphraseConfirm) {
          return '两次输入的同步加密密码不一致';
        }
      } else if (!canReuseUnlockedE2eeSession) {
        if (s3Form.e2eeUnlockKind === 'recovery') {
          if (!s3Form.e2eeRecoveryKey.trim()) {
            return '请输入恢复密钥（BRK2-...）';
          }
        } else if (!s3Form.e2eePassphrase) {
          return '请输入此加密库的同步加密密码';
        }
      }
    }
    return null;
  };

  const handleSelectS3Preset = (presetId: S3ProviderPreset) => {
    const meta = getS3ProviderMeta(presetId);
    setS3Form((prev) => ({
      ...prev,
      provider: meta.id,
      region: meta.defaultRegion,
      addressingStyle: meta.defaultAddressing,
    }));
    setS3TestFeedback(null);
    setS3FormError(null);
    setBucketDiscoveryFeedback(null);
  };

  const applySmartPasteText = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      setS3PasteFeedback({
        tone: 'info',
        message: '粘贴内容为空，请粘贴配对码、Endpoint 或密钥信息。',
      });
      return;
    }
    try {
      const tokenPayload = extractSyncKeyPayload(trimmed);
      const parsed = await bridge.s3ParseSmartPaste(
        trimmed,
        selectedVaultItem?.name
      );
      const { patch, matchedLabels, summary } = extractParsedSmartPaste(parsed);
      if (!patch.encryptionMode && tokenPayload.encryptionMode === 'e2ee') {
        patch.encryptionMode = 'e2ee';
        patch.e2eeSetupIntent = 'existing';
        if (!matchedLabels.includes('端到端加密')) {
          matchedLabels.push('端到端加密');
        }
      }
      if (Object.keys(patch).length === 0) {
        setS3PasteFeedback({
          tone: 'error',
          message: '未能从粘贴内容中识别出 S3 配置或配对码，请检查格式或手动填写。',
        });
        return;
      }
      setS3Form((prev) => ({
        ...prev,
        ...patch,
      }));
      setS3FormError(null);
      setS3TestFeedback(null);
      setShowQuickPasteBox(false);
      setQuickPasteDraft('');
      setS3PasteFeedback({
        tone: 'ok',
        message:
          summary ||
          (matchedLabels.length > 0
            ? `已自动填充：${matchedLabels.join(' · ')}`
            : '已智能识别并填充 S3 配置'),
      });
    } catch (err) {
      setS3PasteFeedback({
        tone: 'error',
        message: `智能识别失败：${formatErrorMessage(err)}`,
      });
    }
  };

  const handleSmartPasteClick = async () => {
    setS3PasteFeedback(null);
    let rawText = '';
    let readFailed = false;
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.clipboard?.readText === 'function'
    ) {
      try {
        rawText = await navigator.clipboard.readText();
      } catch {
        readFailed = true;
      }
    } else {
      readFailed = true;
    }

    if (readFailed && bridge.isTauriRuntime()) {
      try {
        const { readText } = await import('@tauri-apps/plugin-clipboard-manager');
        rawText = (await readText()) ?? '';
        readFailed = false;
      } catch {
        readFailed = true;
      }
    }

    if (readFailed || !rawText.trim()) {
      setShowQuickPasteBox(true);
      setS3PasteFeedback({
        tone: 'info',
        message: readFailed
          ? '未能读取系统剪贴板权限，请在下方输入框直接 ⌘V 粘贴配置或配对码。'
          : '剪贴板当前为空，可在下方输入框粘贴配置或配对码。',
      });
      return;
    }

    await applySmartPasteText(rawText);
  };

  const handleDiscoverBuckets = async () => {
    if (isListingBuckets) return;
    const errMsg = validateS3Form(false);
    if (errMsg) {
      setBucketDiscoveryFeedback(errMsg);
      return;
    }
    if (shouldUseExistingS3Secret) {
      setBucketDiscoveryFeedback('获取存储桶列表时请重新输入 Secret Access Key');
      return;
    }
    setIsListingBuckets(true);
    setBucketDiscoveryFeedback(null);
    try {
      const input: S3BucketDiscoveryInput = {
        provider: s3Form.provider,
        endpoint: s3Form.endpoint.trim(),
        region: s3Form.region.trim(),
        accessKeyId: s3Form.accessKeyId.trim(),
        secretAccessKey: s3Form.secretAccessKey.trim(),
        addressingStyle: s3Form.addressingStyle,
      };
      const rawBuckets = await bridge.s3ListBuckets(input);
      const buckets = extractBucketNames(rawBuckets);
      setDiscoveredBuckets(buckets);
      if (buckets.length === 0) {
        setBucketDiscoveryFeedback('连接成功，但未发现可用存储桶，请手动输入 Bucket 名称。');
      } else {
        setBucketDiscoveryFeedback(`已获取 ${buckets.length} 个存储桶，点击下方标签即可填入。`);
      }
    } catch (err) {
      setDiscoveredBuckets([]);
      setBucketDiscoveryFeedback(
        `获取存储桶列表失败：${formatErrorMessage(err)}`
      );
    } finally {
      setIsListingBuckets(false);
    }
  };

  const handleTestS3Connection = async () => {
    if (isTestingS3 || !effectiveSelectedVaultPath) return;
    const targetVaultPath = effectiveSelectedVaultPath;
    const errMsg = validateS3Form(true, false);
    if (errMsg) {
      setS3FormError(errMsg);
      return;
    }
    setIsTestingS3(true);
    setS3FormError(null);
    setS3TestFeedback(null);
    try {
      const probe = await bridge.s3TestConnection(
        targetVaultPath,
        buildS3ConfigInput()
      );
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      if (probe?.remoteEncryption === 'e2ee-v2') {
        setS3Form((prev) => ({
          ...prev,
          encryptionMode: 'e2ee',
          e2eeSetupIntent: 'existing',
        }));
      }
      setS3TestFeedback(formatS3ProbeResult(probe));
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      setS3TestFeedback({
        ok: false,
        message: `连接测试失败：${formatErrorMessage(err)}`,
      });
    } finally {
      setIsTestingS3(false);
    }
  };

  const handleSaveAndEnableS3 = async (allowExistingRemoteVault = false) => {
    if (isSavingS3 || !effectiveSelectedVaultPath) return;
    const targetVaultPath = effectiveSelectedVaultPath;
    const errMsg = validateS3Form(true, true);
    if (errMsg) {
      setS3FormError(errMsg);
      return;
    }
    setIsSavingS3(true);
    setS3FormError(null);
    if (!allowExistingRemoteVault) {
      setConfirmExistingRemoteMsg(null);
    }
    try {
      const input = buildS3ConfigInput(allowExistingRemoteVault);
      const saved = await bridge.s3SaveVaultConfig(
        targetVaultPath,
        input,
        true
      );
      const nextView =
        normalizeS3ConfigView(saved) ??
        ({
          provider: input.provider,
          endpoint: input.endpoint,
          region: input.region,
          bucket: input.bucket,
          prefix: input.prefix,
          accessKeyId: input.accessKeyId,
          addressingStyle: input.addressingStyle,
          autoSyncEnabled: input.autoSyncEnabled,
          hasSecret: true,
          ...(input.encryptionMode === 'e2ee'
            ? {
                encryptionMode: 'e2ee' as const,
                e2eeUnlocked: true,
                rememberDeviceKey: input.rememberDeviceKey ?? true,
              }
            : {}),
        } as unknown as S3VaultConfigView);

      if (
        typeof saved?.generatedRecoveryKey === 'string' &&
        saved.generatedRecoveryKey.trim()
      ) {
        const normKey = normalizeS3LookupPath(targetVaultPath);
        const generated = saved.generatedRecoveryKey.trim();
        setPendingRecoveryKeyByVault((prev) => ({
          ...prev,
          [normKey]: generated,
        }));
        if (latestSelectedVaultPathRef.current === targetVaultPath) {
          setCopiedRecoveryKey(false);
        }
      }

      setVaultSyncMode?.(targetVaultPath, 's3');
      const savedMode: S3EncryptionMode =
        nextView.encryptionMode === 'e2ee' ? 'e2ee' : 'standard';
      const savedUnlocked =
        savedMode === 'e2ee' ? nextView.e2eeUnlocked !== false : true;
      patchStoreS3EncryptionState(targetVaultPath, {
        encryptionMode: savedMode,
        e2eeUnlocked: savedUnlocked,
        prefix: nextView.prefix,
        clearLockError: savedUnlocked,
      });

      if (latestSelectedVaultPathRef.current === targetVaultPath) {
        setS3Config(nextView);
        setS3Form((prev) => ({
          ...prev,
          e2eePassphrase: '',
          e2eePassphraseConfirm: '',
          e2eeRecoveryKey: '',
        }));
        setIsEditingS3(false);
        setShowS3Secret(false);
        setShowE2eeSecret(false);
        setS3TestFeedback(null);
        setS3PasteFeedback(null);
        setConfirmExistingRemoteMsg(null);
        setDiscoveredBuckets([]);
        setBucketDiscoveryFeedback(null);
        setShowPairingPanel(false);
        setPairingPayload(null);
        setShowChangePassphrasePanel(false);
        setShowMigrateE2eePanel(false);
        setS3ActionError(null);
        setS3ActionSuccess(null);
      }

      void refreshS3VaultStatus?.(targetVaultPath);
      if (savedUnlocked) {
        void syncVaultS3?.(targetVaultPath);
      }
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { code: errCode, message: rawMessage } = extractS3ErrorInfo(err);
      if (
        errCode === 'E2EE_MODE_MISMATCH' ||
        rawMessage.includes('E2EE_MODE_MISMATCH')
      ) {
        const cleaned = rawMessage
          .replace(/^\[E2EE_MODE_MISMATCH\]\s*/i, '')
          .trim();
        setConfirmExistingRemoteMsg(null);
        setS3Form((prev) => ({
          ...prev,
          encryptionMode: 'e2ee',
          e2eeSetupIntent: 'existing',
        }));
        setS3FormError(
          cleaned ||
            '检测到远端前缀已启用端到端加密，已自动切换为加密模式，请输入加密密码或恢复密钥解锁。'
        );
      } else if (
        errCode === 'EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED' ||
        rawMessage.includes('EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED')
      ) {
        const cleaned = rawMessage
          .replace(/^\[EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED\]\s*/i, '')
          .trim();
        setConfirmExistingRemoteMsg(
          cleaned || '该远端前缀下已存在同步数据，确认连接后将与当前本地目录合并同步。'
        );
      } else {
        setConfirmExistingRemoteMsg(null);
        setS3FormError(`验证并保存失败：${rawMessage}`);
      }
    } finally {
      setIsSavingS3(false);
    }
  };

  const handleEnterEditS3 = () => {
    if (!s3Config) return;
    const mode: S3EncryptionMode =
      s3Config.encryptionMode === 'e2ee' ? 'e2ee' : 'standard';
    setS3Form({
      provider: isS3ProviderPreset(s3Config.provider)
        ? s3Config.provider
        : 'custom',
      endpoint: s3Config.endpoint ?? '',
      region: s3Config.region ?? '',
      bucket: s3Config.bucket ?? '',
      prefix: s3Config.prefix ?? '',
      accessKeyId: s3Config.accessKeyId ?? '',
      secretAccessKey: '',
      addressingStyle: isS3AddressingStyle(s3Config.addressingStyle)
        ? s3Config.addressingStyle
        : 'auto',
      autoSyncEnabled: s3Config.autoSyncEnabled ?? true,
      encryptionMode: mode,
      e2eeSetupIntent: mode === 'e2ee' ? 'existing' : 'create',
      e2eeUnlockKind: 'passphrase',
      e2eePassphrase: '',
      e2eePassphraseConfirm: '',
      e2eeRecoveryKey: '',
      rememberDeviceKey: s3Config.rememberDeviceKey ?? true,
    });
    setShowS3Secret(false);
    setShowE2eeSecret(false);
    setShowQuickPasteBox(false);
    setS3PasteFeedback(null);
    setS3TestFeedback(null);
    setS3FormError(null);
    setBucketDiscoveryFeedback(null);
    setDiscoveredBuckets([]);
    setConfirmDisconnectS3(false);
    setConfirmCleanupLegacyPlaintext(false);
    setShowPairingPanel(false);
    setShowChangePassphrasePanel(false);
    setShowMigrateE2eePanel(false);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    setIsEditingS3(true);
  };

  const handleToggleS3AutoSync = async () => {
    if (!effectiveSelectedVaultPath || !s3Config || isUpdatingS3AutoSync) return;
    const nextAutoSync = !(s3Config.autoSyncEnabled ?? true);
    setIsUpdatingS3AutoSync(true);
    setS3ActionError(null);
    try {
      const input: S3VaultConfigInput = {
        provider: isS3ProviderPreset(s3Config.provider)
          ? s3Config.provider
          : 'custom',
        endpoint: s3Config.endpoint ?? '',
        region: s3Config.region ?? '',
        bucket: s3Config.bucket ?? '',
        prefix: s3Config.prefix ?? '',
        accessKeyId: s3Config.accessKeyId ?? '',
        secretAccessKey: '',
        useExistingSecret: true,
        addressingStyle: isS3AddressingStyle(s3Config.addressingStyle)
          ? s3Config.addressingStyle
          : 'auto',
        autoSyncEnabled: nextAutoSync,
        ...(s3Config.encryptionMode === 'e2ee'
          ? {
              encryptionMode: 'e2ee' as const,
              rememberDeviceKey: s3Config.rememberDeviceKey ?? true,
            }
          : {}),
      };
      const updated = await bridge.s3SaveVaultConfig(
        effectiveSelectedVaultPath,
        input,
        false
      );
      const nextView =
        normalizeS3ConfigView(updated) ??
        ({
          ...s3Config,
          autoSyncEnabled: nextAutoSync,
        } as S3VaultConfigView);
      setS3Config(nextView);
      void refreshS3VaultStatus?.(effectiveSelectedVaultPath);
    } catch (err) {
      setS3ActionError(`更新自动同步失败：${formatErrorMessage(err)}`);
    } finally {
      setIsUpdatingS3AutoSync(false);
    }
  };

  const handleSyncS3Now = async () => {
    if (
      !effectiveSelectedVaultPath ||
      isTriggeringS3Sync ||
      selectedS3Status?.phase === 'syncing' ||
      isConnectedE2eeLocked
    ) {
      return;
    }
    setIsTriggeringS3Sync(true);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    try {
      await syncVaultS3?.(effectiveSelectedVaultPath);
    } catch (err) {
      setS3ActionError(`S3 同步失败：${formatErrorMessage(err)}`);
    } finally {
      setIsTriggeringS3Sync(false);
    }
  };

  const clearChangePassphraseInputs = () => {
    setChangeCurrentPassphrase('');
    setChangeRecoveryKey('');
    setChangeNewPassphrase('');
    setChangeNewPassphraseConfirm('');
    setShowChangeSecret(false);
    setChangePassphraseError(null);
  };

  const clearMigrateE2eeInputs = () => {
    setMigratePassphrase('');
    setMigratePassphraseConfirm('');
    setShowMigrateSecret(false);
    setMigrateE2eeError(null);
  };

  const handleUnlockE2ee = async () => {
    if (!effectiveSelectedVaultPath || isUnlockingE2ee) return;
    const targetVaultPath = effectiveSelectedVaultPath;
    if (unlockKind === 'recovery') {
      if (!unlockRecoveryKey.trim()) {
        setUnlockError('请输入恢复密钥（BRK2-...）');
        return;
      }
    } else if (!unlockPassphrase) {
      setUnlockError('请输入同步加密密码');
      return;
    }

    setIsUnlockingE2ee(true);
    setUnlockError(null);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    try {
      const unlocked = await bridge.s3UnlockE2eeVault(
        targetVaultPath,
        unlockKind === 'recovery'
          ? {
              recoveryKey: unlockRecoveryKey.trim(),
              rememberDeviceKey: unlockRememberDevice,
            }
          : {
              passphrase: unlockPassphrase,
              rememberDeviceKey: unlockRememberDevice,
            }
      );
      patchStoreS3EncryptionState(targetVaultPath, {
        encryptionMode: 'e2ee',
        e2eeUnlocked: true,
        clearLockError: true,
      });
      if (latestSelectedVaultPathRef.current === targetVaultPath) {
        const nextView =
          normalizeS3ConfigView(unlocked) ??
          (s3Config
            ? ({
                ...s3Config,
                encryptionMode: 'e2ee',
                e2eeUnlocked: true,
                rememberDeviceKey: unlockRememberDevice,
              } as S3VaultConfigView)
            : null);
        if (nextView) {
          setS3Config(nextView);
        }
        setUnlockPassphrase('');
        setUnlockRecoveryKey('');
        setShowUnlockSecret(false);
      }
      void refreshS3VaultStatus?.(targetVaultPath);
      await syncVaultS3?.(targetVaultPath);
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { message } = extractS3ErrorInfo(err);
      setUnlockError(`解锁失败：${message}`);
    } finally {
      setIsUnlockingE2ee(false);
    }
  };

  const handleLockE2ee = async () => {
    if (!effectiveSelectedVaultPath || isLockingE2ee) return;
    const targetVaultPath = effectiveSelectedVaultPath;
    setIsLockingE2ee(true);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    try {
      const locked = await bridge.s3LockE2eeVault(targetVaultPath);
      patchStoreS3EncryptionState(targetVaultPath, {
        encryptionMode: 'e2ee',
        e2eeUnlocked: false,
      });
      if (latestSelectedVaultPathRef.current === targetVaultPath) {
        const nextView =
          normalizeS3ConfigView(locked) ??
          (s3Config
            ? ({
                ...s3Config,
                encryptionMode: 'e2ee',
                e2eeUnlocked: false,
              } as S3VaultConfigView)
            : null);
        if (nextView) {
          setS3Config(nextView);
        }
        clearChangePassphraseInputs();
        setShowChangePassphrasePanel(false);
        setShowPairingPanel(false);
        setUnlockError(null);
      }
      void refreshS3VaultStatus?.(targetVaultPath);
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { message } = extractS3ErrorInfo(err);
      setS3ActionError(`锁定密钥失败：${message}`);
    } finally {
      setIsLockingE2ee(false);
    }
  };

  const handleToggleChangePassphrasePanel = () => {
    clearChangePassphraseInputs();
    setShowChangePassphrasePanel((prev) => {
      const next = !prev;
      if (next) {
        setShowPairingPanel(false);
        clearMigrateE2eeInputs();
        setShowMigrateE2eePanel(false);
      }
      return next;
    });
    setS3ActionError(null);
    setS3ActionSuccess(null);
  };

  const handleChangeE2eePassphrase = async () => {
    if (!effectiveSelectedVaultPath || isChangingPassphrase) return;
    const targetVaultPath = effectiveSelectedVaultPath;
    if (changeVerifyKind === 'recovery') {
      if (!changeRecoveryKey.trim()) {
        setChangePassphraseError('请输入恢复密钥（BRK2-...）');
        return;
      }
    } else if (!changeCurrentPassphrase) {
      setChangePassphraseError('请输入当前同步加密密码');
      return;
    }
    if (!changeNewPassphrase || changeNewPassphrase.length < 8) {
      setChangePassphraseError('新加密密码长度至少为 8 位');
      return;
    }
    if (changeNewPassphrase !== changeNewPassphraseConfirm) {
      setChangePassphraseError('两次输入的新加密密码不一致');
      return;
    }

    setIsChangingPassphrase(true);
    setChangePassphraseError(null);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    try {
      const updated = await bridge.s3ChangeE2eePassphrase(
        targetVaultPath,
        changeVerifyKind === 'recovery'
          ? {
              recoveryKey: changeRecoveryKey.trim(),
              newPassphrase: changeNewPassphrase,
            }
          : {
              currentPassphrase: changeCurrentPassphrase,
              newPassphrase: changeNewPassphrase,
            }
      );
      if (latestSelectedVaultPathRef.current === targetVaultPath) {
        const nextView = normalizeS3ConfigView(updated);
        if (nextView) {
          setS3Config(nextView);
        }
        clearChangePassphraseInputs();
        setShowChangePassphrasePanel(false);
        setS3ActionSuccess('加密密码已更新，原恢复密钥继续有效。');
      }
      void refreshS3VaultStatus?.(targetVaultPath);
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { message } = extractS3ErrorInfo(err);
      setChangePassphraseError(`修改加密密码失败：${message}`);
    } finally {
      setIsChangingPassphrase(false);
    }
  };

  const handleToggleMigrateE2eePanel = () => {
    clearMigrateE2eeInputs();
    setShowMigrateE2eePanel((prev) => {
      const next = !prev;
      if (next) {
        setShowPairingPanel(false);
        clearChangePassphraseInputs();
        setShowChangePassphrasePanel(false);
      }
      return next;
    });
    setS3ActionError(null);
    setS3ActionSuccess(null);
  };

  const handleMigrateToE2ee = async () => {
    if (!effectiveSelectedVaultPath || isMigratingE2ee) return;
    const targetVaultPath = effectiveSelectedVaultPath;
    if (!migratePassphrase || migratePassphrase.length < 8) {
      setMigrateE2eeError('请设置至少 8 位同步加密密码');
      return;
    }
    if (migratePassphrase !== migratePassphraseConfirm) {
      setMigrateE2eeError('两次输入的同步加密密码不一致');
      return;
    }

    setIsMigratingE2ee(true);
    setMigrateE2eeError(null);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    try {
      const result = await bridge.s3MigrateVaultToE2ee(targetVaultPath, {
        passphrase: migratePassphrase,
        rememberDeviceKey: migrateRememberDevice,
      });
      const recovery =
        (typeof result?.recoveryKey === 'string' && result.recoveryKey.trim()) ||
        (typeof result?.config?.generatedRecoveryKey === 'string' &&
          result.config.generatedRecoveryKey.trim()) ||
        '';
      if (recovery) {
        const normKey = normalizeS3LookupPath(targetVaultPath);
        setPendingRecoveryKeyByVault((prev) => ({
          ...prev,
          [normKey]: recovery,
        }));
        if (latestSelectedVaultPathRef.current === targetVaultPath) {
          setCopiedRecoveryKey(false);
        }
      }
      patchStoreS3EncryptionState(targetVaultPath, {
        encryptionMode: 'e2ee',
        e2eeUnlocked: true,
        prefix: result?.newPrefix,
        clearLockError: true,
      });
      if (latestSelectedVaultPathRef.current === targetVaultPath) {
        const nextView =
          normalizeS3ConfigView(result?.config) ??
          (s3Config
            ? ({
                ...s3Config,
                prefix: result.newPrefix,
                encryptionMode: 'e2ee',
                e2eeUnlocked: true,
                rememberDeviceKey: migrateRememberDevice,
                legacyPlaintextPrefix: result.previousPrefix || null,
              } as S3VaultConfigView)
            : null);
        if (nextView) {
          setS3Config(nextView);
        }
        clearMigrateE2eeInputs();
        setShowMigrateE2eePanel(false);
        setShowPairingPanel(false);
        setPairingPayload(null);
        const summary = result?.syncResult?.summary ?? '';
        if (summary.includes('迁移信标暂未写入成功')) {
          setS3ActionSuccess('已将当前设备升级为端到端加密。');
          setS3ActionError(
            '旧目录迁移信标暂未写入成功，下次同步将自动重试；在此之前其他设备暂未收到自动切换通知。'
          );
        } else {
          setS3ActionSuccess(
            '已升级为端到端加密；其他已连接设备下次同步时将自动切换，仅需输入一次加密密码即可继续同步。'
          );
        }
      }
      void refreshS3VaultStatus?.(targetVaultPath);
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { message } = extractS3ErrorInfo(err);
      setMigrateE2eeError(`升级端到端加密失败：${message}`);
    } finally {
      setIsMigratingE2ee(false);
    }
  };

  const handleCopyRecoveryKey = async () => {
    if (!activeRecoveryKey) return;
    const ok = await copyTextToClipboard(activeRecoveryKey);
    if (ok) {
      setCopiedRecoveryKey(true);
      if (copiedRecoveryTimerRef.current !== null) {
        window.clearTimeout(copiedRecoveryTimerRef.current);
      }
      copiedRecoveryTimerRef.current = window.setTimeout(() => {
        setCopiedRecoveryKey(false);
        copiedRecoveryTimerRef.current = null;
      }, 2200);
    }
  };

  const handleDownloadRecoveryKeyTxt = () => {
    if (!activeRecoveryKey) return;
    const vaultLabel =
      selectedVaultItem?.name ||
      getVaultDisplayName(effectiveSelectedVaultPath || 'vault');
    const safeSlug =
      vaultLabel
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'vault';
    const lines = [
      'BeRead 端到端加密同步 · 恢复密钥备份',
      '====================================',
      `工作库：${vaultLabel}`,
      ...(effectiveSelectedVaultPath
        ? [`本地路径：${effectiveSelectedVaultPath}`]
        : []),
      ...(s3Config?.bucket
        ? [
            `远端位置：${s3Config.bucket}${
              s3Config.prefix ? ` / ${s3Config.prefix}` : ''
            }`,
          ]
        : []),
      `生成时间：${new Date().toISOString()}`,
      '',
      '恢复密钥（Recovery Key）：',
      activeRecoveryKey,
      '',
      '说明：遗忘同步加密密码时，凭此恢复密钥即可解锁或重置密码；且本地文件夹中的 .md 原文始终以明文完整保留在您的设备上。',
    ];
    const blob = new Blob([`${lines.join('\n')}\n`], {
      type: 'text/plain;charset=utf-8',
    });
    if (
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `beread-recovery-key-${safeSlug}.txt`;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => {
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
      }, 0);
    }
  };

  const handleDismissRecoveryKey = () => {
    if (!normalizedSelectedVaultKey) return;
    setPendingRecoveryKeyByVault((prev) => {
      if (!(normalizedSelectedVaultKey in prev)) return prev;
      const next = { ...prev };
      delete next[normalizedSelectedVaultKey];
      return next;
    });
    setCopiedRecoveryKey(false);
  };

  const fetchPairingKey = async () => {
    if (!effectiveSelectedVaultPath) return;
    setIsLoadingPairingKey(true);
    setPairingError(null);
    setCopiedPairingKey(false);
    try {
      const raw = await bridge.s3ExportSyncKey(effectiveSelectedVaultPath);
      const payload = extractSyncKeyPayload(raw);
      if (!payload.syncKey) {
        throw new Error('未能导出有效的配对码');
      }
      setPairingPayload(payload);
    } catch (err) {
      setPairingPayload(null);
      setPairingError(`生成配对码失败：${formatErrorMessage(err)}`);
    } finally {
      setIsLoadingPairingKey(false);
    }
  };

  const handleTogglePairingPanel = async () => {
    if (showPairingPanel) {
      setShowPairingPanel(false);
      return;
    }
    setShowChangePassphrasePanel(false);
    setShowMigrateE2eePanel(false);
    setShowPairingPanel(true);
    await fetchPairingKey();
  };

  const handleCopyPairingKey = async () => {
    if (!pairingPayload?.syncKey) return;
    const ok = await copyTextToClipboard(pairingPayload.syncKey);
    if (ok) {
      setCopiedPairingKey(true);
      if (copiedPairingTimerRef.current !== null) {
        window.clearTimeout(copiedPairingTimerRef.current);
      }
      copiedPairingTimerRef.current = window.setTimeout(() => {
        setCopiedPairingKey(false);
        copiedPairingTimerRef.current = null;
      }, 2200);
    }
  };

  const handleConfirmDisconnectS3 = async () => {
    if (!effectiveSelectedVaultPath || isDisconnectingS3) return;
    setIsDisconnectingS3(true);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    try {
      if (typeof disconnectVaultS3 === 'function') {
        await disconnectVaultS3(effectiveSelectedVaultPath);
      } else {
        await bridge.s3DeleteVaultConfig(effectiveSelectedVaultPath);
      }
      const normKey = normalizeS3LookupPath(effectiveSelectedVaultPath);
      setPendingRecoveryKeyByVault((prev) => {
        if (!(normKey in prev)) return prev;
        const next = { ...prev };
        delete next[normKey];
        return next;
      });
      setS3Config(null);
      setIsEditingS3(false);
      setConfirmDisconnectS3(false);
      setConfirmCleanupLegacyPlaintext(false);
      setShowPairingPanel(false);
      setShowChangePassphrasePanel(false);
      setShowMigrateE2eePanel(false);
      setPairingPayload(null);
      setS3Form(createEmptyS3FormState());
    } catch (err) {
      setS3ActionError(`断开 S3 连接失败：${formatErrorMessage(err)}`);
    } finally {
      setIsDisconnectingS3(false);
    }
  };

  const handleConfirmCleanupLegacyPlaintext = async () => {
    if (!effectiveSelectedVaultPath || isCleaningLegacyPlaintext) return;
    const targetVaultPath = effectiveSelectedVaultPath;
    setIsCleaningLegacyPlaintext(true);
    setS3ActionError(null);
    setS3ActionSuccess(null);
    try {
      const updated = await bridge.s3CleanupLegacyPlaintext(targetVaultPath);
      if (latestSelectedVaultPathRef.current === targetVaultPath) {
        const nextView =
          normalizeS3ConfigView(updated) ??
          (s3Config
            ? ({
                ...s3Config,
                legacyPlaintextPrefix: null,
              } as S3VaultConfigView)
            : null);
        if (nextView) {
          setS3Config(nextView);
        }
        setConfirmCleanupLegacyPlaintext(false);
        setS3ActionSuccess(
          '已清理云端旧明文副本（保留升级信标供其他设备自动接入）'
        );
      }
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { message } = extractS3ErrorInfo(err);
      setS3ActionError(`清理旧明文失败：${message}`);
    } finally {
      setIsCleaningLegacyPlaintext(false);
    }
  };

  const pairingQrSvg = useMemo(() => {
    if (!pairingPayload?.syncKey) return null;
    try {
      return renderQrSvgPath(`beread://sync?key=${pairingPayload.syncKey}`, 2);
    } catch {
      return null;
    }
  }, [pairingPayload]);

  const isSelectedS3Syncing = Boolean(
    isTriggeringS3Sync || selectedS3Status?.phase === 'syncing'
  );

  const toggleAiMenu = (
    kind: AiMenuKind,
    e: React.MouseEvent<HTMLButtonElement>
  ) => {
    if (isAgentStreaming) return;
    const rect = e.currentTarget.getBoundingClientRect();
    setOpenAiMenu((prev) =>
      prev?.kind === kind ? null : { kind, x: rect.left, y: rect.bottom + 6 }
    );
  };

  const effectiveProviders = providers.length > 0 ? providers : FALLBACK_PROVIDERS;
  const providerOptions = effectiveProviders.map((p) => {
    const uninstalledLabel =
      p.id === 'builtin' || p.id === 'custom_acp'
        ? `${p.label}（未配置）`
        : p.id === 'tivano'
          ? `${p.label}（需要安装并更新 Tivano）`
          : `${p.label}（未安装）`;
    return {
      id: p.id,
      baseLabel: p.label,
      menuLabel: p.available ? p.label : uninstalledLabel,
      available: p.available,
      binaryPath: p.binaryPath,
      version: p.version,
    };
  });

  const selectedProviderOption =
    providerOptions.find((opt) => opt.id === activeProvider) ?? providerOptions[0];
  const activeProviderLabel = selectedProviderOption?.baseLabel ?? activeProvider;

  const activeBuiltinVendorMeta = getBuiltinVendorMeta(builtinVendor);
  const selectedBuiltinVendorStatus =
    aiProvidersConfig?.builtin.vendors?.[builtinVendor] ??
    (aiProvidersConfig?.builtin.vendor === builtinVendor
      ? aiProvidersConfig.builtin
      : undefined);

  const handleSelectBuiltinVendor = (nextVendor: BuiltinVendor) => {
    if (
      nextVendor === builtinVendor ||
      isOpenRouterAuthorizing ||
      isSavingBuiltin ||
      isTestingBuiltin ||
      isAgentStreaming
    ) {
      return;
    }
    const meta = getBuiltinVendorMeta(nextVendor);
    const saved = aiProvidersConfig?.builtin.vendors?.[nextVendor];
    setBuiltinVendor(nextVendor);
    setBuiltinBaseUrl(saved?.baseUrl || meta.defaultBaseUrl);
    setBuiltinDefaultModel(saved?.defaultModel || '');
    setBuiltinApiKeyDraft('');
    setBuiltinClearApiKey(false);
    setShowBuiltinApiKey(false);
    setShowBuiltinBaseUrl(
      nextVendor === 'custom_openai' ||
        nextVendor === 'ollama' ||
        Boolean(
          saved?.baseUrl &&
            meta.defaultBaseUrl &&
            saved.baseUrl !== meta.defaultBaseUrl
        )
    );
    setShowOpenRouterManualKey(
      nextVendor === 'openrouter' && saved?.authMethod === 'api_key'
    );
    setBuiltinFeedback(null);
  };

  const buildBuiltinSaveInput = (
    override?: Partial<SaveBuiltinAiConfigInput>
  ): SaveBuiltinAiConfigInput => {
    const trimmedBaseUrl = builtinBaseUrl.trim();
    const trimmedModel = builtinDefaultModel.trim();
    const trimmedKey = builtinApiKeyDraft.trim();
    const base: SaveBuiltinAiConfigInput = {
      vendor: builtinVendor,
      baseUrl: trimmedBaseUrl || null,
      defaultModel: trimmedModel || null,
      ...(builtinVendor === 'ollama'
        ? {}
        : builtinClearApiKey
          ? { apiKey: '' }
          : trimmedKey
            ? { apiKey: trimmedKey }
            : {}),
    };
    return override ? { ...base, ...override } : base;
  };

  const hasUnsavedBuiltinChanges = (() => {
    if (!aiProvidersConfig) return true;
    const savedVendor = aiProvidersConfig.builtin.vendor;
    const savedStatus = aiProvidersConfig.builtin.vendors?.[builtinVendor];
    const savedBaseUrl = (
      savedStatus?.baseUrl ?? activeBuiltinVendorMeta.defaultBaseUrl
    ).trim();
    const savedModel = (savedStatus?.defaultModel ?? '').trim();
    return (
      savedVendor !== builtinVendor ||
      builtinBaseUrl.trim() !== savedBaseUrl ||
      builtinDefaultModel.trim() !== savedModel ||
      builtinApiKeyDraft.trim().length > 0 ||
      builtinClearApiKey
    );
  })();

  const refreshBuiltinRuntimeState = async () => {
    useAgentStore.getState().invalidateProviderRuntimeSession('builtin');
    await useAgentStore
      .getState()
      .refreshProviders({ persistPrefs: false, preserveSelection: true });
  };

  const handleSaveBuiltinConfig = async () => {
    if (
      isSavingBuiltin ||
      isTestingBuiltin ||
      isOpenRouterAuthorizing ||
      isAgentStreaming
    ) {
      return;
    }
    if (builtinVendor === 'custom_openai' && !builtinBaseUrl.trim()) {
      setBuiltinFeedback({
        tone: 'error',
        message: '请填写自定义 OpenAI 兼容接口地址',
      });
      return;
    }
    setIsSavingBuiltin(true);
    setBuiltinFeedback(null);
    try {
      const updated = await bridge.saveBuiltinAiConfig(buildBuiltinSaveInput());
      if (!isMountedRef.current) return;
      applyAiProvidersConfig(updated, {
        preserveOpenRouterManual: builtinVendor === 'openrouter' && showOpenRouterManualKey,
      });
      await refreshBuiltinRuntimeState();
      if (!isMountedRef.current) return;
      setBuiltinFeedback({ tone: 'ok', message: '内置助手配置已保存' });
    } catch (err) {
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'error',
        message: `保存配置失败：${formatErrorMessage(err)}`,
      });
    } finally {
      if (isMountedRef.current) setIsSavingBuiltin(false);
    }
  };

  const handleTestBuiltinConnection = async () => {
    if (
      isTestingBuiltin ||
      isSavingBuiltin ||
      isOpenRouterAuthorizing ||
      isAgentStreaming
    ) {
      return;
    }
    if (builtinVendor === 'custom_openai' && !builtinBaseUrl.trim()) {
      setBuiltinFeedback({
        tone: 'error',
        message: '请先填写自定义 OpenAI 兼容接口地址',
      });
      return;
    }
    setIsTestingBuiltin(true);
    setBuiltinFeedback(null);
    try {
      if (hasUnsavedBuiltinChanges) {
        const updated = await bridge.saveBuiltinAiConfig(buildBuiltinSaveInput());
        if (!isMountedRef.current) return;
        applyAiProvidersConfig(updated, {
          preserveOpenRouterManual:
            builtinVendor === 'openrouter' && showOpenRouterManualKey,
        });
      }
      const models = await bridge.testBuiltinAiConnection();
      if (!isMountedRef.current) return;
      await refreshBuiltinRuntimeState();
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'ok',
        message: `连接成功，已加载 ${models.length} 个可用模型`,
      });
    } catch (err) {
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'error',
        message: `连接测试失败：${formatErrorMessage(err)}`,
      });
    } finally {
      if (isMountedRef.current) setIsTestingBuiltin(false);
    }
  };

  const handleStartOpenRouterPkceLogin = async () => {
    if (
      isOpenRouterAuthorizing ||
      isSavingBuiltin ||
      isTestingBuiltin ||
      isAgentStreaming
    ) {
      return;
    }
    const seq = ++pkceAttemptSeqRef.current;
    setIsOpenRouterAuthorizing(true);
    setBuiltinFeedback(null);
    try {
      const updated = await bridge.startOpenRouterPkceLogin();
      if (!isMountedRef.current || pkceAttemptSeqRef.current !== seq) return;
      applyAiProvidersConfig(updated);
      await refreshBuiltinRuntimeState();
      if (!isMountedRef.current || pkceAttemptSeqRef.current !== seq) return;
      setBuiltinFeedback({
        tone: 'ok',
        message: '已完成 OpenRouter 授权，可直接开始对话',
      });
    } catch (err) {
      if (!isMountedRef.current || pkceAttemptSeqRef.current !== seq) return;
      if (isCancelledPkceError(err)) {
        setBuiltinFeedback({ tone: 'info', message: '已取消 OpenRouter 授权' });
      } else {
        setBuiltinFeedback({
          tone: 'error',
          message: `OpenRouter 授权失败：${formatErrorMessage(err)}`,
        });
      }
    } finally {
      if (isMountedRef.current && pkceAttemptSeqRef.current === seq) {
        setIsOpenRouterAuthorizing(false);
      }
    }
  };

  const handleCancelOpenRouterPkceLogin = async () => {
    if (!isOpenRouterAuthorizing) return;
    pkceAttemptSeqRef.current += 1;
    setIsOpenRouterAuthorizing(false);
    setBuiltinFeedback({ tone: 'info', message: '已取消 OpenRouter 授权' });
    try {
      await bridge.cancelOpenRouterPkceLogin();
    } catch {
      // Ignore cancellation errors if backend already finished.
    }
  };

  const handleDisconnectOpenRouter = async () => {
    if (
      isSavingBuiltin ||
      isTestingBuiltin ||
      isOpenRouterAuthorizing ||
      isAgentStreaming
    ) {
      return;
    }
    setIsSavingBuiltin(true);
    setBuiltinFeedback(null);
    try {
      const updated = await bridge.saveBuiltinAiConfig({
        vendor: 'openrouter',
        baseUrl: builtinBaseUrl.trim() || null,
        defaultModel: builtinDefaultModel.trim() || null,
        apiKey: '',
      });
      if (!isMountedRef.current) return;
      applyAiProvidersConfig(updated);
      await refreshBuiltinRuntimeState();
      if (!isMountedRef.current) return;
      setBuiltinFeedback({ tone: 'info', message: '已断开 OpenRouter 授权' });
    } catch (err) {
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'error',
        message: `断开授权失败：${formatErrorMessage(err)}`,
      });
    } finally {
      if (isMountedRef.current) setIsSavingBuiltin(false);
    }
  };

  const handleSaveCustomAcp = async () => {
    if (isSavingCustomAcp || isAgentStreaming) return;
    setIsSavingCustomAcp(true);
    setCustomAcpFeedback(null);
    const payload: CustomAcpConfigView = {
      command: customAcpCommand.trim(),
      args: parseAcpArgsInput(customAcpArgs),
      displayLabel: customAcpDisplayLabel.trim(),
    };
    try {
      const updated = await bridge.saveCustomAcpConfig(payload);
      if (!isMountedRef.current) return;
      applyAiProvidersConfig(updated);
      useAgentStore.getState().invalidateProviderRuntimeSession('custom_acp');
      await useAgentStore
        .getState()
        .refreshProviders({ persistPrefs: false, preserveSelection: true });
      if (!isMountedRef.current) return;
      const probed = useAgentStore
        .getState()
        .providers.find((p) => p.id === 'custom_acp');
      if (!updated.customAcp.command.trim()) {
        setCustomAcpFeedback({ tone: 'info', message: '已清除自定义 ACP 配置' });
      } else if (probed?.available) {
        setCustomAcpFeedback({
          tone: 'ok',
          message: `已保存并检测到可执行文件：${probed.binaryPath || updated.customAcp.command}`,
        });
      } else {
        setCustomAcpFeedback({
          tone: 'error',
          message: `配置已保存，但未检测到可执行命令「${updated.customAcp.command}」，请检查路径或 PATH`,
        });
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      setCustomAcpFeedback({
        tone: 'error',
        message: `保存自定义 ACP 配置失败：${formatErrorMessage(err)}`,
      });
    } finally {
      if (isMountedRef.current) setIsSavingCustomAcp(false);
    }
  };

  const fullAccessSupported = supportsProviderFullAccess(
    activeProvider,
    providers
  );
  const effectivePermissionMode: AgentPermissionMode = fullAccessSupported
    ? permissionMode
    : 'vault_only';
  const activePermissionLabel =
    PERMISSION_MODE_OPTIONS.find((opt) => opt.id === effectivePermissionMode)
      ?.label ?? '完全访问';

  const activeAiMenuConfig =
    openAiMenu?.kind === 'provider'
      ? {
          ariaLabel: '默认助手',
          triggerRef: providerBtnRef,
          items: providerOptions.map(
            (opt): ContextMenuItem => ({
              id: opt.id,
              label: opt.menuLabel,
              icon: (
                <span
                  className={`beread-provider-status-dot${opt.available ? '' : ' is-off'}`}
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    display: 'inline-block',
                    backgroundColor: opt.available
                      ? 'var(--beread-status-added)'
                      : 'var(--beread-text-tertiary)',
                    opacity: opt.available ? 1 : 0.45,
                  }}
                />
              ),
              checked: opt.id === activeProvider,
              onSelect: () => useAgentStore.getState().setActiveProvider(opt.id),
            })
          ),
        }
      : openAiMenu?.kind === 'permission'
        ? {
            ariaLabel: '访问权限',
            triggerRef: permissionBtnRef,
            items: PERMISSION_MODE_OPTIONS.map((opt): ContextMenuItem => {
              const disabled = opt.id === 'full_access' && !fullAccessSupported;
              return {
                id: opt.id,
                label: disabled
                  ? activeProvider === 'tivano'
                    ? `${opt.menuLabel} · 需更新 Tivano`
                    : activeProvider === 'builtin'
                      ? `${opt.menuLabel} · 内置助手仅限当前库`
                      : `${opt.menuLabel} · ${activeProviderLabel} 暂不支持`
                  : opt.menuLabel,
                checked: opt.id === effectivePermissionMode,
                disabled,
                onSelect: () => {
                  if (!disabled) {
                    useAgentStore.getState().setPermissionMode(opt.id);
                  }
                },
              };
            }),
          }
        : null;

  return (
    <section
      className={`beread-settings-overlay${open ? ' is-open' : ''}`}
      style={
        typeof sidebarWidth === 'number' && Number.isFinite(sidebarWidth)
          ? ({ '--sidebar-w': `${sidebarWidth}px` } as React.CSSProperties)
          : undefined
      }
      aria-label="应用设置"
      aria-hidden={!open}
    >
      <div className="beread-settings-drag-bar" data-tauri-drag-region />

      <div className="beread-settings-tray-slot">
        <div className="beread-settings-tray">
          <button
            type="button"
            className="beread-settings-back-btn"
            onClick={onClose}
            title="返回阅读工作区 (Esc)"
            aria-label="返回主界面"
            tabIndex={open ? 0 : -1}
          >
            <span className="beread-settings-back-mark" aria-hidden="true">
              <SettingsBackMark />
            </span>
            <span className="beread-settings-back-label">主界面</span>
          </button>

          <nav
            className={`beread-settings-nav${hoveredNavIndex !== null ? ' is-hovering' : ''}`}
            role="tablist"
            aria-orientation="vertical"
            aria-label="设置分类"
            onPointerMove={handleNavMove}
            onMouseMove={handleNavMove}
            onPointerLeave={clearHoveredNav}
            onMouseLeave={clearHoveredNav}
            onKeyDown={handleNavKeyDown}
          >
            {visibleNavTabs.map((tab, index) => {
              const active = activeTab === tab.id;
              const hoverDistance =
                hoveredNavIndex !== null ? Math.abs(index - hoveredNavIndex) : null;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    navItemRefs.current[index] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-hover-distance={
                    hoverDistance !== null && hoverDistance <= 1
                      ? String(hoverDistance)
                      : undefined
                  }
                  className={`beread-settings-nav-item${active ? ' is-active' : ''}${hoverDistance === 0 ? ' is-hovered' : ''}`}
                  onMouseEnter={() => setHoveredNavIndex(index)}
                  onClick={() => setActiveTab(tab.id)}
                  tabIndex={open && active ? 0 : -1}
                >
                  <span className="beread-settings-nav-label">{tab.label}</span>
                  {tab.id === 'version' && hasVersionUpdateDot && (
                    <span className="beread-update-dot" aria-label="有可用更新" />
                  )}
                </button>
              );
            })}
            <div className="beread-settings-tick-scale" aria-hidden="true">
              {visibleNavTabs.map((tab, index) => {
                const distance =
                  hoveredNavIndex !== null
                    ? Math.abs(index - hoveredNavIndex)
                    : null;
                const tickState =
                  distance === 0
                    ? 'hovered'
                    : activeTab === tab.id
                      ? 'active'
                      : distance === 1
                        ? 'neighbor'
                        : 'far';
                return (
                  <React.Fragment key={tab.id}>
                    <span
                      className={`beread-settings-tick-major is-${tickState}`}
                      style={{
                        top: `${index * SETTINGS_NAV_PITCH + (SETTINGS_NAV_ROW_HEIGHT - 2) / 2}px`,
                      }}
                    />
                    {index < visibleNavTabs.length - 1 && (
                      <span
                        className="beread-settings-tick-minor"
                        style={{
                          top: `${index * SETTINGS_NAV_PITCH + SETTINGS_NAV_ROW_HEIGHT + (SETTINGS_NAV_ROW_GAP - 1.5) / 2}px`,
                        }}
                      />
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          </nav>

          <div
            className="beread-settings-tray-footer"
            title={vaultPath || '文档始终以纯本地 Markdown 文件存储在文件系统中'}
          >
            <span
              className={`beread-settings-footer-dot ${footerDotClass}`}
              aria-hidden="true"
            />
            <span className="beread-settings-footer-text">{footerText}</span>
          </div>
        </div>
      </div>

      <div ref={detailScrollRef} className="beread-settings-detail-scroll">
        <div className="beread-settings-detail-inner">
          {activeTab === 'appearance' && (
            <SettingsPanel title="外观">
              <SettingsSection title="明暗模式">
                <SettingsRow
                  label="界面外观"
                  description="切换浅色或深色界面，或自动跟随 macOS 系统设置"
                >
                  <SettingsSegmentedSelect
                    options={COLOR_OPTIONS}
                    value={colorMode}
                    ariaLabel="明暗模式"
                    onChange={(mode) => useVaultStore.getState().setColorMode(mode)}
                  />
                </SettingsRow>
              </SettingsSection>

              <SettingsSection title="页面与顶栏">
                <SettingsRow label="页宽" description="控制正文的最大宽度">
                  <SettingsSegmentedSelect
                    options={PAGE_WIDTH_OPTIONS}
                    value={pageWidth}
                    ariaLabel="页宽"
                    onChange={(width) => useVaultStore.getState().setPageWidth(width)}
                  />
                </SettingsRow>

                <SettingsRow
                  label="窗口不透明度"
                  description="主窗口背景可调，侧栏保持相对稳定；0% 为透明磨砂，100% 为实色背景"
                >
                  <PanelOpacityControl open={open} />
                </SettingsRow>

                <SettingsRow
                  label="顶栏自动隐藏"
                  description="向下滚动阅读时自动收起顶栏，上滚或光标移至顶部边缘时重新显示"
                >
                  <SettingsToggle
                    checked={topBarAutoHide}
                    ariaLabel="顶栏自动隐藏"
                    onChange={(v) => useVaultStore.getState().setTopBarAutoHide(v)}
                  />
                </SettingsRow>
              </SettingsSection>
            </SettingsPanel>
          )}

          {activeTab === 'ai' && (
            <SettingsPanel title="AI 助手">
              <SettingsSection title="默认后端">
                <SettingsRow
                  alignTop
                  label={
                    <span className="beread-vault-title-line">
                      <span>默认助手</span>
                      {providers.length > 0 && selectedProviderOption && (
                        <span
                          className={`beread-sync-status-inline${selectedProviderOption.available ? ' is-connected' : ''}`}
                        >
                          <span
                            className={`beread-sync-status-dot${selectedProviderOption.available ? ' is-connected' : ''}`}
                            style={
                              selectedProviderOption.available
                                ? undefined
                                : {
                                    backgroundColor: 'var(--beread-text-tertiary)',
                                    opacity: 0.45,
                                  }
                            }
                            aria-hidden="true"
                          />
                          <span>
                            {selectedProviderOption.available
                              ? '已就绪'
                              : selectedProviderOption.id === 'builtin' ||
                                  (selectedProviderOption.id === 'custom_acp' &&
                                    !customAcpCommand.trim())
                                ? '未配置'
                                : '未检测到'}
                          </span>
                        </span>
                      )}
                    </span>
                  }
                  description="选择执行文档问答与编辑的内置或本地助手后端"
                  extraInfo={
                    isRefreshingProviders && providers.length === 0 ? (
                      <div className="beread-settings-row-desc">
                        正在检测本机可用助手…
                      </div>
                    ) : providers.length > 0 && selectedProviderOption ? (
                      selectedProviderOption.available ? (
                        <div
                          className="beread-settings-row-desc"
                          title={selectedProviderOption.binaryPath}
                        >
                          {selectedProviderOption.binaryPath ? (
                            <>
                              路径：<code>{selectedProviderOption.binaryPath}</code>
                              {selectedProviderOption.version
                                ? ` · ${selectedProviderOption.version}`
                                : ''}
                            </>
                          ) : selectedProviderOption.id === 'builtin' &&
                            aiProvidersConfig?.builtin ? (
                            `当前提供方：${getBuiltinVendorMeta(aiProvidersConfig.builtin.vendor).label}${
                              aiProvidersConfig.builtin.defaultModel
                                ? ` · ${aiProvidersConfig.builtin.defaultModel}`
                                : ''
                            }`
                          ) : (
                            '已就绪，可用于当前工作区对话'
                          )}
                        </div>
                      ) : (
                        <div className="beread-settings-row-desc">
                          {formatProviderUnavailableHint(selectedProviderOption.id)}
                        </div>
                      )
                    ) : undefined
                  }
                >
                  <div className="beread-diag-row-actions">
                    <SettingsSelectButton
                      buttonRef={providerBtnRef}
                      label={activeProviderLabel}
                      ariaLabel="默认助手"
                      open={openAiMenu?.kind === 'provider'}
                      disabled={isAgentStreaming}
                      title={
                        isAgentStreaming
                          ? 'AI 正在回复，完成后可切换默认助手'
                          : undefined
                      }
                      onClick={(e) => toggleAiMenu('provider', e)}
                    />
                    <SettingsButton
                      disabled={isRefreshingProviders || isAgentStreaming}
                      onClick={() => {
                        void handleRefreshProviders();
                      }}
                    >
                      {isRefreshingProviders ? '检测中…' : '重新检测'}
                    </SettingsButton>
                  </div>
                </SettingsRow>

                {activeProvider === 'builtin' && (
                  <div
                    className="beread-s3-flat-block beread-ai-config-block"
                    aria-label="内置助手模型服务配置"
                  >
                    <div className="beread-ai-vendor-group">
                      <span className="beread-s3-field-label">服务提供方</span>
                      <div
                        className="beread-s3-preset-pills"
                        role="radiogroup"
                        aria-label="服务提供方"
                      >
                        {BUILTIN_VENDORS.map((vendorMeta) => {
                          const isSelected = builtinVendor === vendorMeta.id;
                          return (
                            <button
                              key={vendorMeta.id}
                              type="button"
                              role="radio"
                              aria-checked={isSelected}
                              className={`beread-s3-preset-pill${isSelected ? ' is-active' : ''}`}
                              disabled={
                                isOpenRouterAuthorizing ||
                                isSavingBuiltin ||
                                isTestingBuiltin ||
                                isAgentStreaming
                              }
                              onClick={() => handleSelectBuiltinVendor(vendorMeta.id)}
                            >
                              {vendorMeta.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {builtinVendor === 'openrouter' && (
                      <div className="beread-ai-openrouter-section">
                        <div className="beread-ai-oauth-bar">
                          {isOpenRouterAuthorizing ? (
                            <>
                              <span className="beread-sync-status-inline is-syncing">
                                <span
                                  className="beread-sync-status-dot is-syncing"
                                  aria-hidden="true"
                                />
                                <span>正在等待浏览器完成授权…</span>
                              </span>
                              <div className="beread-ai-oauth-actions">
                                <SettingsButton
                                  onClick={() => {
                                    void handleCancelOpenRouterPkceLogin();
                                  }}
                                >
                                  取消
                                </SettingsButton>
                              </div>
                            </>
                          ) : selectedBuiltinVendorStatus?.authMethod ===
                              'openrouter_pkce' &&
                            selectedBuiltinVendorStatus.hasApiKey ? (
                            <>
                              <span className="beread-sync-status-inline is-connected beread-ai-oauth-status">
                                <span
                                  className="beread-sync-status-dot is-connected"
                                  aria-hidden="true"
                                />
                                <span>
                                  {selectedBuiltinVendorStatus.maskedApiKey
                                    ? `已通过 OpenRouter 授权 · ${selectedBuiltinVendorStatus.maskedApiKey}`
                                    : '已通过 OpenRouter 授权'}
                                </span>
                              </span>
                              <div className="beread-ai-oauth-actions">
                                <SettingsButton
                                  disabled={
                                    isTestingBuiltin ||
                                    isSavingBuiltin ||
                                    isAgentStreaming
                                  }
                                  onClick={() => {
                                    void handleTestBuiltinConnection();
                                  }}
                                >
                                  {isTestingBuiltin ? '测试中…' : '测试连接'}
                                </SettingsButton>
                                <SettingsButton
                                  disabled={
                                    isSavingBuiltin ||
                                    isTestingBuiltin ||
                                    isAgentStreaming
                                  }
                                  onClick={() => {
                                    void handleStartOpenRouterPkceLogin();
                                  }}
                                >
                                  重新授权
                                </SettingsButton>
                                <SettingsButton
                                  disabled={
                                    isSavingBuiltin ||
                                    isTestingBuiltin ||
                                    isAgentStreaming
                                  }
                                  onClick={() => {
                                    void handleDisconnectOpenRouter();
                                  }}
                                >
                                  断开
                                </SettingsButton>
                              </div>
                            </>
                          ) : (
                            <>
                              <div className="beread-s3-smart-bar-info">
                                <div className="beread-s3-smart-bar-title">
                                  OpenRouter 一键授权
                                </div>
                                <div className="beread-s3-smart-bar-desc">
                                  在浏览器中登录 OpenRouter 即可自动获取安全密钥，无需手动复制
                                </div>
                              </div>
                              <div className="beread-ai-oauth-actions">
                                <SettingsButton
                                  variant="primary"
                                  disabled={
                                    isSavingBuiltin ||
                                    isTestingBuiltin ||
                                    isAgentStreaming
                                  }
                                  onClick={() => {
                                    void handleStartOpenRouterPkceLogin();
                                  }}
                                >
                                  通过 OpenRouter 一键登录
                                </SettingsButton>
                              </div>
                            </>
                          )}
                        </div>

                        <button
                          type="button"
                          className="beread-s3-advanced-toggle"
                          aria-expanded={showOpenRouterManualKey}
                          onClick={() =>
                            setShowOpenRouterManualKey((prev) => !prev)
                          }
                        >
                          <ChevronRightSmallIcon
                            size={11}
                            className={`beread-s3-advanced-chevron${showOpenRouterManualKey ? ' is-open' : ''}`}
                          />
                          <span>手动填写 API Key</span>
                        </button>
                      </div>
                    )}

                    {builtinVendor === 'ollama' ? (
                      <div className="beread-s3-form-grid">
                        <div className="beread-s3-field-row-2col">
                          <div className="beread-s3-field">
                            <label
                              htmlFor="beread-builtin-base-url"
                              className="beread-s3-field-label"
                            >
                              服务地址
                            </label>
                            <input
                              id="beread-builtin-base-url"
                              type="text"
                              className="beread-s3-input is-mono"
                              value={builtinBaseUrl}
                              placeholder="http://127.0.0.1:11434/v1"
                              autoComplete="off"
                              spellCheck={false}
                              onChange={(e) => {
                                setBuiltinBaseUrl(e.target.value);
                                setBuiltinFeedback(null);
                              }}
                            />
                          </div>
                          <div className="beread-s3-field">
                            <label
                              htmlFor="beread-builtin-default-model"
                              className="beread-s3-field-label"
                            >
                              默认模型（可选）
                            </label>
                            <input
                              id="beread-builtin-default-model"
                              type="text"
                              className="beread-s3-input is-mono"
                              value={builtinDefaultModel}
                              placeholder={
                                activeBuiltinVendorMeta.defaultModelPlaceholder
                              }
                              autoComplete="off"
                              spellCheck={false}
                              onChange={(e) => {
                                setBuiltinDefaultModel(e.target.value);
                                setBuiltinFeedback(null);
                              }}
                            />
                          </div>
                        </div>

                        <div className="beread-ai-config-actions">
                          <SettingsButton
                            disabled={
                              isSavingBuiltin ||
                              isTestingBuiltin ||
                              isAgentStreaming
                            }
                            onClick={() => {
                              void handleSaveBuiltinConfig();
                            }}
                          >
                            {isSavingBuiltin ? '保存中…' : '保存'}
                          </SettingsButton>
                          <SettingsButton
                            variant="primary"
                            disabled={
                              isTestingBuiltin ||
                              isSavingBuiltin ||
                              isAgentStreaming
                            }
                            onClick={() => {
                              void handleTestBuiltinConnection();
                            }}
                          >
                            {isTestingBuiltin ? '连接检测中…' : '测试连接并刷新模型'}
                          </SettingsButton>
                        </div>
                      </div>
                    ) : builtinVendor !== 'openrouter' ||
                      showOpenRouterManualKey ? (
                      <div className="beread-s3-form-grid">
                        <div className="beread-s3-field">
                          <div className="beread-ai-field-head">
                            <label
                              htmlFor="beread-builtin-api-key"
                              className="beread-s3-field-label"
                            >
                              API Key
                            </label>
                            {selectedBuiltinVendorStatus?.hasApiKey &&
                              (builtinClearApiKey ? (
                                <button
                                  type="button"
                                  className="beread-ai-inline-link"
                                  onClick={() => {
                                    setBuiltinClearApiKey(false);
                                    setBuiltinFeedback(null);
                                  }}
                                >
                                  撤销清空
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="beread-ai-inline-link"
                                  onClick={() => {
                                    setBuiltinClearApiKey(true);
                                    setBuiltinApiKeyDraft('');
                                    setBuiltinFeedback(null);
                                  }}
                                >
                                  清空密钥
                                </button>
                              ))}
                          </div>
                          <div className="beread-s3-secret-wrap">
                            <input
                              id="beread-builtin-api-key"
                              type={showBuiltinApiKey ? 'text' : 'password'}
                              className="beread-s3-input is-mono"
                              value={builtinApiKeyDraft}
                              placeholder={
                                selectedBuiltinVendorStatus?.hasApiKey &&
                                !builtinClearApiKey
                                  ? selectedBuiltinVendorStatus.maskedApiKey
                                    ? `已保存：${selectedBuiltinVendorStatus.maskedApiKey}（留空保持不变）`
                                    : '已保存 API Key（留空保持不变）'
                                  : activeBuiltinVendorMeta.apiKeyPlaceholder ||
                                    '请输入 API Key'
                              }
                              autoComplete="off"
                              spellCheck={false}
                              onChange={(e) => {
                                setBuiltinApiKeyDraft(e.target.value);
                                if (e.target.value.trim()) {
                                  setBuiltinClearApiKey(false);
                                }
                                setBuiltinFeedback(null);
                              }}
                            />
                            <button
                              type="button"
                              className="beread-s3-secret-toggle"
                              onClick={() =>
                                setShowBuiltinApiKey((prev) => !prev)
                              }
                            >
                              {showBuiltinApiKey ? '隐藏' : '显示'}
                            </button>
                          </div>
                          {builtinClearApiKey && (
                            <div className="beread-s3-field-hint is-warn">
                              点击「保存」后将清除已保存的 API Key
                            </div>
                          )}
                        </div>

                        {builtinVendor === 'custom_openai' ? (
                          <div className="beread-s3-field">
                            <label
                              htmlFor="beread-builtin-base-url"
                              className="beread-s3-field-label"
                            >
                              接口地址
                            </label>
                            <input
                              id="beread-builtin-base-url"
                              type="text"
                              className="beread-s3-input is-mono"
                              value={builtinBaseUrl}
                              placeholder="https://api.example.com/v1"
                              autoComplete="off"
                              spellCheck={false}
                              onChange={(e) => {
                                setBuiltinBaseUrl(e.target.value);
                                setBuiltinFeedback(null);
                              }}
                            />
                          </div>
                        ) : (
                          <div className="beread-ai-endpoint-row">
                            <button
                              type="button"
                              className="beread-s3-advanced-toggle"
                              aria-expanded={showBuiltinBaseUrl}
                              onClick={() =>
                                setShowBuiltinBaseUrl((prev) => !prev)
                              }
                            >
                              <ChevronRightSmallIcon
                                size={11}
                                className={`beread-s3-advanced-chevron${showBuiltinBaseUrl ? ' is-open' : ''}`}
                              />
                              <span>接口地址</span>
                              {!showBuiltinBaseUrl && (
                                <span className="beread-ai-endpoint-preview">
                                  {builtinBaseUrl ||
                                    activeBuiltinVendorMeta.defaultBaseUrl}
                                </span>
                              )}
                            </button>
                            {showBuiltinBaseUrl && (
                              <div className="beread-s3-field">
                                <label
                                  htmlFor="beread-builtin-base-url"
                                  className="beread-s3-field-label"
                                >
                                  接口地址
                                </label>
                                <input
                                  id="beread-builtin-base-url"
                                  type="text"
                                  className="beread-s3-input is-mono"
                                  value={builtinBaseUrl}
                                  placeholder={
                                    activeBuiltinVendorMeta.defaultBaseUrl
                                  }
                                  autoComplete="off"
                                  spellCheck={false}
                                  onChange={(e) => {
                                    setBuiltinBaseUrl(e.target.value);
                                    setBuiltinFeedback(null);
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        )}

                        <div className="beread-s3-field">
                          <label
                            htmlFor="beread-builtin-default-model"
                            className="beread-s3-field-label"
                          >
                            默认模型（可选）
                          </label>
                          <input
                            id="beread-builtin-default-model"
                            type="text"
                            className="beread-s3-input is-mono"
                            value={builtinDefaultModel}
                            placeholder={
                              activeBuiltinVendorMeta.defaultModelPlaceholder
                            }
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(e) => {
                              setBuiltinDefaultModel(e.target.value);
                              setBuiltinFeedback(null);
                            }}
                          />
                        </div>

                        <div className="beread-ai-config-actions">
                          <SettingsButton
                            disabled={
                              isTestingBuiltin ||
                              isSavingBuiltin ||
                              isOpenRouterAuthorizing ||
                              isAgentStreaming
                            }
                            onClick={() => {
                              void handleTestBuiltinConnection();
                            }}
                          >
                            {isTestingBuiltin ? '测试中…' : '测试连接'}
                          </SettingsButton>
                          <SettingsButton
                            variant="primary"
                            disabled={
                              isSavingBuiltin ||
                              isTestingBuiltin ||
                              isOpenRouterAuthorizing ||
                              isAgentStreaming
                            }
                            onClick={() => {
                              void handleSaveBuiltinConfig();
                            }}
                          >
                            {isSavingBuiltin ? '保存中…' : '保存'}
                          </SettingsButton>
                        </div>
                      </div>
                    ) : null}

                    {builtinFeedback && (
                      <div
                        className={`beread-s3-notice is-${builtinFeedback.tone}`}
                        role={builtinFeedback.tone === 'error' ? 'alert' : 'status'}
                      >
                        {builtinFeedback.message}
                      </div>
                    )}
                  </div>
                )}

                {activeProvider === 'custom_acp' && (
                  <div
                    className="beread-s3-flat-block beread-ai-config-block"
                    aria-label="自定义 ACP 助手配置"
                  >
                    <div className="beread-s3-form-grid">
                      <div className="beread-s3-field-row-2col">
                        <div className="beread-s3-field">
                          <label
                            htmlFor="beread-custom-acp-cmd"
                            className="beread-s3-field-label"
                          >
                            可执行文件 / 命令
                          </label>
                          <input
                            id="beread-custom-acp-cmd"
                            type="text"
                            className="beread-s3-input is-mono"
                            value={customAcpCommand}
                            placeholder="如 goose 或 /opt/homebrew/bin/kiro-cli"
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(e) => {
                              setCustomAcpCommand(e.target.value);
                              setCustomAcpFeedback(null);
                            }}
                          />
                        </div>
                        <div className="beread-s3-field">
                          <label
                            htmlFor="beread-custom-acp-args"
                            className="beread-s3-field-label"
                          >
                            启动参数
                          </label>
                          <input
                            id="beread-custom-acp-args"
                            type="text"
                            className="beread-s3-input is-mono"
                            value={customAcpArgs}
                            placeholder="空格分隔，如 acp 或 --acp --stdio"
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(e) => {
                              setCustomAcpArgs(e.target.value);
                              setCustomAcpFeedback(null);
                            }}
                          />
                        </div>
                      </div>

                      <div className="beread-s3-field">
                        <label
                          htmlFor="beread-custom-acp-label"
                          className="beread-s3-field-label"
                        >
                          显示名称（可选）
                        </label>
                        <input
                          id="beread-custom-acp-label"
                          type="text"
                          className="beread-s3-input"
                          value={customAcpDisplayLabel}
                          placeholder="留空默认显示“自定义 ACP 助手”"
                          autoComplete="off"
                          onChange={(e) => {
                            setCustomAcpDisplayLabel(e.target.value);
                            setCustomAcpFeedback(null);
                          }}
                        />
                      </div>

                      <div className="beread-ai-config-actions">
                        <SettingsButton
                          variant="primary"
                          disabled={isSavingCustomAcp || isAgentStreaming}
                          onClick={() => {
                            void handleSaveCustomAcp();
                          }}
                        >
                          {isSavingCustomAcp ? '保存并检测中…' : '保存并检测'}
                        </SettingsButton>
                      </div>
                    </div>

                    {customAcpFeedback && (
                      <div
                        className={`beread-s3-notice is-${customAcpFeedback.tone}`}
                        role={customAcpFeedback.tone === 'error' ? 'alert' : 'status'}
                      >
                        {customAcpFeedback.message}
                      </div>
                    )}
                  </div>
                )}

                <SettingsRow
                  label="访问权限"
                  description={
                    activeProvider === 'builtin'
                      ? '内置微内核助手仅读写当前库文档，不执行本地终端命令'
                      : '控制 AI 助手是否可访问当前库以外的外部目录及执行本地命令'
                  }
                >
                  <SettingsSelectButton
                    buttonRef={permissionBtnRef}
                    label={activePermissionLabel}
                    ariaLabel="访问权限"
                    open={openAiMenu?.kind === 'permission'}
                    disabled={isAgentStreaming}
                    title={
                      isAgentStreaming
                        ? 'AI 正在回复，完成后可切换访问权限'
                        : undefined
                    }
                    onClick={(e) => toggleAiMenu('permission', e)}
                  />
                </SettingsRow>
              </SettingsSection>

              <SettingsSection title="展示方式">
                <SettingsRow
                  label="默认展示位置"
                  description="启动应用或恢复默认状态时 AI 助手的初始位置；当前会话中仍可在面板顶栏临时切换"
                >
                  <SettingsSegmentedSelect
                    options={ASSISTANT_LAYOUT_OPTIONS}
                    value={defaultAssistantLayout ?? 'floating'}
                    ariaLabel="默认展示位置"
                    onChange={(layout) =>
                      useAgentStore.getState().setDefaultAssistantLayout(layout)
                    }
                  />
                </SettingsRow>
              </SettingsSection>

              <SettingsSection title="对话与快照缓存">
                <SettingsStorageRow
                  alignTop
                  label="AI 对话历史"
                  stat={formatStorageStat(vaultPath, chatUsage, '会话文件')}
                  note="保存在本地应用目录，不写入 Vault；默认最多保留 50 个会话或 30 天记录"
                >
                  <SettingsInlineConfirmAction
                    confirming={confirmClearChat}
                    busy={isClearingChat}
                    triggerLabel="清理对话历史"
                    triggerDisabled={
                      !hasClearableUsage(vaultPath, chatUsage) || isClearingChat
                    }
                    onRequestConfirm={() => setConfirmClearChat(true)}
                    onConfirm={() => {
                      void runStorageClear(
                        isClearingChat,
                        setIsClearingChat,
                        setChatUsage,
                        setConfirmClearChat,
                        '清理 AI 对话历史失败',
                        () =>
                          useAgentStore
                            .getState()
                            .clearAllVaultConversations(vaultPath)
                      );
                    }}
                    onCancel={() => setConfirmClearChat(false)}
                  />
                </SettingsStorageRow>

                <SettingsStorageRow
                  alignTop
                  label="AI 撤销快照"
                  stat={formatStorageStat(vaultPath, snapshotUsage, '文件')}
                  note="保存在本地应用目录，不写入 Vault；仅记录被修改文件的增量快照，自动按最近 20 轮、7 天或 100 MB 上限清理"
                >
                  <SettingsInlineConfirmAction
                    confirming={confirmClearSnapshots}
                    busy={isClearingSnapshots}
                    triggerLabel="清理快照"
                    triggerDisabled={
                      !hasClearableUsage(vaultPath, snapshotUsage) ||
                      isClearingSnapshots ||
                      isAgentStreaming
                    }
                    confirmDisabled={isClearingSnapshots || isAgentStreaming}
                    cancelDisabled={isClearingSnapshots}
                    title={
                      isAgentStreaming
                        ? 'AI 正在回复，完成后可清理撤销快照'
                        : undefined
                    }
                    onRequestConfirm={() => setConfirmClearSnapshots(true)}
                    onConfirm={() => {
                      if (isAgentStreaming) return;
                      void runStorageClear(
                        isClearingSnapshots,
                        setIsClearingSnapshots,
                        setSnapshotUsage,
                        setConfirmClearSnapshots,
                        '清理 AI 撤销快照失败',
                        async () => {
                          const usage = await bridge.clearSnapshotStorage(vaultPath);
                          useAgentStore.getState().clearVaultSnapshotRevertState(vaultPath);
                          return usage;
                        }
                      );
                    }}
                    onCancel={() => setConfirmClearSnapshots(false)}
                  />
                </SettingsStorageRow>

                <SettingsNotice tone="error" lines={storageFeedback} />
              </SettingsSection>
            </SettingsPanel>
          )}

          {activeTab === 'vault' && (
            <SettingsPanel title="Vault 管理">
              {!selectedVaultItem ? (
                <SettingsSection title="工作库">
                  <SettingsRow
                    label="尚未添加工作库"
                    description="选择一个本地 Markdown 目录作为工作库"
                  >
                    <SettingsButton
                      variant="primary"
                      onClick={() => {
                        void handleAddVault();
                      }}
                    >
                      添加 Vault…
                    </SettingsButton>
                  </SettingsRow>
                </SettingsSection>
              ) : (
                <>
                  <SettingsSection title="工作库">
                    <SettingsRow
                      label={
                        <span className="beread-vault-title-line">
                          <span className="beread-vault-name">
                            {selectedVaultItem.name}
                          </span>
                          <span
                            className={`beread-vault-state-tag${selectedVaultItem.isCurrent ? ' is-current' : ' is-preview'}`}
                          >
                            {selectedVaultItem.isCurrent
                              ? '当前工作库'
                              : '正在配置'}
                          </span>
                          {!selectedVaultItem.exists && (
                            <span className="beread-vault-state-tag is-danger">
                              目录不存在
                            </span>
                          )}
                        </span>
                      }
                      description={
                        <span title={selectedVaultItem.path}>
                          {selectedVaultItem.condensedPath}
                        </span>
                      }
                    >
                      <div
                        className="beread-vault-picker-anchor"
                        ref={vaultPopoverContainerRef}
                      >
                        {!selectedVaultItem.isCurrent && (
                          <SettingsButton
                            variant="primary"
                            disabled={isSwitchingVault}
                            onClick={() => {
                              void switchVault(selectedVaultItem.path);
                            }}
                          >
                            切换至此库
                          </SettingsButton>
                        )}

                        <SettingsButton
                          aria-label={
                            selectedVaultItem.isPinned
                              ? `取消固定 ${selectedVaultItem.name}`
                              : `固定 ${selectedVaultItem.name}`
                          }
                          aria-pressed={selectedVaultItem.isPinned}
                          title={
                            selectedVaultItem.isPinned
                              ? selectedVaultItem.pinShortcut
                                ? `已固定「${selectedVaultItem.name}」（${selectedVaultItem.pinShortcut} 快捷键直达）· 点击取消`
                                : `已固定「${selectedVaultItem.name}」· 点击取消`
                              : pinnedVaultJumpDisplay
                                ? `固定「${selectedVaultItem.name}」（分配 ${pinnedVaultJumpDisplay} 快捷键）`
                                : `固定「${selectedVaultItem.name}」`
                          }
                          onClick={() => togglePinVault(selectedVaultItem.path)}
                        >
                          {selectedVaultItem.isPinned
                            ? selectedVaultItem.pinShortcut
                              ? `已固定 · ${selectedVaultItem.pinShortcut}`
                              : '已固定'
                            : '固定'}
                        </SettingsButton>

                        <button
                          ref={vaultPopoverTriggerRef}
                          type="button"
                          className={`beread-provider-picker-btn beread-vault-picker-btn${vaultPopoverOpen ? ' is-open' : ''}`}
                          aria-haspopup="dialog"
                          aria-expanded={vaultPopoverOpen}
                          onClick={() => setVaultPopoverOpen((prev) => !prev)}
                        >
                          <span>{`切换工作库 (${knownVaultItems.length})`}</span>
                          <ChevronDownIcon size={12} />
                        </button>

                        <SettingsButton
                          aria-label="添加 Vault"
                          title="添加 Vault…"
                          onClick={() => {
                            void handleAddVault();
                          }}
                        >
                          添加…
                        </SettingsButton>

                        {vaultPopoverOpen && (
                          <div
                            className="beread-vault-popover"
                            role="dialog"
                            aria-label="全部工作库"
                          >
                            <div className="beread-vault-popover-head">
                              <span>{`全部工作库 · ${knownVaultItems.length}`}</span>
                              <span>
                                {pinnedVaultJumpDisplay
                                  ? `点击配置 · ${pinnedVaultJumpDisplay} 快捷切换`
                                  : '点击配置工作库'}
                              </span>
                            </div>

                            <div
                              className="beread-vault-popover-list"
                              role="listbox"
                              aria-label="已添加的 Vault"
                            >
                              {knownVaultItems.map((item) => {
                                const isSelected =
                                  item.path === effectiveSelectedVaultPath;
                                const rowSyncModeLabel =
                                  getVaultSyncModeLabel(item);
                                return (
                                  <div
                                    key={item.path}
                                    role="option"
                                    aria-selected={isSelected}
                                    tabIndex={0}
                                    className={`beread-vault-popover-row${isSelected ? ' is-selected' : ''}`}
                                    onClick={() => {
                                      setSelectedVaultPath(item.path);
                                      setVaultPopoverOpen(false);
                                    }}
                                    onKeyDown={(e) => {
                                      if (
                                        e.target === e.currentTarget &&
                                        (e.key === 'Enter' || e.key === ' ')
                                      ) {
                                        e.preventDefault();
                                        setSelectedVaultPath(item.path);
                                        setVaultPopoverOpen(false);
                                      }
                                    }}
                                  >
                                    <div className="beread-vault-popover-meta">
                                      <div className="beread-vault-popover-name-line">
                                        <span className="beread-vault-popover-name">
                                          {item.name}
                                        </span>
                                        <span className="beread-vault-popover-mode">
                                          {rowSyncModeLabel}
                                        </span>
                                        {!item.exists && (
                                          <span className="beread-vault-state-tag is-danger">
                                            目录不存在
                                          </span>
                                        )}
                                      </div>
                                      <span
                                        className="beread-vault-popover-path"
                                        title={item.path}
                                      >
                                        {item.condensedPath}
                                      </span>
                                    </div>

                                    <div
                                      className="beread-vault-popover-actions"
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      {item.isCurrent ? (
                                        <span
                                          className="beread-vault-popover-current"
                                          title="当前工作库"
                                        >
                                          当前
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          className="beread-vault-popover-act"
                                          disabled={isSwitchingVault}
                                          title={`切换至此库：${item.name}`}
                                          onClick={() => {
                                            setVaultPopoverOpen(false);
                                            void switchVault(item.path);
                                          }}
                                        >
                                          使用
                                        </button>
                                      )}

                                      <button
                                        type="button"
                                        className={`beread-vault-popover-act${item.isPinned ? ' is-active' : ''}`}
                                        title={
                                          item.isPinned
                                            ? item.pinShortcut
                                              ? `已固定「${item.name}」（${item.pinShortcut}）· 点击取消`
                                              : `已固定「${item.name}」· 点击取消`
                                            : pinnedVaultJumpDisplay
                                              ? `固定「${item.name}」（分配 ${pinnedVaultJumpDisplay}）`
                                              : `固定「${item.name}」`
                                        }
                                        aria-label={
                                          item.isPinned
                                            ? `取消固定 ${item.name}`
                                            : `固定 ${item.name}`
                                        }
                                        aria-pressed={item.isPinned}
                                        onClick={() =>
                                          togglePinVault(item.path)
                                        }
                                      >
                                        {item.isPinned
                                          ? (item.pinShortcut ?? '已固定')
                                          : '固定'}
                                      </button>

                                      {!item.isCurrent && (
                                        <button
                                          type="button"
                                          className="beread-vault-popover-remove"
                                          title={`从列表移除「${item.name}」（不删本地文件）`}
                                          aria-label={`移除 ${item.name}`}
                                          onClick={() =>
                                            removeRecentVault(item.path)
                                          }
                                        >
                                          <CloseIcon size={11} />
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>

                            <div className="beread-vault-popover-foot">
                              <button
                                type="button"
                                className="beread-vault-popover-add"
                                onClick={() => {
                                  void handleAddVault();
                                }}
                              >
                                添加本地 Vault…
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </SettingsRow>
                  </SettingsSection>

                  <SettingsSection title="数据同步">
                    <SettingsRow label="同步方式" description={syncModeRowDesc}>
                      <SettingsSegmentedSelect
                        ariaLabel="同步引擎"
                        value={selectedSyncMode}
                        disabled={!effectiveSelectedVaultPath}
                        options={SYNC_MODE_OPTIONS}
                        onChange={(mode) => {
                          if (effectiveSelectedVaultPath) {
                            setVaultSyncMode?.(
                              effectiveSelectedVaultPath,
                              mode
                            );
                          }
                        }}
                      />
                    </SettingsRow>

                    {selectedSyncMode === 'git' && (
                      <SettingsRow
                        label={
                          <span className="beread-vault-title-line">
                            <span>Git 状态</span>
                            {selectedGitStatus?.isRepo ? (
                              <span className="beread-vault-inline-meta">
                                {selectedGitStatus.branch || 'HEAD'}
                              </span>
                            ) : !isLoadingSelectedGit ? (
                              <span className="beread-vault-state-tag is-preview">
                                未初始化
                              </span>
                            ) : null}
                          </span>
                        }
                        description={
                          <span
                            className={
                              isGitSyncError
                                ? 'beread-settings-row-error'
                                : undefined
                            }
                            role={isGitSyncError ? 'alert' : undefined}
                          >
                            {gitStatusDesc}
                          </span>
                        }
                      >
                        <SettingsButton
                          disabled={
                            !selectedGitStatus?.isRepo ||
                            isSyncing ||
                            isLoadingSelectedGit
                          }
                          onClick={() => {
                            void handleSyncNow();
                          }}
                        >
                          {isSyncing ? '同步中…' : '立即同步'}
                        </SettingsButton>
                      </SettingsRow>
                    )}

                    {selectedSyncMode === 's3' && effectiveSelectedVaultPath && (
                      <>
                        {activeRecoveryKey && s3Config && !isEditingS3 && (
                          <div className="beread-s3-flat-block">
                            <div
                              className="beread-s3-recovery-card"
                              role="region"
                              aria-label="恢复密钥备份"
                            >
                            <div className="beread-s3-recovery-head">
                              <div className="beread-s3-recovery-title-row">
                                <span className="beread-s3-recovery-title">
                                  请备份一次性恢复密钥
                                </span>
                                <span className="beread-s3-enc-badge is-e2ee">
                                  仅显示一次
                                </span>
                              </div>
                              <p className="beread-s3-recovery-note">
                                遗忘密码时可用恢复密钥重置；且本地文件夹中的 .md 原文始终以明文完整保留在您的设备上。
                              </p>
                            </div>

                            <div className="beread-s3-recovery-code-box">
                              <code className="beread-s3-recovery-code">
                                {activeRecoveryKey}
                              </code>
                            </div>

                            <div className="beread-s3-recovery-actions">
                              <div className="beread-s3-recovery-actions-left">
                                <SettingsButton
                                  onClick={() => {
                                    void handleCopyRecoveryKey();
                                  }}
                                >
                                  {copiedRecoveryKey ? (
                                    <CheckmarkIcon size={13} />
                                  ) : (
                                    <CopyIcon size={13} />
                                  )}
                                  <span>
                                    {copiedRecoveryKey
                                      ? '已复制恢复密钥'
                                      : '复制恢复密钥'}
                                  </span>
                                </SettingsButton>
                                <SettingsButton
                                  onClick={handleDownloadRecoveryKeyTxt}
                                >
                                  下载恢复密钥 (.txt)
                                </SettingsButton>
                              </div>

                              <SettingsButton
                                variant="primary"
                                onClick={handleDismissRecoveryKey}
                              >
                                我已妥善保存
                              </SettingsButton>
                            </div>
                          </div>
                        </div>
                        )}

                        {isLoadingS3Config ? (
                          <SettingsRow
                            label="连接状态"
                            description="正在读取 S3 同步配置…"
                          />
                        ) : s3Config && !isEditingS3 ? (
                          <>
                            <SettingsRow
                              label={
                                <span className="beread-vault-title-line">
                                  <span>
                                    {
                                      getS3ProviderMeta(s3Config.provider)
                                        .displayName
                                    }
                                  </span>
                                  <span
                                    className={`beread-sync-status-inline ${
                                      selectedS3Status?.phase === 'error'
                                        ? 'is-error'
                                        : isSelectedS3Syncing
                                          ? 'is-syncing'
                                          : isConnectedE2eeLocked
                                            ? 'is-locked'
                                            : 'is-connected'
                                    }`}
                                  >
                                    <span
                                      className="beread-sync-status-dot"
                                      aria-hidden="true"
                                    />
                                    <span>
                                      {selectedS3Status?.phase === 'error'
                                        ? '同步异常'
                                        : isSelectedS3Syncing
                                          ? '同步中…'
                                          : isConnectedE2eeLocked
                                            ? '待解锁'
                                            : '已连接'}
                                    </span>
                                  </span>
                                  {connectedEncryptionMode === 'e2ee' && (
                                    <span className="beread-vault-inline-meta">
                                      端到端加密
                                    </span>
                                  )}
                                </span>
                              }
                              description={`${s3Config.bucket}${
                                s3Config.prefix
                                  ? ` / ${s3Config.prefix.replace(/^\/+|\/+$/g, '')}`
                                  : ''
                              }`}
                              extraInfo={
                                (selectedS3Status?.phase === 'error' &&
                                  selectedS3Status.lastError) ||
                                s3ActionError ||
                                s3ActionSuccess ? (
                                  <>
                                    {selectedS3Status?.phase === 'error' &&
                                      selectedS3Status.lastError && (
                                        <div
                                          className="beread-settings-row-error"
                                          role="alert"
                                        >
                                          {selectedS3Status.lastError}
                                        </div>
                                      )}
                                    {s3ActionError && (
                                      <div
                                        className="beread-settings-row-error"
                                        role="alert"
                                      >
                                        {s3ActionError}
                                      </div>
                                    )}
                                    {s3ActionSuccess && (
                                      <div
                                        className="beread-sync-row-ok"
                                        role="status"
                                      >
                                        {s3ActionSuccess}
                                      </div>
                                    )}
                                  </>
                                ) : undefined
                              }
                            >
                              <div className="beread-diag-row-actions">
                                <SettingsButton
                                  disabled={
                                    isSelectedS3Syncing ||
                                    isConnectedE2eeLocked
                                  }
                                  title={
                                    isConnectedE2eeLocked
                                      ? '请先在下方解锁端到端加密密钥'
                                      : undefined
                                  }
                                  onClick={() => {
                                    void handleSyncS3Now();
                                  }}
                                >
                                  {isSelectedS3Syncing
                                    ? '同步中…'
                                    : '立即同步'}
                                </SettingsButton>

                                <SettingsButton onClick={handleEnterEditS3}>
                                  编辑
                                </SettingsButton>

                                <SettingsInlineConfirmAction
                                  confirming={confirmDisconnectS3}
                                  busy={isDisconnectingS3}
                                  triggerLabel="断开"
                                  confirmLabel="确认断开"
                                  busyLabel="断开中…"
                                  onRequestConfirm={() =>
                                    setConfirmDisconnectS3(true)
                                  }
                                  onConfirm={() => {
                                    void handleConfirmDisconnectS3();
                                  }}
                                  onCancel={() => setConfirmDisconnectS3(false)}
                                />
                              </div>
                            </SettingsRow>

                            {connectedEncryptionMode === 'e2ee' &&
                              isConnectedE2eeLocked && (
                                <div className="beread-s3-flat-block">
                                  <div
                                    className="beread-s3-inline-panel is-unlock"
                                    role="region"
                                    aria-label="解锁端到端加密"
                                  >
                                    <div className="beread-s3-inline-head">
                                      <span className="beread-s3-inline-title">
                                        端到端加密密钥待解锁
                                      </span>
                                      <div
                                        className="beread-s3-mini-switch"
                                        role="radiogroup"
                                        aria-label="解锁凭据类型"
                                      >
                                        <button
                                          type="button"
                                          role="radio"
                                          aria-checked={
                                            unlockKind === 'passphrase'
                                          }
                                          className={`beread-s3-mini-switch-btn${unlockKind === 'passphrase' ? ' is-active' : ''}`}
                                          onClick={() => {
                                            setUnlockKind('passphrase');
                                            setUnlockError(null);
                                          }}
                                        >
                                          加密密码
                                        </button>
                                        <button
                                          type="button"
                                          role="radio"
                                          aria-checked={
                                            unlockKind === 'recovery'
                                          }
                                          className={`beread-s3-mini-switch-btn${unlockKind === 'recovery' ? ' is-active' : ''}`}
                                          onClick={() => {
                                            setUnlockKind('recovery');
                                            setUnlockError(null);
                                          }}
                                        >
                                          恢复密钥
                                        </button>
                                      </div>
                                    </div>

                                    <div className="beread-s3-unlock-row">
                                      {unlockKind === 'recovery' ? (
                                        <input
                                          type="text"
                                          className="beread-s3-input is-mono"
                                          aria-label="恢复密钥"
                                          value={unlockRecoveryKey}
                                          placeholder="输入恢复密钥（BRK2-...）"
                                          autoComplete="off"
                                          spellCheck={false}
                                          onChange={(e) => {
                                            setUnlockRecoveryKey(
                                              e.target.value
                                            );
                                            setUnlockError(null);
                                          }}
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                              e.preventDefault();
                                              void handleUnlockE2ee();
                                            }
                                          }}
                                        />
                                      ) : (
                                        <div className="beread-s3-secret-wrap beread-s3-unlock-input-wrap">
                                          <input
                                            ref={unlockPassphraseInputRef}
                                            type={
                                              showUnlockSecret
                                                ? 'text'
                                                : 'password'
                                            }
                                            className="beread-s3-input"
                                            aria-label="加密密码"
                                            value={unlockPassphrase}
                                            placeholder="输入同步加密密码"
                                            autoComplete="off"
                                            spellCheck={false}
                                            onChange={(e) => {
                                              setUnlockPassphrase(
                                                e.target.value
                                              );
                                              setUnlockError(null);
                                            }}
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter') {
                                                e.preventDefault();
                                                void handleUnlockE2ee();
                                              }
                                            }}
                                          />
                                          <button
                                            type="button"
                                            className="beread-s3-secret-toggle"
                                            aria-label={
                                              showUnlockSecret
                                                ? '隐藏加密密码'
                                                : '显示加密密码'
                                            }
                                            onClick={() =>
                                              setShowUnlockSecret(
                                                (prev) => !prev
                                              )
                                            }
                                          >
                                            {showUnlockSecret ? '隐藏' : '显示'}
                                          </button>
                                        </div>
                                      )}

                                      <SettingsButton
                                        variant="primary"
                                        disabled={isUnlockingE2ee}
                                        onClick={() => {
                                          void handleUnlockE2ee();
                                        }}
                                      >
                                        {isUnlockingE2ee
                                          ? '解锁中…'
                                          : '解锁并同步'}
                                      </SettingsButton>
                                    </div>

                                    <label className="beread-s3-checkbox-row is-compact">
                                      <input
                                        type="checkbox"
                                        checked={unlockRememberDevice}
                                        onChange={(e) =>
                                          setUnlockRememberDevice(
                                            e.target.checked
                                          )
                                        }
                                      />
                                      <span>
                                        在此设备记住解锁状态（重启后自动同步）
                                      </span>
                                    </label>

                                    {unlockError && (
                                      <div
                                        className="beread-s3-notice is-error"
                                        role="alert"
                                      >
                                        {unlockError}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              )}

                            <SettingsRow
                              label="自动同步"
                              description="文档保存或外部变更后自动在后台同步"
                            >
                              <SettingsToggle
                                checked={Boolean(
                                  s3Config.autoSyncEnabled ?? true
                                )}
                                ariaLabel="自动同步"
                                disabled={isUpdatingS3AutoSync}
                                onChange={() => {
                                  void handleToggleS3AutoSync();
                                }}
                              />
                            </SettingsRow>

                            <SettingsRow
                              label="跨端与安全"
                              description={
                                connectedEncryptionMode === 'e2ee'
                                  ? '生成配对码接入其他设备，或管理端到端加密密钥'
                                  : '生成配对二维码接入其他设备，或升级为端到端加密'
                              }
                            >
                              <div className="beread-diag-row-actions">
                                <SettingsButton
                                  aria-expanded={showPairingPanel}
                                  onClick={() => {
                                    void handleTogglePairingPanel();
                                  }}
                                >
                                  跨端配对
                                </SettingsButton>

                                {connectedEncryptionMode === 'e2ee' &&
                                  !isConnectedE2eeLocked && (
                                    <>
                                      <SettingsButton
                                        aria-expanded={
                                          showChangePassphrasePanel
                                        }
                                        onClick={
                                          handleToggleChangePassphrasePanel
                                        }
                                      >
                                        修改加密密码
                                      </SettingsButton>

                                      <SettingsButton
                                        disabled={isLockingE2ee}
                                        onClick={() => {
                                          void handleLockE2ee();
                                        }}
                                      >
                                        {isLockingE2ee
                                          ? '锁定中…'
                                          : '锁定密钥'}
                                      </SettingsButton>
                                    </>
                                  )}

                                {connectedEncryptionMode === 'standard' && (
                                  <SettingsButton
                                    aria-expanded={showMigrateE2eePanel}
                                    onClick={handleToggleMigrateE2eePanel}
                                  >
                                    升级为端到端加密
                                  </SettingsButton>
                                )}
                              </div>
                            </SettingsRow>

                            {showChangePassphrasePanel &&
                              connectedEncryptionMode === 'e2ee' &&
                              !isConnectedE2eeLocked && (
                                <div className="beread-s3-flat-block">
                                  <div
                                    className="beread-s3-inline-panel"
                                    role="region"
                                    aria-label="修改加密密码"
                                  >
                                    <div className="beread-s3-inline-head">
                                      <span className="beread-s3-inline-title">
                                        修改同步加密密码
                                      </span>
                                      <div
                                        className="beread-s3-mini-switch"
                                        role="radiogroup"
                                        aria-label="身份验证方式"
                                      >
                                        <button
                                          type="button"
                                          role="radio"
                                          aria-checked={
                                            changeVerifyKind === 'passphrase'
                                          }
                                          className={`beread-s3-mini-switch-btn${changeVerifyKind === 'passphrase' ? ' is-active' : ''}`}
                                          onClick={() => {
                                            setChangeVerifyKind('passphrase');
                                            setChangePassphraseError(null);
                                          }}
                                        >
                                          当前密码
                                        </button>
                                        <button
                                          type="button"
                                          role="radio"
                                          aria-checked={
                                            changeVerifyKind === 'recovery'
                                          }
                                          className={`beread-s3-mini-switch-btn${changeVerifyKind === 'recovery' ? ' is-active' : ''}`}
                                          onClick={() => {
                                            setChangeVerifyKind('recovery');
                                            setChangePassphraseError(null);
                                          }}
                                        >
                                          恢复密钥
                                        </button>
                                      </div>
                                    </div>

                                    <p className="beread-s3-inline-desc">
                                      仅重新封装主密钥信封，无需重新上传文件，且原恢复密钥继续有效。
                                    </p>

                                    <div className="beread-s3-field">
                                      <label
                                        className="beread-s3-field-label"
                                        htmlFor="beread-s3-change-verify"
                                      >
                                        {changeVerifyKind === 'recovery'
                                          ? '恢复密钥'
                                          : '当前加密密码'}
                                      </label>
                                      {changeVerifyKind === 'recovery' ? (
                                        <input
                                          id="beread-s3-change-verify"
                                          type="text"
                                          className="beread-s3-input is-mono"
                                          value={changeRecoveryKey}
                                          placeholder="输入恢复密钥（BRK2-...）"
                                          autoComplete="off"
                                          spellCheck={false}
                                          onChange={(e) => {
                                            setChangeRecoveryKey(
                                              e.target.value
                                            );
                                            setChangePassphraseError(null);
                                          }}
                                        />
                                      ) : (
                                        <div className="beread-s3-secret-wrap">
                                          <input
                                            id="beread-s3-change-verify"
                                            type={
                                              showChangeSecret
                                                ? 'text'
                                                : 'password'
                                            }
                                            className="beread-s3-input"
                                            value={changeCurrentPassphrase}
                                            placeholder="输入当前同步加密密码"
                                            autoComplete="off"
                                            spellCheck={false}
                                            onChange={(e) => {
                                              setChangeCurrentPassphrase(
                                                e.target.value
                                              );
                                              setChangePassphraseError(null);
                                            }}
                                          />
                                          <button
                                            type="button"
                                            className="beread-s3-secret-toggle"
                                            onClick={() =>
                                              setShowChangeSecret(
                                                (prev) => !prev
                                              )
                                            }
                                          >
                                            {showChangeSecret ? '隐藏' : '显示'}
                                          </button>
                                        </div>
                                      )}
                                    </div>

                                    <div className="beread-s3-field-row-2col">
                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-change-new"
                                        >
                                          新加密密码
                                        </label>
                                        <input
                                          id="beread-s3-change-new"
                                          type={
                                            showChangeSecret
                                              ? 'text'
                                              : 'password'
                                          }
                                          className="beread-s3-input"
                                          value={changeNewPassphrase}
                                          placeholder="至少 8 位字符"
                                          autoComplete="off"
                                          spellCheck={false}
                                          onChange={(e) => {
                                            setChangeNewPassphrase(
                                              e.target.value
                                            );
                                            setChangePassphraseError(null);
                                          }}
                                        />
                                      </div>

                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-change-confirm"
                                        >
                                          确认新密码
                                        </label>
                                        <input
                                          id="beread-s3-change-confirm"
                                          type={
                                            showChangeSecret
                                              ? 'text'
                                              : 'password'
                                          }
                                          className="beread-s3-input"
                                          value={changeNewPassphraseConfirm}
                                          placeholder="再次输入新加密密码"
                                          autoComplete="off"
                                          spellCheck={false}
                                          onChange={(e) => {
                                            setChangeNewPassphraseConfirm(
                                              e.target.value
                                            );
                                            setChangePassphraseError(null);
                                          }}
                                        />
                                      </div>
                                    </div>

                                    {changePassphraseError && (
                                      <div
                                        className="beread-s3-notice is-error"
                                        role="alert"
                                      >
                                        {changePassphraseError}
                                      </div>
                                    )}

                                    <div className="beread-s3-inline-actions">
                                      <SettingsButton
                                        disabled={isChangingPassphrase}
                                        onClick={() => {
                                          clearChangePassphraseInputs();
                                          setShowChangePassphrasePanel(false);
                                        }}
                                      >
                                        取消
                                      </SettingsButton>
                                      <SettingsButton
                                        variant="primary"
                                        disabled={isChangingPassphrase}
                                        onClick={() => {
                                          void handleChangeE2eePassphrase();
                                        }}
                                      >
                                        {isChangingPassphrase
                                          ? '更新中…'
                                          : '保存新密码'}
                                      </SettingsButton>
                                    </div>
                                  </div>
                                </div>
                              )}

                            {showMigrateE2eePanel &&
                              connectedEncryptionMode === 'standard' && (
                                <div className="beread-s3-flat-block">
                                  <div
                                    className="beread-s3-inline-panel"
                                    role="region"
                                    aria-label="升级为端到端加密"
                                  >
                                    <div className="beread-s3-inline-head">
                                      <span className="beread-s3-inline-title">
                                        升级为端到端加密
                                      </span>
                                    </div>

                                    <p className="beread-s3-inline-desc">
                                      自动将知识库加密迁移至全新 -e2ee/ 远端前缀；旧明文前缀原样保留以便安全回退，本地 .md 原文不受影响。
                                    </p>

                                    <div className="beread-s3-field-row-2col">
                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-migrate-pass"
                                        >
                                          新加密密码
                                        </label>
                                        <div className="beread-s3-secret-wrap">
                                          <input
                                            id="beread-s3-migrate-pass"
                                            type={
                                              showMigrateSecret
                                                ? 'text'
                                                : 'password'
                                            }
                                            className="beread-s3-input"
                                            value={migratePassphrase}
                                            placeholder="至少 8 位字符"
                                            autoComplete="off"
                                            spellCheck={false}
                                            onChange={(e) => {
                                              setMigratePassphrase(
                                                e.target.value
                                              );
                                              setMigrateE2eeError(null);
                                            }}
                                          />
                                          <button
                                            type="button"
                                            className="beread-s3-secret-toggle"
                                            onClick={() =>
                                              setShowMigrateSecret(
                                                (prev) => !prev
                                              )
                                            }
                                          >
                                            {showMigrateSecret
                                              ? '隐藏'
                                              : '显示'}
                                          </button>
                                        </div>
                                      </div>

                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-migrate-confirm"
                                        >
                                          确认加密密码
                                        </label>
                                        <input
                                          id="beread-s3-migrate-confirm"
                                          type={
                                            showMigrateSecret
                                              ? 'text'
                                              : 'password'
                                          }
                                          className="beread-s3-input"
                                          value={migratePassphraseConfirm}
                                          placeholder="再次输入加密密码"
                                          autoComplete="off"
                                          spellCheck={false}
                                          onChange={(e) => {
                                            setMigratePassphraseConfirm(
                                              e.target.value
                                            );
                                            setMigrateE2eeError(null);
                                          }}
                                        />
                                      </div>
                                    </div>

                                    <label className="beread-s3-checkbox-row is-compact">
                                      <input
                                        type="checkbox"
                                        checked={migrateRememberDevice}
                                        onChange={(e) =>
                                          setMigrateRememberDevice(
                                            e.target.checked
                                          )
                                        }
                                      />
                                      <span>
                                        在此设备记住解锁状态（重启后自动同步）
                                      </span>
                                    </label>

                                    {migrateE2eeError && (
                                      <div
                                        className="beread-s3-notice is-error"
                                        role="alert"
                                      >
                                        {migrateE2eeError}
                                      </div>
                                    )}

                                    <div className="beread-s3-inline-actions">
                                      <SettingsButton
                                        disabled={isMigratingE2ee}
                                        onClick={() => {
                                          clearMigrateE2eeInputs();
                                          setShowMigrateE2eePanel(false);
                                        }}
                                      >
                                        取消
                                      </SettingsButton>
                                      <SettingsButton
                                        variant="primary"
                                        disabled={isMigratingE2ee}
                                        onClick={() => {
                                          void handleMigrateToE2ee();
                                        }}
                                      >
                                        {isMigratingE2ee
                                          ? '迁移加密中…'
                                          : '确认升级并迁移'}
                                      </SettingsButton>
                                    </div>
                                  </div>
                                </div>
                              )}

                            {showPairingPanel && (
                              <div className="beread-s3-flat-block">
                                <div
                                  className="beread-s3-pairing-panel"
                                  role="region"
                                  aria-label="跨端配对"
                                >
                                  {isLoadingPairingKey ? (
                                    <div className="beread-s3-pairing-loading">
                                      正在生成跨端配对二维码…
                                    </div>
                                  ) : pairingError ? (
                                    <div className="beread-s3-pairing-error">
                                      <span>{pairingError}</span>
                                      <SettingsButton
                                        onClick={() => {
                                          void fetchPairingKey();
                                        }}
                                      >
                                        重试
                                      </SettingsButton>
                                    </div>
                                  ) : pairingPayload && pairingQrSvg ? (
                                    <div className="beread-s3-pairing-body">
                                      <div className="beread-s3-qr-frame">
                                        <svg
                                          className="beread-s3-qr-svg"
                                          viewBox={`0 0 ${pairingQrSvg.viewBoxSize} ${pairingQrSvg.viewBoxSize}`}
                                          role="img"
                                          aria-label="跨端配对二维码"
                                          shapeRendering="crispEdges"
                                        >
                                          <rect
                                            width={pairingQrSvg.viewBoxSize}
                                            height={pairingQrSvg.viewBoxSize}
                                            fill="#ffffff"
                                          />
                                          <path
                                            d={pairingQrSvg.pathData}
                                            fill="#111317"
                                          />
                                        </svg>
                                      </div>
                                      <div className="beread-s3-pairing-info">
                                        <div className="beread-s3-pairing-title">
                                          在其他设备扫码或粘贴配对
                                        </div>
                                        <div className="beread-s3-pairing-desc">
                                          在新设备的「S3 存储」设置中扫码，或点击「智能粘贴配置或配对码」一键导入。
                                        </div>
                                        <div className="beread-s3-pairing-actions">
                                          <SettingsButton
                                            onClick={() => {
                                              void handleCopyPairingKey();
                                            }}
                                          >
                                            {copiedPairingKey ? (
                                              <CheckmarkIcon size={13} />
                                            ) : (
                                              <CopyIcon size={13} />
                                            )}
                                            <span>
                                              {copiedPairingKey
                                                ? '已复制配对码'
                                                : '复制配对码'}
                                            </span>
                                          </SettingsButton>
                                        </div>
                                        <div className="beread-s3-pairing-security">
                                          {connectedEncryptionMode === 'e2ee'
                                            ? '配对码仅含存储桶连接凭证，不含解密密钥；新设备扫码后输入一次加密密码即可解锁'
                                            : '配对码包含此存储桶的访问密钥，仅在本人设备（Mac / iOS）间扫码或粘贴使用。'}
                                        </div>
                                      </div>
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            )}

                            {connectedEncryptionMode === 'e2ee' &&
                              !isConnectedE2eeLocked &&
                              Boolean(s3Config.legacyPlaintextPrefix) && (
                                <SettingsRow
                                  label="旧明文云端副本"
                                  description={`旧路径 ${s3Config.legacyPlaintextPrefix} 下仍保留迁移前的明文备份`}
                                >
                                  <SettingsInlineConfirmAction
                                    confirming={confirmCleanupLegacyPlaintext}
                                    busy={isCleaningLegacyPlaintext}
                                    triggerLabel="清理旧明文"
                                    confirmLabel="确认清理"
                                    busyLabel="清理中…"
                                    onRequestConfirm={() =>
                                      setConfirmCleanupLegacyPlaintext(true)
                                    }
                                    onConfirm={() => {
                                      void handleConfirmCleanupLegacyPlaintext();
                                    }}
                                    onCancel={() =>
                                      setConfirmCleanupLegacyPlaintext(false)
                                    }
                                  />
                                </SettingsRow>
                              )}
                          </>
                        ) : (
                          <div className="beread-s3-flat-block">
                            <div className="beread-s3-setup-card">
                              <div className="beread-s3-smart-bar">
                                <div className="beread-s3-smart-bar-info">
                                  <div className="beread-s3-smart-bar-title">
                                    一键识别已有配置或跨端配对码
                                  </div>
                                  <div className="beread-s3-smart-bar-desc">
                                    支持配对码、R2 / OSS / COS 控制台片段、环境变量或 JSON
                                  </div>
                                </div>
                                <div className="beread-s3-smart-bar-actions">
                                  <SettingsButton
                                    variant="primary"
                                    onClick={() => {
                                      void handleSmartPasteClick();
                                    }}
                                  >
                                    智能粘贴配置或配对码
                                  </SettingsButton>
                                  <SettingsButton
                                    aria-expanded={showQuickPasteBox}
                                    onClick={() =>
                                      setShowQuickPasteBox((prev) => !prev)
                                    }
                                  >
                                    {showQuickPasteBox
                                      ? '收起输入框'
                                      : '手动粘贴'}
                                  </SettingsButton>
                                </div>
                              </div>

                              {showQuickPasteBox && (
                                <div className="beread-s3-quick-paste-box">
                                  <textarea
                                    className="beread-s3-textarea"
                                    rows={3}
                                    value={quickPasteDraft}
                                    aria-label="粘贴配置或配对码"
                                    placeholder="在此按 ⌘V 粘贴配对码（beread://sync?key=...）、Endpoint、Access Key 等文本…"
                                    onChange={(e) =>
                                      setQuickPasteDraft(e.target.value)
                                    }
                                    onPaste={(e) => {
                                      const pasted =
                                        e.clipboardData?.getData('text');
                                      if (pasted && pasted.trim()) {
                                        e.preventDefault();
                                        setQuickPasteDraft(pasted);
                                        void applySmartPasteText(pasted);
                                      }
                                    }}
                                  />
                                  <div className="beread-s3-quick-paste-footer">
                                    <SettingsButton
                                      disabled={!quickPasteDraft.trim()}
                                      onClick={() => {
                                        void applySmartPasteText(
                                          quickPasteDraft
                                        );
                                      }}
                                    >
                                      识别并填充
                                    </SettingsButton>
                                  </div>
                                </div>
                              )}

                              {s3PasteFeedback && (
                                <div
                                  className={`beread-s3-notice is-${s3PasteFeedback.tone}`}
                                  role={
                                    s3PasteFeedback.tone === 'error'
                                      ? 'alert'
                                      : 'status'
                                  }
                                >
                                  {s3PasteFeedback.message}
                                </div>
                              )}

                              <div className="beread-s3-mode-section">
                                <div className="beread-s3-mode-bar">
                                  <span className="beread-s3-field-label">
                                    同步加密模式
                                  </span>
                                  <SettingsSegmentedSelect
                                    compact
                                    options={S3_ENCRYPTION_MODE_OPTIONS}
                                    value={s3Form.encryptionMode}
                                    ariaLabel="同步加密模式"
                                    onChange={(mode) => {
                                      setS3Form((prev) => ({
                                        ...prev,
                                        encryptionMode: mode,
                                      }));
                                      setS3FormError(null);
                                      setS3TestFeedback(null);
                                    }}
                                  />
                                </div>

                                {s3Form.encryptionMode === 'e2ee' && (
                                  <div className="beread-s3-e2ee-box">
                                    <div className="beread-s3-e2ee-box-head">
                                      <div
                                        className="beread-s3-mini-switch"
                                        role="radiogroup"
                                        aria-label="加密库连接方式"
                                      >
                                        <button
                                          type="button"
                                          role="radio"
                                          aria-checked={
                                            s3Form.e2eeSetupIntent === 'create'
                                          }
                                          className={`beread-s3-mini-switch-btn${s3Form.e2eeSetupIntent === 'create' ? ' is-active' : ''}`}
                                          onClick={() => {
                                            setS3Form((prev) => ({
                                              ...prev,
                                              e2eeSetupIntent: 'create',
                                            }));
                                            setS3FormError(null);
                                          }}
                                        >
                                          新建加密库
                                        </button>
                                        <button
                                          type="button"
                                          role="radio"
                                          aria-checked={
                                            s3Form.e2eeSetupIntent ===
                                            'existing'
                                          }
                                          className={`beread-s3-mini-switch-btn${s3Form.e2eeSetupIntent === 'existing' ? ' is-active' : ''}`}
                                          onClick={() => {
                                            setS3Form((prev) => ({
                                              ...prev,
                                              e2eeSetupIntent: 'existing',
                                            }));
                                            setS3FormError(null);
                                          }}
                                        >
                                          连接已有加密库
                                        </button>
                                      </div>

                                      {s3Form.e2eeSetupIntent ===
                                        'existing' && (
                                        <div
                                          className="beread-s3-mini-switch"
                                          role="radiogroup"
                                          aria-label="已有加密库解锁凭据"
                                        >
                                          <button
                                            type="button"
                                            role="radio"
                                            aria-checked={
                                              s3Form.e2eeUnlockKind ===
                                              'passphrase'
                                            }
                                            className={`beread-s3-mini-switch-btn${s3Form.e2eeUnlockKind === 'passphrase' ? ' is-active' : ''}`}
                                            onClick={() => {
                                              setS3Form((prev) => ({
                                                ...prev,
                                                e2eeUnlockKind: 'passphrase',
                                              }));
                                              setS3FormError(null);
                                            }}
                                          >
                                            加密密码
                                          </button>
                                          <button
                                            type="button"
                                            role="radio"
                                            aria-checked={
                                              s3Form.e2eeUnlockKind ===
                                              'recovery'
                                            }
                                            className={`beread-s3-mini-switch-btn${s3Form.e2eeUnlockKind === 'recovery' ? ' is-active' : ''}`}
                                            onClick={() => {
                                              setS3Form((prev) => ({
                                                ...prev,
                                                e2eeUnlockKind: 'recovery',
                                              }));
                                              setS3FormError(null);
                                            }}
                                          >
                                            恢复密钥 BRK2-...
                                          </button>
                                        </div>
                                      )}
                                    </div>

                                    {s3Form.e2eeSetupIntent === 'create' ? (
                                      <>
                                        <div className="beread-s3-field-row-2col">
                                          <div className="beread-s3-field">
                                            <label
                                              className="beread-s3-field-label"
                                              htmlFor="beread-s3-e2ee-pass"
                                            >
                                              同步加密密码
                                            </label>
                                            <div className="beread-s3-secret-wrap">
                                              <input
                                                id="beread-s3-e2ee-pass"
                                                type={
                                                  showE2eeSecret
                                                    ? 'text'
                                                    : 'password'
                                                }
                                                className="beread-s3-input"
                                                value={s3Form.e2eePassphrase}
                                                placeholder="至少 8 位字符"
                                                autoComplete="off"
                                                spellCheck={false}
                                                onChange={(e) => {
                                                  setS3Form((prev) => ({
                                                    ...prev,
                                                    e2eePassphrase:
                                                      e.target.value,
                                                  }));
                                                  setS3FormError(null);
                                                }}
                                              />
                                              <button
                                                type="button"
                                                className="beread-s3-secret-toggle"
                                                aria-label={
                                                  showE2eeSecret
                                                    ? '隐藏同步加密密码'
                                                    : '显示同步加密密码'
                                                }
                                                onClick={() =>
                                                  setShowE2eeSecret(
                                                    (prev) => !prev
                                                  )
                                                }
                                              >
                                                {showE2eeSecret
                                                  ? '隐藏'
                                                  : '显示'}
                                              </button>
                                            </div>
                                          </div>

                                          <div className="beread-s3-field">
                                            <label
                                              className="beread-s3-field-label"
                                              htmlFor="beread-s3-e2ee-pass-confirm"
                                            >
                                              确认加密密码
                                            </label>
                                            <input
                                              id="beread-s3-e2ee-pass-confirm"
                                              type={
                                                showE2eeSecret
                                                  ? 'text'
                                                  : 'password'
                                              }
                                              className="beread-s3-input"
                                              value={
                                                s3Form.e2eePassphraseConfirm
                                              }
                                              placeholder="再次输入加密密码"
                                              autoComplete="off"
                                              spellCheck={false}
                                              onChange={(e) => {
                                                setS3Form((prev) => ({
                                                  ...prev,
                                                  e2eePassphraseConfirm:
                                                    e.target.value,
                                                }));
                                                setS3FormError(null);
                                              }}
                                            />
                                          </div>
                                        </div>

                                        <div className="beread-s3-field-hint">
                                          主密钥经 Argon2id 派生，文档与附件分块使用 ChaCha20-Poly1305 加密，路径清单与密钥信封使用 XChaCha20-Poly1305 加密后上传；首次创建将生成一次性恢复密钥。
                                        </div>
                                      </>
                                    ) : (
                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-e2ee-existing-input"
                                        >
                                          {s3Form.e2eeUnlockKind === 'recovery'
                                            ? '恢复密钥 BRK2-...'
                                            : '加密密码'}
                                        </label>
                                        {s3Form.e2eeUnlockKind ===
                                        'recovery' ? (
                                          <input
                                            id="beread-s3-e2ee-existing-input"
                                            type="text"
                                            className="beread-s3-input is-mono"
                                            value={s3Form.e2eeRecoveryKey}
                                            placeholder="输入恢复密钥（如 BRK2-XXXX-...）"
                                            autoComplete="off"
                                            spellCheck={false}
                                            onChange={(e) => {
                                              setS3Form((prev) => ({
                                                ...prev,
                                                e2eeRecoveryKey: e.target.value,
                                              }));
                                              setS3FormError(null);
                                              setS3TestFeedback(null);
                                            }}
                                          />
                                        ) : (
                                          <div className="beread-s3-secret-wrap">
                                            <input
                                              id="beread-s3-e2ee-existing-input"
                                              type={
                                                showE2eeSecret
                                                  ? 'text'
                                                  : 'password'
                                              }
                                              className="beread-s3-input"
                                              value={s3Form.e2eePassphrase}
                                              placeholder={
                                                canReuseUnlockedE2eeSession
                                                  ? '当前已解锁（留空保持不变）'
                                                  : '输入已有加密库的同步加密密码'
                                              }
                                              autoComplete="off"
                                              spellCheck={false}
                                              onChange={(e) => {
                                                setS3Form((prev) => ({
                                                  ...prev,
                                                  e2eePassphrase:
                                                    e.target.value,
                                                }));
                                                setS3FormError(null);
                                                setS3TestFeedback(null);
                                              }}
                                            />
                                            <button
                                              type="button"
                                              className="beread-s3-secret-toggle"
                                              aria-label={
                                                showE2eeSecret
                                                  ? '隐藏加密密码'
                                                  : '显示加密密码'
                                              }
                                              onClick={() =>
                                                setShowE2eeSecret(
                                                  (prev) => !prev
                                                )
                                              }
                                            >
                                              {showE2eeSecret ? '隐藏' : '显示'}
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    <label className="beread-s3-checkbox-row is-compact">
                                      <input
                                        type="checkbox"
                                        checked={s3Form.rememberDeviceKey}
                                        onChange={(e) =>
                                          setS3Form((prev) => ({
                                            ...prev,
                                            rememberDeviceKey: e.target.checked,
                                          }))
                                        }
                                      />
                                      <span>
                                        在此设备记住解锁状态（重启后自动同步）
                                      </span>
                                    </label>
                                  </div>
                                )}
                              </div>

                              <div className="beread-s3-presets-section">
                                <div className="beread-s3-field-label">
                                  服务商预设
                                </div>
                                <div
                                  className="beread-s3-preset-pills"
                                  role="radiogroup"
                                  aria-label="S3 服务商预设"
                                >
                                  {S3_PROVIDER_PRESETS.map((preset) => {
                                    const active =
                                      s3Form.provider === preset.id;
                                    return (
                                      <button
                                        key={preset.id}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        className={`beread-s3-preset-pill${active ? ' is-active' : ''}`}
                                        onClick={() =>
                                          handleSelectS3Preset(preset.id)
                                        }
                                      >
                                        {preset.pillLabel}
                                      </button>
                                    );
                                  })}
                                </div>
                                <div className="beread-s3-preset-hint">
                                  {activeS3PresetMeta.helperHint}
                                </div>
                              </div>

                              <div className="beread-s3-form-grid">
                                <div className="beread-s3-field">
                                  <label
                                    className="beread-s3-field-label"
                                    htmlFor="beread-s3-endpoint"
                                  >
                                    {activeS3PresetMeta.endpointLabel}
                                  </label>
                                  <input
                                    id="beread-s3-endpoint"
                                    type="text"
                                    className="beread-s3-input"
                                    value={s3Form.endpoint}
                                    placeholder={
                                      activeS3PresetMeta.endpointPlaceholder
                                    }
                                    autoComplete="off"
                                    spellCheck={false}
                                    onChange={(e) => {
                                      setS3Form((prev) => ({
                                        ...prev,
                                        endpoint: e.target.value,
                                      }));
                                      setS3FormError(null);
                                      setS3TestFeedback(null);
                                    }}
                                  />
                                </div>

                                <div className="beread-s3-field-row-2col">
                                  <div className="beread-s3-field">
                                    <label
                                      className="beread-s3-field-label"
                                      htmlFor="beread-s3-ak"
                                    >
                                      Access Key ID
                                    </label>
                                    <input
                                      id="beread-s3-ak"
                                      type="text"
                                      className="beread-s3-input is-mono"
                                      value={s3Form.accessKeyId}
                                      placeholder="输入 Access Key ID"
                                      autoComplete="off"
                                      spellCheck={false}
                                      onChange={(e) => {
                                        setS3Form((prev) => ({
                                          ...prev,
                                          accessKeyId: e.target.value,
                                        }));
                                        setS3FormError(null);
                                        setS3TestFeedback(null);
                                      }}
                                    />
                                  </div>

                                  <div className="beread-s3-field">
                                    <label
                                      className="beread-s3-field-label"
                                      htmlFor="beread-s3-sk"
                                    >
                                      Secret Access Key
                                    </label>
                                    <div className="beread-s3-secret-wrap">
                                      <input
                                        id="beread-s3-sk"
                                        type={
                                          showS3Secret ? 'text' : 'password'
                                        }
                                        className="beread-s3-input is-mono"
                                        value={s3Form.secretAccessKey}
                                        placeholder={
                                          canUseExistingS3Secret
                                            ? '已保存密钥（留空保持不变）'
                                            : isEditingS3 && s3Config
                                              ? '请输入新的 Secret Access Key'
                                              : '输入 Secret Access Key'
                                        }
                                        autoComplete="off"
                                        spellCheck={false}
                                        onChange={(e) => {
                                          setS3Form((prev) => ({
                                            ...prev,
                                            secretAccessKey: e.target.value,
                                          }));
                                          setS3FormError(null);
                                          setS3TestFeedback(null);
                                        }}
                                      />
                                      <button
                                        type="button"
                                        className="beread-s3-secret-toggle"
                                        aria-label={
                                          showS3Secret
                                            ? '隐藏 Secret Access Key'
                                            : '显示 Secret Access Key'
                                        }
                                        onClick={() =>
                                          setShowS3Secret((prev) => !prev)
                                        }
                                      >
                                        {showS3Secret ? '隐藏' : '显示'}
                                      </button>
                                    </div>
                                    {isEditingS3 &&
                                      s3Config &&
                                      !canUseExistingS3Secret && (
                                        <div className="beread-s3-field-hint is-warn">
                                          已更改 Endpoint 或 Access Key ID，请重新输入 Secret Access Key
                                        </div>
                                      )}
                                  </div>
                                </div>

                                <div className="beread-s3-field">
                                  <label
                                    className="beread-s3-field-label"
                                    htmlFor="beread-s3-bucket"
                                  >
                                    存储桶（Bucket）
                                  </label>
                                  <div className="beread-s3-bucket-row">
                                    <input
                                      id="beread-s3-bucket"
                                      type="text"
                                      className="beread-s3-input is-mono"
                                      value={s3Form.bucket}
                                      placeholder="例如：my-beread-notes"
                                      autoComplete="off"
                                      spellCheck={false}
                                      onChange={(e) => {
                                        setS3Form((prev) => ({
                                          ...prev,
                                          bucket: e.target.value,
                                        }));
                                        setS3FormError(null);
                                        setS3TestFeedback(null);
                                      }}
                                    />
                                    <SettingsButton
                                      disabled={isListingBuckets}
                                      onClick={() => {
                                        void handleDiscoverBuckets();
                                      }}
                                    >
                                      {isListingBuckets
                                        ? '获取中…'
                                        : '获取列表'}
                                    </SettingsButton>
                                  </div>

                                  {discoveredBuckets.length > 0 && (
                                    <div
                                      className="beread-s3-bucket-chips"
                                      role="listbox"
                                      aria-label="已发现的存储桶"
                                    >
                                      {discoveredBuckets.map((bucketName) => {
                                        const selected =
                                          s3Form.bucket.trim() === bucketName;
                                        return (
                                          <button
                                            key={bucketName}
                                            type="button"
                                            role="option"
                                            aria-selected={selected}
                                            className={`beread-s3-bucket-chip-btn${selected ? ' is-selected' : ''}`}
                                            onClick={() => {
                                              setS3Form((prev) => ({
                                                ...prev,
                                                bucket: bucketName,
                                              }));
                                              setS3FormError(null);
                                              setS3TestFeedback(null);
                                            }}
                                          >
                                            {bucketName}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  )}

                                  {bucketDiscoveryFeedback && (
                                    <div className="beread-s3-field-hint">
                                      {bucketDiscoveryFeedback}
                                    </div>
                                  )}
                                </div>

                                <div className="beread-s3-advanced">
                                  <button
                                    type="button"
                                    className="beread-s3-advanced-toggle"
                                    aria-expanded={showS3Advanced}
                                    onClick={() =>
                                      setShowS3Advanced((prev) => !prev)
                                    }
                                  >
                                    <ChevronRightSmallIcon
                                      size={12}
                                      className={`beread-s3-advanced-chevron${showS3Advanced ? ' is-open' : ''}`}
                                    />
                                    <span>高级选项</span>
                                  </button>

                                  {showS3Advanced && (
                                    <div className="beread-s3-advanced-body">
                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-prefix"
                                        >
                                          路径前缀（Prefix）
                                        </label>
                                        <input
                                          id="beread-s3-prefix"
                                          type="text"
                                          className="beread-s3-input is-mono"
                                          value={s3Form.prefix}
                                          placeholder="自动按知识库生成唯一前缀：beread/<slug>-<id>/"
                                          autoComplete="off"
                                          spellCheck={false}
                                          onChange={(e) => {
                                            setS3Form((prev) => ({
                                              ...prev,
                                              prefix: e.target.value,
                                            }));
                                            setConfirmExistingRemoteMsg(null);
                                          }}
                                        />
                                      </div>

                                      <div className="beread-s3-field-row-2col">
                                        <div className="beread-s3-field">
                                          <label
                                            className="beread-s3-field-label"
                                            htmlFor="beread-s3-region"
                                          >
                                            Region
                                          </label>
                                          <input
                                            id="beread-s3-region"
                                            type="text"
                                            className="beread-s3-input is-mono"
                                            value={s3Form.region}
                                            placeholder={
                                              activeS3PresetMeta.regionPlaceholder
                                            }
                                            autoComplete="off"
                                            spellCheck={false}
                                            onChange={(e) =>
                                              setS3Form((prev) => ({
                                                ...prev,
                                                region: e.target.value,
                                              }))
                                            }
                                          />
                                        </div>

                                        <div className="beread-s3-field">
                                          <span className="beread-s3-field-label">
                                            寻址风格（Addressing Style）
                                          </span>
                                          <SettingsSegmentedSelect
                                            compact
                                            options={S3_ADDRESSING_OPTIONS}
                                            value={s3Form.addressingStyle}
                                            ariaLabel="寻址风格"
                                            onChange={(style) =>
                                              setS3Form((prev) => ({
                                                ...prev,
                                                addressingStyle: style,
                                              }))
                                            }
                                          />
                                        </div>
                                      </div>

                                      <label className="beread-s3-checkbox-row">
                                        <input
                                          type="checkbox"
                                          checked={s3Form.autoSyncEnabled}
                                          onChange={(e) =>
                                            setS3Form((prev) => ({
                                              ...prev,
                                              autoSyncEnabled: e.target.checked,
                                            }))
                                          }
                                        />
                                        <span>
                                          开启后台自动同步（窗口聚焦与定时增量同步）
                                        </span>
                                      </label>
                                    </div>
                                  )}
                                </div>
                              </div>

                              {s3TestFeedback && (
                                <div
                                  className={`beread-s3-notice ${s3TestFeedback.ok ? 'is-ok' : 'is-error'}`}
                                  role={s3TestFeedback.ok ? 'status' : 'alert'}
                                >
                                  {s3TestFeedback.message}
                                </div>
                              )}

                              {confirmExistingRemoteMsg && (
                                <div
                                  className="beread-s3-notice is-info"
                                  role="alert"
                                >
                                  <div>{confirmExistingRemoteMsg}</div>
                                  <div
                                    className="beread-inline-confirm"
                                    style={{ marginTop: 8 }}
                                  >
                                    <SettingsButton
                                      variant="primary"
                                      disabled={isSavingS3}
                                      onClick={() => {
                                        void handleSaveAndEnableS3(true);
                                      }}
                                    >
                                      {isSavingS3
                                        ? '连接中…'
                                        : '确认连接已有远端库'}
                                    </SettingsButton>
                                    <SettingsButton
                                      disabled={isSavingS3}
                                      onClick={() =>
                                        setConfirmExistingRemoteMsg(null)
                                      }
                                    >
                                      取消
                                    </SettingsButton>
                                  </div>
                                </div>
                              )}

                              {s3FormError && (
                                <div
                                  className="beread-s3-notice is-error"
                                  role="alert"
                                >
                                  {s3FormError}
                                </div>
                              )}

                              <div className="beread-s3-setup-footer">
                                <span className="beread-s3-setup-note">
                                  {s3Form.encryptionMode === 'e2ee'
                                    ? '零知识端到端加密：文档与路径在本机加密后上传，存储桶内仅保存密文，本地 .md 原文始终保留'
                                    : '密钥仅保存在本机私有文件中；传输经 HTTPS 保护，存储桶内按明文存放'}
                                </span>

                                <div className="beread-s3-setup-footer-actions">
                                  {isEditingS3 && s3Config && (
                                    <SettingsButton
                                      disabled={isSavingS3 || isTestingS3}
                                      onClick={() => {
                                        setIsEditingS3(false);
                                        setS3FormError(null);
                                        setConfirmExistingRemoteMsg(null);
                                        setS3TestFeedback(null);
                                      }}
                                    >
                                      取消编辑
                                    </SettingsButton>
                                  )}
                                  <SettingsButton
                                    disabled={isTestingS3 || isSavingS3}
                                    onClick={() => {
                                      void handleTestS3Connection();
                                    }}
                                  >
                                    {isTestingS3 ? '测试中…' : '测试连接'}
                                  </SettingsButton>
                                  <SettingsButton
                                    variant="primary"
                                    disabled={isSavingS3 || isTestingS3}
                                    onClick={() => {
                                      void handleSaveAndEnableS3();
                                    }}
                                  >
                                    {isSavingS3 ? '验证中…' : '验证并开启同步'}
                                  </SettingsButton>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </SettingsSection>

                  <SettingsSection title="附件管理">
                    <SettingsRow
                      label="附件归档"
                      description="粘贴或插入的图片、视频与 PDF 统一归集至根目录 assets/"
                    >
                      <SettingsButton
                        disabled={!selectedVaultItem.isCurrent}
                        title={
                          !selectedVaultItem.isCurrent
                            ? '请先切换至此工作库后再管理附件'
                            : undefined
                        }
                        onClick={() => {
                          if (selectedVaultItem.isCurrent) {
                            setAssetManagerOpen(true);
                          }
                        }}
                      >
                        管理附件…
                      </SettingsButton>
                    </SettingsRow>
                  </SettingsSection>
                </>
              )}
            </SettingsPanel>
          )}

          {activeTab === 'shortcuts' && (
            <SettingsPanel
              title="快捷键"
              customHeader={
                <div className="beread-shortcuts-header">
                  <div className="beread-shortcuts-header-main">
                    <p className="beread-shortcuts-subtitle">
                      点击任意快捷键即可重新录制，按 Delete / Backspace 留空，Esc 取消
                    </p>
                  </div>
                  <SettingsButton
                    disabled={!hasShortcutOverrides}
                    onClick={() => {
                      setRecordingId(null);
                      setShortcutNotice(null);
                      resetAllShortcuts();
                    }}
                  >
                    恢复全部默认
                  </SettingsButton>
                </div>
              }
            >
              {shortcutNotice && (
                <div
                  className={`beread-shortcut-notice${
                    shortcutNotice.tone === 'hint' ? ' is-hint' : ' is-info'
                  }`}
                  role="status"
                  aria-live="polite"
                >
                  <span className="beread-shortcut-notice-text">
                    {shortcutNotice.message}
                  </span>
                  <button
                    type="button"
                    className="beread-shortcut-notice-close"
                    aria-label="关闭提示"
                    onClick={() => setShortcutNotice(null)}
                  >
                    <CloseIcon size={11} />
                  </button>
                </div>
              )}

              {SHORTCUT_CATEGORIES.map((category) => {
                const items = SHORTCUT_DEFINITIONS.filter(
                  (def) => def.category === category.id
                );
                return (
                  <SettingsSection key={category.id} title={category.title}>
                    <div className="beread-shortcut-list" role="list">
                      {items.map((def) => {
                        const resolved = resolveShortcut(
                          def.id,
                          activeShortcutOverrides
                        );
                        const display =
                          resolved === null
                            ? '未设置'
                            : formatShortcutForDisplay(resolved) || '未设置';
                        const isRecording = recordingId === def.id;
                        const isOverridden =
                          Object.prototype.hasOwnProperty.call(
                            activeShortcutOverrides,
                            def.id
                          );

                        return (
                          <div
                            key={def.id}
                            className={`beread-shortcut-row${
                              isRecording ? ' is-recording' : ''
                            }${isOverridden ? ' is-overridden' : ''}`}
                            role="listitem"
                          >
                            <span className="beread-shortcut-label">
                              {def.label}
                            </span>
                            <div className="beread-shortcut-controls">
                              <div className="beread-shortcut-row-actions">
                                {isOverridden && (
                                  <button
                                    type="button"
                                    className="beread-shortcut-action-btn"
                                    aria-label={`恢复 ${def.label} 默认快捷键`}
                                    onClick={() => {
                                      if (recordingId === def.id) {
                                        setRecordingId(null);
                                      }
                                      const conflicts =
                                        findConflictingShortcuts(
                                          def.id,
                                          def.defaultBinding,
                                          activeShortcutOverrides
                                        );
                                      resetShortcutBinding(def.id);
                                      setShortcutNotice(
                                        buildShortcutConflictNotice(
                                          def.id,
                                          def.defaultBinding,
                                          conflicts,
                                          '已恢复为'
                                        )
                                      );
                                    }}
                                  >
                                    恢复默认
                                  </button>
                                )}
                                {resolved !== null && (
                                  <button
                                    type="button"
                                    className="beread-shortcut-action-btn is-clear"
                                    aria-label={`清空 ${def.label} 快捷键`}
                                    onClick={() => {
                                      if (recordingId === def.id) {
                                        setRecordingId(null);
                                      }
                                      setShortcutNotice(null);
                                      setShortcutBinding(def.id, null);
                                    }}
                                  >
                                    清空
                                  </button>
                                )}
                              </div>

                              <button
                                type="button"
                                className={`beread-kbd-cap beread-shortcut-pill${
                                  def.kind === 'family'
                                    ? ' beread-shortcut-family-cap'
                                    : ''
                                }${isRecording ? ' is-recording' : ''}${
                                  !isRecording && resolved === null
                                    ? ' is-unbound'
                                    : ''
                                }`}
                                aria-label={`修改 ${def.label} 快捷键，当前 ${display}`}
                                aria-pressed={isRecording}
                                onClick={() => {
                                  if (isRecording) {
                                    setRecordingId(null);
                                    setShortcutNotice(null);
                                  } else {
                                    setRecordingId(def.id);
                                    setShortcutNotice(null);
                                  }
                                }}
                              >
                                {isRecording
                                  ? def.kind === 'family'
                                    ? '按下修饰键 + 1–9…'
                                    : '按下快捷键…'
                                  : display}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </SettingsSection>
                );
              })}
            </SettingsPanel>
          )}

          {showDiagnosticsTab && activeTab === 'diagnostics' && (
            <DiagnosticsSettingsTab isOpen={open} />
          )}

          {activeTab === 'version' && (
            <VersionSettingsTab
              isOpen={open}
              onUnlockDiagnostics={handleUnlockDiagnostics}
            />
          )}
        </div>
      </div>

      <OverlayScrollbar
        scrollRef={detailScrollRef}
        topInset={8}
        bottomInset={14}
      />

      {openAiMenu && activeAiMenuConfig && (
        <ContextMenu
          x={openAiMenu.x}
          y={openAiMenu.y}
          items={activeAiMenuConfig.items}
          ariaLabel={activeAiMenuConfig.ariaLabel}
          triggerRef={activeAiMenuConfig.triggerRef}
          onClose={() => setOpenAiMenu(null)}
        />
      )}

      {assetManagerOpen && (
        <AssetManagerModal
          open
          onClose={() => setAssetManagerOpen(false)}
        />
      )}
    </section>
  );
};
