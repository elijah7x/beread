import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/settings.css';
import {
  t as translate,
  useI18n,
  type LocalePreference,
} from '../i18n';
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
import { isComposingKeyboardEvent } from '../utils/overlayUtils';
import { lazyComponent } from '../utils/lazyComponent';
import { applyPanelOpacity } from '../utils/panelOpacity';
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
  SettingsDisclosureTray,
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
  type SettingsDisclosureSummaryTone,
} from './SettingsPrimitives';
import hushwoodBrandSealSvg from '../assets/hushwood-brand/hushwood-brand-seal.svg';
import hushwoodWordmarkSvg from '../assets/hushwood-brand/hushwood-wordmark.svg';

const AssetManagerModal = lazyComponent(() =>
  import('./AssetManagerModal').then((m) => m.AssetManagerModal)
);

const DiagnosticsSettingsTab = lazyComponent(() =>
  import('./DiagnosticsSettingsTab').then((m) => m.DiagnosticsSettingsTab)
);

const VersionSettingsTab = lazyComponent(() =>
  import('./VersionSettingsTab').then((m) => m.VersionSettingsTab)
);

const HushwoodStudioTab = lazyComponent(() =>
  import('./HushwoodStudioTab').then((m) => m.HushwoodStudioTab)
);

export type SettingsTab =
  | 'appearance'
  | 'ai'
  | 'vault'
  | 'shortcuts'
  | 'diagnostics'
  | 'version'
  | 'hushwood';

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

const NAV_TABS: Array<{ id: SettingsTab; readonly label: string }> = [
  {
    id: 'appearance',
    get label() {
      return translate('外观', 'Appearance');
    },
  },
  {
    id: 'ai',
    get label() {
      return translate('AI 助手', 'AI Assistant');
    },
  },
  {
    id: 'vault',
    get label() {
      return translate('Vault 管理', 'Vault');
    },
  },
  {
    id: 'shortcuts',
    get label() {
      return translate('快捷键', 'Shortcuts');
    },
  },
  {
    id: 'version',
    get label() {
      return translate('关于', 'About');
    },
  },
];

const DEV_DIAGNOSTICS_TAB: { id: SettingsTab; readonly label: string } = {
  id: 'diagnostics',
  get label() {
    return translate('日志与诊断', 'Logs & Diagnostics');
  },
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
    return translate('坚果云', 'Nutstore');
  }
  if (cloudStorageMatch) {
    return translate('系统云盘', 'Cloud Drive');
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
  return translate('直读写', 'Local');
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
  unit: '会话文件' | '文件'
): string {
  if (!usage) {
    return vaultPath
      ? translate('正在读取占用…', 'Reading storage usage…')
      : translate('未打开 Vault', 'No Vault open');
  }
  const count = usage.fileCount ?? 0;
  const size = formatBytes(usage.totalBytes ?? 0);
  if (unit === '会话文件') {
    return translate(
      '共 {size}（{count} 个会话文件）',
      count === 1
        ? '{size} total ({count} session file)'
        : '{size} total ({count} session files)',
      { size, count }
    );
  }
  return translate(
    '共 {size}（{count} 个文件）',
    count === 1 ? '{size} total ({count} file)' : '{size} total ({count} files)',
    { size, count }
  );
}

const SYNC_MODE_OPTIONS: Array<{ id: VaultSyncMode; readonly label: string }> = [
  {
    id: 'local',
    get label() {
      return translate('本地 / 云盘', 'Local / Cloud Drive');
    },
  },
  {
    id: 'git',
    get label() {
      return translate('Git 仓库', 'Git Repository');
    },
  },
  {
    id: 's3',
    get label() {
      return translate('S3 存储', 'S3 Storage');
    },
  },
];

interface S3ProviderPresetMeta {
  id: S3ProviderPreset;
  readonly pillLabel: string;
  readonly displayName: string;
  readonly endpointLabel: string;
  readonly endpointPlaceholder: string;
  readonly regionPlaceholder: string;
  defaultRegion: string;
  defaultAddressing: S3AddressingStyle;
  readonly helperHint: string;
}

const S3_PROVIDER_PRESETS: S3ProviderPresetMeta[] = [
  {
    id: 'cloudflare-r2',
    get pillLabel() {
      return translate('Cloudflare R2（推荐）', 'Cloudflare R2 (Recommended)');
    },
    displayName: 'Cloudflare R2',
    get endpointLabel() {
      return translate('R2 Account ID 或 Endpoint', 'R2 Account ID or Endpoint');
    },
    get endpointPlaceholder() {
      return translate(
        '32 位 Account ID 或 https://<account-id>.r2.cloudflarestorage.com',
        '32-char Account ID or https://<account-id>.r2.cloudflarestorage.com'
      );
    },
    regionPlaceholder: 'auto',
    defaultRegion: 'auto',
    defaultAddressing: 'auto',
    get helperHint() {
      return translate(
        '零出口流量费（含 10 GB 免费额度），填写 32 位 Account ID 或 R2 Endpoint URL 即可自动补全。',
        'Zero egress fees (includes 10 GB free tier). Enter your 32-character Account ID or R2 Endpoint URL to auto-complete.'
      );
    },
  },
  {
    id: 'aliyun-oss',
    get pillLabel() {
      return translate('阿里云 OSS', 'Alibaba Cloud OSS');
    },
    get displayName() {
      return translate('阿里云 OSS', 'Alibaba Cloud OSS');
    },
    get endpointLabel() {
      return translate('OSS Endpoint 或存储桶域名', 'OSS Endpoint or Bucket Domain');
    },
    get endpointPlaceholder() {
      return translate(
        'oss-cn-hangzhou.aliyuncs.com 或 bucket.oss-cn-hangzhou.aliyuncs.com',
        'oss-cn-hangzhou.aliyuncs.com or bucket.oss-cn-hangzhou.aliyuncs.com'
      );
    },
    get regionPlaceholder() {
      return translate('自动识别（如 oss-cn-hangzhou）', 'Auto-detected (e.g. oss-cn-hangzhou)');
    },
    defaultRegion: '',
    defaultAddressing: 'virtual-hosted',
    get helperHint() {
      return translate(
        '支持直接粘贴地域 Endpoint 或存储桶外网域名，国内访问低延迟。',
        'Supports pasting a regional Endpoint or public bucket domain directly.'
      );
    },
  },
  {
    id: 'tencent-cos',
    get pillLabel() {
      return translate('腾讯云 COS', 'Tencent Cloud COS');
    },
    get displayName() {
      return translate('腾讯云 COS', 'Tencent Cloud COS');
    },
    get endpointLabel() {
      return translate('COS Endpoint 或存储桶域名', 'COS Endpoint or Bucket Domain');
    },
    get endpointPlaceholder() {
      return translate(
        'cos.ap-shanghai.myqcloud.com 或 bucket-125xxx.cos.ap-shanghai.myqcloud.com',
        'cos.ap-shanghai.myqcloud.com or bucket-125xxx.cos.ap-shanghai.myqcloud.com'
      );
    },
    get regionPlaceholder() {
      return translate('自动识别（如 ap-shanghai）', 'Auto-detected (e.g. ap-shanghai)');
    },
    defaultRegion: '',
    defaultAddressing: 'virtual-hosted',
    get helperHint() {
      return translate(
        '支持粘贴 COS 地域 Endpoint 或完整存储桶访问域名，系统会自动解析地域。',
        'Supports pasting a regional COS Endpoint or full bucket domain; region is detected automatically.'
      );
    },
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
    get helperHint() {
      return translate(
        '标准 Amazon S3，可在下方高级选项中指定 AWS Region（如 us-east-1 / ap-northeast-1）。',
        'Standard Amazon S3. Specify your AWS Region (e.g. us-east-1 / ap-northeast-1) under Advanced Options below.'
      );
    },
  },
  {
    id: 'backblaze-b2',
    pillLabel: 'Backblaze B2',
    displayName: 'Backblaze B2',
    endpointLabel: 'B2 S3 Endpoint',
    endpointPlaceholder: 's3.us-west-004.backblazeb2.com',
    get regionPlaceholder() {
      return translate('自动识别（如 us-west-004）', 'Auto-detected (e.g. us-west-004)');
    },
    defaultRegion: '',
    defaultAddressing: 'path',
    get helperHint() {
      return translate(
        '请使用 B2 S3 兼容 Endpoint 及 Application Key（keyID 与 applicationKey）。',
        'Use your B2 S3-compatible Endpoint and Application Key (keyID and applicationKey).'
      );
    },
  },
  {
    id: 'custom',
    get pillLabel() {
      return translate('自定义 / MinIO', 'Custom / MinIO');
    },
    get displayName() {
      return translate('自定义 / MinIO', 'Custom / MinIO');
    },
    get endpointLabel() {
      return translate('S3 兼容 Endpoint URL', 'S3-Compatible Endpoint URL');
    },
    get endpointPlaceholder() {
      return translate(
        'https://s3.example.com 或 http://127.0.0.1:9000',
        'https://s3.example.com or http://127.0.0.1:9000'
      );
    },
    regionPlaceholder: 'us-east-1',
    defaultRegion: 'us-east-1',
    defaultAddressing: 'path',
    get helperHint() {
      return translate(
        '兼容 MinIO、Ceph、Garage 等自建对象存储，可在高级选项中按需切换 Path / Virtual-Hosted 寻址风格。',
        'Compatible with MinIO, Ceph, Garage, and other self-hosted object stores. Switch Path / Virtual-Hosted addressing under Advanced Options as needed.'
      );
    },
  },
];

const S3_ADDRESSING_OPTIONS: Array<{
  id: S3AddressingStyle;
  readonly label: string;
}> = [
  {
    id: 'auto',
    get label() {
      return translate('自动', 'Auto');
    },
  },
  { id: 'virtual-hosted', label: 'Virtual-Hosted' },
  { id: 'path', label: 'Path' },
];

const S3_ENCRYPTION_MODE_OPTIONS: Array<{
  id: S3EncryptionMode;
  readonly label: string;
}> = [
  {
    id: 'standard',
    get label() {
      return translate('标准同步（明文）', 'Standard Sync (Plaintext)');
    },
  },
  {
    id: 'e2ee',
    get label() {
      return translate(
        '端到端加密（零知识 · 推荐）',
        'End-to-End Encrypted (Zero-Knowledge · Recommended)'
      );
    },
  },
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
    encryptionMode: 'e2ee',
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
  encryptionMode?: S3EncryptionMode;
} {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { syncKey: '' };
    const deepLinkMatch = /beread:\/\/[^\s]*?[?&]key=([^&#\s]+)/i.exec(trimmed);
    if (deepLinkMatch) {
      let key = deepLinkMatch[1];
      try {
        key = decodeURIComponent(key);
      } catch {
        // Keep raw key token if percent-decoding fails
      }
      const encryptionMode: S3EncryptionMode | undefined = /^bereadsync2:/i.test(
        key
      )
        ? 'e2ee'
        : /^bereadsync1:/i.test(key)
          ? 'standard'
          : undefined;
      return {
        syncKey: key,
        ...(encryptionMode ? { encryptionMode } : {}),
      };
    }
    if (trimmed.startsWith('beread://')) {
      return { syncKey: trimmed };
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
        encryptionMode,
      };
    }
    return { syncKey: trimmed };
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
      ...(encryptionMode ? { encryptionMode } : {}),
    };
  }
  return { syncKey: '' };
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
      translate(
        '连接测试未通过，请检查 Endpoint、密钥与存储桶权限',
        'Connection test failed. Check your Endpoint, credentials, and bucket permissions.'
      );
    return { ok: false, message: errText };
  }
  const passphraseVerified =
    typeof rec.passphraseVerified === 'boolean' ? rec.passphraseVerified : null;
  if (passphraseVerified === false) {
    return {
      ok: false,
      message: translate(
        '存储桶连接成功，但端到端加密密码或恢复密钥验证未通过',
        'Bucket connected, but end-to-end encryption passphrase or recovery key verification failed.'
      ),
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

  const parts: string[] = [translate('连接成功', 'Connected')];
  if (latency !== null && Number.isFinite(latency)) {
    parts.push(
      translate('延迟 {ms} ms', 'Latency {ms} ms', {
        ms: Math.round(latency),
      })
    );
  }
  if (remoteFileCount !== null && Number.isFinite(remoteFileCount)) {
    parts.push(
      translate(
        '远端 {count} 个文件',
        remoteFileCount === 1 ? '{count} remote file' : '{count} remote files',
        { count: remoteFileCount }
      )
    );
  }
  if (remoteEncryption === 'e2ee-v2') {
    parts.push(translate('检测到远端端到端加密库', 'Remote E2EE Vault detected'));
    if (passphraseVerified === true) {
      parts.push(translate('密钥验证通过', 'Key verified'));
    } else {
      parts.push(
        translate(
          '请输入加密密码或恢复密钥解锁',
          'Enter passphrase or recovery key to unlock'
        )
      );
    }
  } else if (remoteEncryption === 'standard-v1') {
    parts.push(
      translate(
        '检测到远端标准明文库，开启后将自动合并',
        'Remote standard plaintext Vault detected; enabling sync will merge automatically'
      )
    );
  } else if (hasExisting) {
    parts.push(
      translate(
        '检测到已有知识库记录，开启后将自动合并',
        'Existing Vault data detected; enabling sync will merge automatically'
      )
    );
  } else if (remoteFileCount === 0) {
    parts.push(
      translate(
        '远端前缀为空，开启后将上传本地文档',
        'Remote prefix is empty; enabling sync will upload local documents'
      )
    );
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
      matchedLabels.push(translate('端到端加密', 'End-to-End Encrypted'));
    }
  }

  const summary =
    typeof rec.summary === 'string' && rec.summary.trim()
      ? rec.summary.trim()
      : undefined;
  return { patch, matchedLabels, summary };
}

const COLOR_OPTIONS: Array<{ id: ColorMode; readonly label: string }> = [
  {
    id: 'system',
    get label() {
      return translate('跟随系统', 'System');
    },
  },
  {
    id: 'light',
    get label() {
      return translate('浅色', 'Light');
    },
  },
  {
    id: 'dark',
    get label() {
      return translate('深色', 'Dark');
    },
  },
];

const LANGUAGE_OPTIONS: Array<{
  id: LocalePreference;
  readonly label: string;
}> = [
  {
    id: 'system',
    get label() {
      return translate('跟随系统', 'System');
    },
  },
  { id: 'zh-CN', label: '简体中文' },
  { id: 'en-US', label: 'English' },
];

type DocFontSizeOption = '14' | '15' | '16' | '17';

const DOC_FONT_SIZE_STORAGE_KEY = 'beread.docFontSize.v1';
const DOC_FONT_SIZE_DEFAULT: DocFontSizeOption = '15';

const DOC_FONT_SIZE_OPTIONS: Array<{
  id: DocFontSizeOption;
  readonly label: string;
}> = [
  {
    id: '14',
    get label() {
      return translate('小', 'Small');
    },
  },
  {
    id: '15',
    get label() {
      return translate('标准', 'Default');
    },
  },
  {
    id: '16',
    get label() {
      return translate('舒适', 'Comfortable');
    },
  },
  {
    id: '17',
    get label() {
      return translate('大', 'Large');
    },
  },
];

function readStoredDocFontSize(): DocFontSizeOption {
  try {
    const raw = window.localStorage.getItem(DOC_FONT_SIZE_STORAGE_KEY);
    const normalized = raw?.trim().replace(/px$/i, '');
    if (
      normalized === '14' ||
      normalized === '15' ||
      normalized === '16' ||
      normalized === '17'
    ) {
      return normalized;
    }
  } catch {
    // Ignore storage read errors
  }
  return DOC_FONT_SIZE_DEFAULT;
}

function applyDocFontSize(px: DocFontSizeOption): void {
  if (typeof document !== 'undefined') {
    document.documentElement.style.setProperty(
      '--beread-doc-font-size',
      `${px}px`
    );
  }
}

const PAGE_WIDTH_OPTIONS: Array<{ id: PageWidth; readonly label: string }> = [
  {
    id: 'standard',
    get label() {
      return translate('标准', 'Standard');
    },
  },
  {
    id: 'wide',
    get label() {
      return translate('宽屏', 'Wide');
    },
  },
  {
    id: 'full',
    get label() {
      return translate('全宽', 'Full');
    },
  },
];

function renderAppearanceMiniWindow(variant: 'light' | 'dark'): React.ReactNode {
  return (
    <span className={`beread-appearance-scene is-${variant}`}>
      <span className="beread-appearance-mini-tray">
        <span className="beread-appearance-mini-dots">
          <span className="beread-appearance-mini-dot" />
          <span className="beread-appearance-mini-dot" />
          <span className="beread-appearance-mini-dot" />
        </span>
        <span className="beread-appearance-mini-nav">
          <span className="beread-appearance-mini-nav-bar is-active" />
          <span className="beread-appearance-mini-nav-bar" />
          <span className="beread-appearance-mini-nav-bar is-short" />
        </span>
      </span>
      <span className="beread-appearance-mini-page">
        <span className="beread-appearance-mini-heading" />
        <span className="beread-appearance-mini-line" />
        <span className="beread-appearance-mini-line is-mid" />
        <span className="beread-appearance-mini-line is-short" />
      </span>
    </span>
  );
}

interface BuiltinVendorMeta {
  id: BuiltinVendor;
  readonly label: string;
  defaultBaseUrl: string;
  readonly defaultModelPlaceholder: string;
  apiKeyPlaceholder: string;
  requiresApiKey: boolean;
}

const BUILTIN_VENDORS: ReadonlyArray<BuiltinVendorMeta> = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    get defaultModelPlaceholder() {
      return translate(
        '如 anthropic/claude-sonnet-4（可选）',
        'e.g. anthropic/claude-sonnet-4 (optional)'
      );
    },
    apiKeyPlaceholder: 'sk-or-v1-...',
    requiresApiKey: true,
  },
  {
    id: 'ollama',
    get label() {
      return translate('本地 Ollama', 'Local Ollama');
    },
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    get defaultModelPlaceholder() {
      return translate(
        '如 qwen2.5:14b（留空自动选用首个本地模型）',
        'e.g. qwen2.5:14b (leave blank to pick first local model)'
      );
    },
    apiKeyPlaceholder: '',
    requiresApiKey: false,
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    get defaultModelPlaceholder() {
      return translate(
        '如 claude-sonnet-4-20250514（可选）',
        'e.g. claude-sonnet-4-20250514 (optional)'
      );
    },
    apiKeyPlaceholder: 'sk-ant-...',
    requiresApiKey: true,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    get defaultModelPlaceholder() {
      return translate('如 gpt-4.1（可选）', 'e.g. gpt-4.1 (optional)');
    },
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
  },
  {
    id: 'gemini',
    label: 'Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    get defaultModelPlaceholder() {
      return translate(
        '如 gemini-2.5-pro（可选）',
        'e.g. gemini-2.5-pro (optional)'
      );
    },
    apiKeyPlaceholder: 'AIza...',
    requiresApiKey: true,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    get defaultModelPlaceholder() {
      return translate(
        '如 deepseek-chat（可选）',
        'e.g. deepseek-chat (optional)'
      );
    },
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
  },
  {
    id: 'custom_openai',
    get label() {
      return translate(
        '自定义 OpenAI 兼容接口',
        'Custom OpenAI-Compatible API'
      );
    },
    defaultBaseUrl: '',
    get defaultModelPlaceholder() {
      return translate(
        '如 deepseek-chat 或模型 ID（可选）',
        'e.g. deepseek-chat or model ID (optional)'
      );
    },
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
    return translate(
      '尚未配置内置助手模型服务（支持 OpenRouter 一键登录、本地 Ollama 或 API Key）',
      'Built-in Assistant model provider is not configured yet (supports OpenRouter one-click sign-in, local Ollama, or API Key)'
    );
  }
  if (providerId === 'custom_acp') {
    return translate(
      '尚未配置自定义 ACP 助手的启动命令，或可执行文件不可用',
      'Custom ACP Assistant command is not configured yet, or the executable is unavailable'
    );
  }
  if (providerId === 'tivano') {
    return translate(
      '未检测到可用的 Tivano（需要安装并更新 Tivano）',
      'Tivano was not detected (install and update Tivano)'
    );
  }
  return translate(
    '未检测到 {provider} CLI，请确认已安装并加入 PATH',
    '{provider} CLI was not detected. Make sure it is installed and in your PATH.',
    { provider: providerId }
  );
}

const PERMISSION_MODE_OPTIONS: Array<{
  id: AgentPermissionMode;
  readonly label: string;
  readonly menuLabel: string;
}> = [
  {
    id: 'full_access',
    get label() {
      return translate('完全访问', 'Full Access');
    },
    get menuLabel() {
      return translate(
        '完全访问（允许外部目录与终端命令）',
        'Full Access (Allow external folders and terminal commands)'
      );
    },
  },
  {
    id: 'vault_only',
    get label() {
      return translate('仅当前库', 'Vault Only');
    },
    get menuLabel() {
      return translate(
        '仅当前库（仅读写当前库，禁用终端）',
        'Vault Only (Read/write current Vault only, terminal disabled)'
      );
    },
  },
];

const ASSISTANT_LAYOUT_OPTIONS: Array<{
  id: AssistantLayoutMode;
  readonly label: string;
}> = [
  {
    id: 'floating',
    get label() {
      return translate('悬浮窗', 'Floating');
    },
  },
  {
    id: 'sidebar',
    get label() {
      return translate('右侧边栏', 'Right Sidebar');
    },
  },
];

interface PanelOpacityControlProps {
  open: boolean;
}

const PanelOpacityControl = React.memo<PanelOpacityControlProps>(({ open }) => {
  const { t } = useI18n();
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
          title={t('恢复默认不透明度', 'Reset to default opacity')}
          aria-label={t('恢复默认窗口不透明度', 'Reset window opacity to default')}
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
        aria-label={t('窗口不透明度', 'Window Opacity')}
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
  const { t, locale, resolvedLocale, setLocale } = useI18n();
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
  const appearanceCardRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [aiCacheExpanded, setAiCacheExpanded] = useState(false);
  const [aiServiceExpandState, setAiServiceExpandState] = useState<{
    provider: AgentProviderId;
    expanded: boolean;
  } | null>(null);
  const [loadedS3ConfigVaultPath, setLoadedS3ConfigVaultPath] =
    useState<string>('');
  const [syncExpandState, setSyncExpandState] = useState<{
    path: string;
    expanded: boolean;
  } | null>(null);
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
  const [showMoreCliProviders, setShowMoreCliProviders] = useState(false);
  const [docFontSize, setDocFontSize] =
    useState<DocFontSizeOption>(readStoredDocFontSize);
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

  useEffect(() => {
    applyDocFontSize(docFontSize);
  }, [docFontSize]);

  const handleDocFontSizeChange = useCallback((nextSize: DocFontSizeOption) => {
    setDocFontSize(nextSize);
    applyDocFontSize(nextSize);
    try {
      window.localStorage.setItem(DOC_FONT_SIZE_STORAGE_KEY, nextSize);
    } catch {
      // Ignore storage write errors
    }
  }, []);

  // App keeps this mounted through the closing fade, so reopening within that
  // window must behave like a fresh open.
  useEffect(() => {
    if (open) {
      setActiveTab(resolveTab(initialTab, enableDevDiagnostics));
    } else {
      setHoveredNavIndex(null);
      setDevDiagnosticsUnlocked(false);
      setAiCacheExpanded(false);
      setAiServiceExpandState(null);
      setShowMoreCliProviders(false);
      setSyncExpandState(null);
      setLoadedS3ConfigVaultPath('');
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
      action: 'bound' | 'restored'
    ): { tone: 'info'; message: string } | null => {
      const editorConflicts =
        targetId === 'toggleReadSource' && binding === 'Mod+KeyE'
          ? []
          : findEditorFormattingConflicts(binding);
      if (conflicts.length === 0 && editorConflicts.length === 0) {
        return null;
      }
      const listSep = t('、', ', ');
      const segments: string[] = [];
      if (conflicts.length > 0) {
        segments.push(
          t(
            '原冲突项「{items}」已自动设为未设置',
            'Unbound conflicting shortcut(s): {items}',
            { items: conflicts.map((c) => c.label).join(listSep) }
          )
        );
      }
      if (editorConflicts.length > 0) {
        segments.push(
          t(
            '可视化编辑器内将优先执行此操作并覆盖「{items}」格式快捷键',
            'Takes precedence over editor formatting shortcut(s): {items}',
            { items: editorConflicts.map((c) => c.label).join(listSep) }
          )
        );
      }
      const details = segments.join(t('；', '; '));
      const formatted = formatShortcutForDisplay(binding);
      return {
        tone: 'info',
        message:
          action === 'bound'
            ? t('已绑定为 {binding}，{details}', 'Bound to {binding}; {details}', {
                binding: formatted,
                details,
              })
            : t(
                '已恢复为 {binding}，{details}',
                'Restored to {binding}; {details}',
                {
                  binding: formatted,
                  details,
                }
              ),
      };
    },
    [t]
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
              ? t(
                  '请按下 ⌘ / ⌃ / ⌥（可含 ⇧）加数字键 1–9，或按 Delete 留空、Esc 取消',
                  'Press ⌘ / ⌃ / ⌥ (with optional ⇧) + digit 1–9, Delete to clear, or Esc to cancel'
                )
              : t(
                  '请配合 ⌘ / ⌃ / ⌥ / ⇧ 组合键，或按 Delete 留空、Esc 取消',
                  'Use a ⌘ / ⌃ / ⌥ / ⇧ key combination, Delete to clear, or Esc to cancel'
                ),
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
          'bound'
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
    t,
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

  const applyBuiltinAiConfig = useCallback(
    (
      cfg: AiProvidersConfigView,
      opts?: { preserveOpenRouterManual?: boolean }
    ) => {
      setAiProvidersConfig((prev) =>
        prev ? { ...prev, builtin: cfg.builtin } : cfg
      );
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
    },
    []
  );

  const applyCustomAcpConfig = useCallback((cfg: AiProvidersConfigView) => {
    setAiProvidersConfig((prev) =>
      prev ? { ...prev, customAcp: cfg.customAcp } : cfg
    );
    setCustomAcpCommand(cfg.customAcp.command ?? '');
    setCustomAcpArgs(formatAcpArgsForInput(cfg.customAcp.args ?? []));
    setCustomAcpDisplayLabel(cfg.customAcp.displayLabel ?? '');
  }, []);

  const applyAiProvidersConfig = useCallback(
    (
      cfg: AiProvidersConfigView,
      opts?: { preserveOpenRouterManual?: boolean }
    ) => {
      setAiProvidersConfig(cfg);
      applyBuiltinAiConfig(cfg, opts);
      applyCustomAcpConfig(cfg);
    },
    [applyBuiltinAiConfig, applyCustomAcpConfig]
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
      setShowMoreCliProviders(false);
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

  const selectedVaultItem = useMemo(
    () =>
      knownVaultItems.find(
        (item) => item.path === (selectedVaultPath || vaultPath)
      ) ??
      knownVaultItems.find((item) => item.path === vaultPath) ??
      knownVaultItems[0] ??
      null,
    [knownVaultItems, selectedVaultPath, vaultPath]
  );
  const effectiveSelectedVaultPath = selectedVaultItem?.path ?? vaultPath ?? '';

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
    const targetVaultPath = effectiveSelectedVaultPath;
    setIsLoadingS3Config(true);
    setS3ActionError(null);
    void refreshS3VaultStatus?.(targetVaultPath);

    void Promise.resolve(bridge.s3GetVaultConfig?.(targetVaultPath))
      .then((rawCfg) => {
        if (cancelled) return;
        setLoadedS3ConfigVaultPath(targetVaultPath);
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
        setLoadedS3ConfigVaultPath(targetVaultPath);
        setS3Config(null);
        setS3Form(createEmptyS3FormState());
        setS3FormError(
          t('读取 S3 配置失败：{err}', 'Failed to read S3 configuration: {err}', {
            err: formatErrorMessage(err),
          })
        );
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
          setStorageFeedback(
            t('读取存储占用失败：{err}', 'Failed to read storage usage: {err}', {
              err: formatErrorMessage(err),
            })
          );
          setAiCacheExpanded(true);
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
      setStorageFeedback(
        t('{prefix}：{err}', '{prefix}: {err}', {
          prefix: errorPrefix,
          err: formatErrorMessage(err),
        })
      );
      setAiCacheExpanded(true);
    } finally {
      setBusy(false);
    }
  };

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
    if (!effectiveSelectedVaultPath) {
      return t('请先选择或添加一个 Vault', 'Select or add a Vault first');
    }
    if (isLoadingSelectedGit) {
      return t('正在检测 Git 仓库状态…', 'Checking Git repository status…');
    }
    if (!selectedGitStatus?.isRepo) {
      return t('该目录不是 Git 仓库', 'This folder is not a Git repository');
    }
    if (syncFeedback) return syncFeedback;
    const parts: string[] = [];
    if (selectedGitStatus.dirtyCount > 0) {
      parts.push(
        t(
          '{count} 处未提交变更',
          selectedGitStatus.dirtyCount === 1
            ? '{count} uncommitted change'
            : '{count} uncommitted changes',
          { count: selectedGitStatus.dirtyCount }
        )
      );
    }
    if (selectedGitStatus.ahead > 0) {
      parts.push(
        t(
          '领先远端 {count} 个提交',
          selectedGitStatus.ahead === 1
            ? '{count} commit ahead'
            : '{count} commits ahead',
          { count: selectedGitStatus.ahead }
        )
      );
    }
    if (selectedGitStatus.behind > 0) {
      parts.push(
        t(
          '落后远端 {count} 个提交',
          selectedGitStatus.behind === 1
            ? '{count} commit behind'
            : '{count} commits behind',
          { count: selectedGitStatus.behind }
        )
      );
    }
    return parts.length > 0
      ? parts.join(' · ')
      : t('工作区干净 · 与远端同步', 'Working tree clean · Up to date with remote');
  })();

  const isGitSyncError = Boolean(
    syncFeedback &&
      (syncFeedback.startsWith('同步失败') ||
        syncFeedback.startsWith('Sync failed'))
  );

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
    const prevStatusSeq = useVaultStore.getState().statusMessageSeq;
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
      if (!res) {
        const { statusMessage, statusMessageSeq } = useVaultStore.getState();
        const freshDetail =
          statusMessageSeq !== prevStatusSeq &&
          typeof statusMessage === 'string' &&
          statusMessage.trim().length > 0
            ? statusMessage
                .trim()
                .replace(/^(?:Git\s*)?(?:同步失败|Sync failed)[：:]\s*/i, '')
            : null;
        setSyncFeedback(
          freshDetail
            ? t('同步失败：{detail}', 'Sync failed: {detail}', {
                detail: freshDetail,
              })
            : t(
                '同步失败：未完成同步，请检查仓库配置与网络连接',
                'Sync failed: Check repository configuration and network connection'
              )
        );
      } else {
        setSyncFeedback(res.summary || t('已完成同步', 'Sync completed'));
      }
    } catch (err) {
      setSyncFeedback(
        t('同步失败：{err}', 'Sync failed: {err}', {
          err: formatErrorMessage(err),
        })
      );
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

  const effectiveS3ModeForEngineDesc: S3EncryptionMode =
    s3Config && !isEditingS3 ? connectedEncryptionMode : s3Form.encryptionMode;

  const syncModeRowDesc =
    selectedSyncMode === 'local'
      ? selectedExternalCloudLabel
        ? t(
            '位于 {cloud} 云盘目录，由系统云盘自动同步',
            'Located in {cloud}; synced automatically by your cloud drive',
            { cloud: selectedExternalCloudLabel }
          )
        : t(
            '直接读写本地 Markdown 文件，未启用内置同步',
            'Read and write local Markdown files directly without built-in sync'
          )
      : selectedSyncMode === 'git'
        ? t(
            '通过 Git 分支提交、拉取与推送笔记变更',
            'Commit, pull, and push note changes via Git branches'
          )
        : effectiveS3ModeForEngineDesc === 'e2ee'
          ? t(
              '直连对象存储（零知识端到端加密）',
              'Direct object storage sync (Zero-knowledge end-to-end encrypted)'
            )
          : t(
              '直连对象存储（HTTPS 传输，存储桶内明文存储）',
              'Direct object storage sync (HTTPS transport, stored as plaintext in bucket)'
            );

  const normalizedSelectedVaultKey = effectiveSelectedVaultPath
    ? normalizeS3LookupPath(effectiveSelectedVaultPath)
    : '';
  const activeRecoveryKey = normalizedSelectedVaultKey
    ? pendingRecoveryKeyByVault[normalizedSelectedVaultKey] ?? null
    : null;

  const isSelectedS3Syncing = Boolean(
    isTriggeringS3Sync || selectedS3Status?.phase === 'syncing'
  );

  const isS3ConfigLoadedForVault =
    loadedS3ConfigVaultPath === effectiveSelectedVaultPath &&
    !isLoadingS3Config;
  const isS3Unconfigured =
    (isS3ConfigLoadedForVault && !s3Config) || Boolean(s3FormError);

  const needsSyncAttention =
    (selectedSyncMode === 's3' &&
      (isS3Unconfigured ||
        isEditingS3 ||
        Boolean(activeRecoveryKey) ||
        isConnectedE2eeLocked ||
        selectedS3Status?.phase === 'error' ||
        Boolean(s3ActionError))) ||
    (selectedSyncMode === 'git' && isGitSyncError);

  const prevSyncAttentionRef = useRef<{ path: string; attention: boolean }>({
    path: '',
    attention: false,
  });
  useEffect(() => {
    const prev = prevSyncAttentionRef.current;
    prevSyncAttentionRef.current = {
      path: effectiveSelectedVaultPath,
      attention: needsSyncAttention,
    };
    if (
      prev.path === effectiveSelectedVaultPath &&
      !prev.attention &&
      needsSyncAttention
    ) {
      setSyncExpandState((curr) =>
        curr && curr.path === effectiveSelectedVaultPath && curr.expanded
          ? curr
          : null
      );
    }
  }, [effectiveSelectedVaultPath, needsSyncAttention]);

  const manualSyncExpanded =
    syncExpandState?.path === effectiveSelectedVaultPath
      ? syncExpandState.expanded
      : null;
  const syncSectionExpanded = manualSyncExpanded ?? needsSyncAttention;

  const s3HeaderSource =
    s3Config ??
    (!isS3ConfigLoadedForVault && selectedS3Status?.configured
      ? selectedS3Status
      : null);
  const isS3ConnectedForHeader = Boolean(s3HeaderSource);

  const syncTrayTitle = (() => {
    if (selectedSyncMode === 's3') {
      return isS3ConnectedForHeader && s3HeaderSource
        ? getS3ProviderMeta(s3HeaderSource.provider ?? undefined).displayName
        : t('S3 存储', 'S3 Storage');
    }
    if (selectedSyncMode === 'git') {
      return t('Git 仓库', 'Git Repository');
    }
    return selectedExternalCloudLabel ?? t('本地存储', 'Local Storage');
  })();

  const syncTraySubtitle = (() => {
    if (selectedSyncMode === 's3') {
      if (isS3ConnectedForHeader && s3HeaderSource) {
        const cleanPrefix = (s3HeaderSource.prefix ?? '').replace(
          /^\/+|\/+$/g,
          ''
        );
        const isE2ee =
          s3HeaderSource.encryptionMode === 'e2ee' ||
          connectedEncryptionMode === 'e2ee';
        const autoSync = s3HeaderSource.autoSyncEnabled ?? true;
        return `${s3HeaderSource.bucket}${
          cleanPrefix ? ` / ${cleanPrefix}` : ''
        }${isE2ee ? ` · ${t('端到端加密', 'End-to-End Encrypted')}` : ''}${
          autoSync ? ` · ${t('自动同步', 'Auto-Sync')}` : ''
        }`;
      }
      return isLoadingS3Config
        ? t('正在读取 S3 同步配置…', 'Reading S3 sync configuration…')
        : t(
            '尚未配置对象存储连接，支持配对码或密钥接入',
            'Object storage not configured yet; connect with a pairing code or access keys'
          );
    }
    if (selectedSyncMode === 'git') {
      if (isLoadingSelectedGit) {
        return t('正在检测 Git 仓库状态…', 'Checking Git repository status…');
      }
      if (selectedGitStatus?.isRepo) {
        return `${selectedGitStatus.branch || 'HEAD'} · ${gitStatusDesc}`;
      }
      return gitStatusDesc;
    }
    return syncModeRowDesc;
  })();

  const { summary: syncTraySummary, tone: syncTraySummaryTone } = ((): {
    summary: string;
    tone: SettingsDisclosureSummaryTone;
  } => {
    if (selectedSyncMode === 's3') {
      if (!isS3ConnectedForHeader) {
        return { summary: t('未开启', 'Off'), tone: 'default' };
      }
      if (selectedS3Status?.phase === 'error' || Boolean(s3ActionError)) {
        return { summary: t('同步异常', 'Sync Error'), tone: 'error' };
      }
      if (isSelectedS3Syncing) {
        return { summary: t('同步中…', 'Syncing…'), tone: 'syncing' };
      }
      if (isConnectedE2eeLocked) {
        return { summary: t('待解锁', 'Locked'), tone: 'warning' };
      }
      return { summary: t('已连接', 'Connected'), tone: 'default' };
    }
    if (selectedSyncMode === 'git') {
      if (isSyncing) {
        return { summary: t('同步中…', 'Syncing…'), tone: 'syncing' };
      }
      if (isGitSyncError) {
        return { summary: t('同步异常', 'Sync Error'), tone: 'error' };
      }
      return {
        summary: selectedGitStatus?.isRepo
          ? t('已开启', 'Enabled')
          : t('未开启', 'Off'),
        tone: 'default',
      };
    }
    return {
      summary: selectedExternalCloudLabel
        ? t('已开启', 'Enabled')
        : t('未开启', 'Off'),
      tone: 'default',
    };
  })();

  useEffect(() => {
    if (
      !open ||
      activeTab !== 'vault' ||
      !syncSectionExpanded ||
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
    syncSectionExpanded,
    selectedSyncMode,
    effectiveSelectedVaultPath,
    isLoadingS3Config,
    isEditingS3,
    s3Config?.encryptionMode,
    isConnectedE2eeLocked,
    unlockKind,
  ]);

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
            existing.lastError.toLowerCase().includes('locked') ||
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
        ? t(
            '请输入 R2 Account ID 或 Endpoint URL',
            'Enter your R2 Account ID or Endpoint URL'
          )
        : t('请输入 S3 Endpoint', 'Enter an S3 Endpoint');
    }
    if (s3Form.provider === 'aws-s3' && !endpoint && !s3Form.region.trim()) {
      return t(
        '请输入 AWS Endpoint 或在高级选项中填写 Region',
        'Enter an AWS Endpoint or specify a Region under Advanced Options'
      );
    }
    if (!s3Form.accessKeyId.trim()) {
      return t('请输入 Access Key ID', 'Enter an Access Key ID');
    }
    if (!shouldUseExistingS3Secret && !s3Form.secretAccessKey.trim()) {
      return t('请输入 Secret Access Key', 'Enter a Secret Access Key');
    }
    if (requireBucket && !s3Form.bucket.trim()) {
      return t('请输入或选择存储桶（Bucket）', 'Enter or select a Bucket');
    }
    if (requireE2eeCredentials && s3Form.encryptionMode === 'e2ee') {
      if (s3Form.e2eeSetupIntent === 'create') {
        if (!s3Form.e2eePassphrase) {
          return t(
            '请设置同步加密密码（至少 8 位）',
            'Set an encryption passphrase (at least 8 characters)'
          );
        }
        if (s3Form.e2eePassphrase.length < 8) {
          return t(
            '同步加密密码长度至少为 8 位',
            'Encryption passphrase must be at least 8 characters'
          );
        }
        if (s3Form.e2eePassphrase !== s3Form.e2eePassphraseConfirm) {
          return t(
            '两次输入的同步加密密码不一致',
            'Encryption passphrases do not match'
          );
        }
      } else if (!canReuseUnlockedE2eeSession) {
        if (s3Form.e2eeUnlockKind === 'recovery') {
          if (!s3Form.e2eeRecoveryKey.trim()) {
            return t(
              '请输入恢复密钥（BRK2-...）',
              'Enter your recovery key (BRK2-...)'
            );
          }
        } else if (!s3Form.e2eePassphrase) {
          return t(
            '请输入此加密库的同步加密密码',
            'Enter the encryption passphrase for this Vault'
          );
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
        message: t(
          '粘贴内容为空，请粘贴配对码、Endpoint 或密钥信息。',
          'Clipboard text is empty. Paste a pairing code, Endpoint, or access keys.'
        ),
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
      const e2eeLabel = t('端到端加密', 'End-to-End Encrypted');
      if (!patch.encryptionMode && tokenPayload.encryptionMode === 'e2ee') {
        patch.encryptionMode = 'e2ee';
        patch.e2eeSetupIntent = 'existing';
        if (!matchedLabels.includes(e2eeLabel)) {
          matchedLabels.push(e2eeLabel);
        }
      } else if (
        !patch.encryptionMode &&
        tokenPayload.encryptionMode === 'standard'
      ) {
        patch.encryptionMode = 'standard';
      }
      if (Object.keys(patch).length === 0) {
        setS3PasteFeedback({
          tone: 'error',
          message: t(
            '未能从粘贴内容中识别出 S3 配置或配对码，请检查格式或手动填写。',
            'Could not detect S3 configuration or a pairing code from the pasted text. Check the format or fill in manually.'
          ),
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
            ? t('已自动填充：{items}', 'Autofilled: {items}', {
                items: matchedLabels.join(' · '),
              })
            : t('已智能识别并填充 S3 配置', 'Detected and filled S3 configuration')),
      });
    } catch (err) {
      setS3PasteFeedback({
        tone: 'error',
        message: t('智能识别失败：{err}', 'Smart paste failed: {err}', {
          err: formatErrorMessage(err),
        }),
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
          ? t(
              '未能读取系统剪贴板权限，请在下方输入框直接 ⌘V 粘贴配置或配对码。',
              'Clipboard access unavailable. Press ⌘V in the box below to paste your configuration or pairing code.'
            )
          : t(
              '剪贴板当前为空，可在下方输入框粘贴配置或配对码。',
              'Clipboard is empty. Paste your configuration or pairing code in the box below.'
            ),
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
      setBucketDiscoveryFeedback(
        t(
          '获取存储桶列表时请重新输入 Secret Access Key',
          'Re-enter your Secret Access Key to list buckets'
        )
      );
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
        setBucketDiscoveryFeedback(
          t(
            '连接成功，但未发现可用存储桶，请手动输入 Bucket 名称。',
            'Connected, but no buckets were found. Enter a Bucket name manually.'
          )
        );
      } else {
        setBucketDiscoveryFeedback(
          t(
            '已获取 {count} 个存储桶，点击下方标签即可填入。',
            'Found {count} bucket(s). Click a chip below to select.',
            { count: buckets.length }
          )
        );
      }
    } catch (err) {
      setDiscoveredBuckets([]);
      setBucketDiscoveryFeedback(
        t('获取存储桶列表失败：{err}', 'Failed to list buckets: {err}', {
          err: formatErrorMessage(err),
        })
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
        message: t('连接测试失败：{err}', 'Connection test failed: {err}', {
          err: formatErrorMessage(err),
        }),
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
        setLoadedS3ConfigVaultPath(targetVaultPath);
        setSyncExpandState({ path: targetVaultPath, expanded: true });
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
            t(
              '检测到远端前缀已启用端到端加密，已自动切换为加密模式，请输入加密密码或恢复密钥解锁。',
              'Detected an end-to-end encrypted Vault at this remote prefix. Switched to encrypted mode; enter your passphrase or recovery key to unlock.'
            )
        );
      } else if (
        errCode === 'EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED' ||
        rawMessage.includes('EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED')
      ) {
        const cleaned = rawMessage
          .replace(/^\[EXISTING_REMOTE_VAULT_CONFIRM_REQUIRED\]\s*/i, '')
          .trim();
        setConfirmExistingRemoteMsg(
          cleaned ||
            t(
              '该远端前缀下已存在同步数据，确认连接后将与当前本地目录合并同步。',
              'Existing sync data was found under this remote prefix. Confirming will merge and sync with your local folder.'
            )
        );
      } else {
        setConfirmExistingRemoteMsg(null);
        setS3FormError(
          t('验证并保存失败：{err}', 'Failed to verify and save: {err}', {
            err: rawMessage,
          })
        );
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
      setS3ActionError(
        t('更新自动同步失败：{err}', 'Failed to update Auto-Sync: {err}', {
          err: formatErrorMessage(err),
        })
      );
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
      setS3ActionError(
        t('S3 同步失败：{err}', 'S3 sync failed: {err}', {
          err: formatErrorMessage(err),
        })
      );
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
        setUnlockError(
          t('请输入恢复密钥（BRK2-...）', 'Enter your recovery key (BRK2-...)')
        );
        return;
      }
    } else if (!unlockPassphrase) {
      setUnlockError(t('请输入同步加密密码', 'Enter your encryption passphrase'));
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
        setSyncExpandState({ path: targetVaultPath, expanded: true });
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
      setUnlockError(t('解锁失败：{err}', 'Unlock failed: {err}', { err: message }));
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
      setS3ActionError(
        t('锁定密钥失败：{err}', 'Failed to lock key: {err}', { err: message })
      );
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
        setChangePassphraseError(
          t('请输入恢复密钥（BRK2-...）', 'Enter your recovery key (BRK2-...)')
        );
        return;
      }
    } else if (!changeCurrentPassphrase) {
      setChangePassphraseError(
        t('请输入当前同步加密密码', 'Enter your current encryption passphrase')
      );
      return;
    }
    if (!changeNewPassphrase || changeNewPassphrase.length < 8) {
      setChangePassphraseError(
        t(
          '新加密密码长度至少为 8 位',
          'New encryption passphrase must be at least 8 characters'
        )
      );
      return;
    }
    if (changeNewPassphrase !== changeNewPassphraseConfirm) {
      setChangePassphraseError(
        t('两次输入的新加密密码不一致', 'New encryption passphrases do not match')
      );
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
        setS3ActionSuccess(
          t(
            '加密密码已更新，原恢复密钥继续有效。',
            'Encryption passphrase updated. Your existing recovery key remains valid.'
          )
        );
      }
      void refreshS3VaultStatus?.(targetVaultPath);
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { message } = extractS3ErrorInfo(err);
      setChangePassphraseError(
        t(
          '修改加密密码失败：{err}',
          'Failed to change encryption passphrase: {err}',
          { err: message }
        )
      );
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
      setMigrateE2eeError(
        t(
          '请设置至少 8 位同步加密密码',
          'Set an encryption passphrase of at least 8 characters'
        )
      );
      return;
    }
    if (migratePassphrase !== migratePassphraseConfirm) {
      setMigrateE2eeError(
        t('两次输入的同步加密密码不一致', 'Encryption passphrases do not match')
      );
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
        if (
          summary.includes('迁移信标暂未写入成功') ||
          /migration beacon/i.test(summary)
        ) {
          setS3ActionSuccess(
            t(
              '已将当前设备升级为端到端加密。',
              'Upgraded this device to end-to-end encryption.'
            )
          );
          setS3ActionError(
            t(
              '旧目录迁移信标暂未写入成功，下次同步将自动重试；在此之前其他设备暂未收到自动切换通知。',
              'Legacy prefix migration beacon could not be written yet and will retry on next sync; other devices will not auto-switch until then.'
            )
          );
        } else {
          setS3ActionSuccess(
            t(
              '已升级为端到端加密；其他已连接设备下次同步时将自动切换，仅需输入一次加密密码即可继续同步。',
              'Upgraded to end-to-end encryption. Other connected devices will automatically switch on next sync after entering the passphrase once.'
            )
          );
        }
      }
      void refreshS3VaultStatus?.(targetVaultPath);
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { message } = extractS3ErrorInfo(err);
      setMigrateE2eeError(
        t(
          '升级端到端加密失败：{err}',
          'Failed to upgrade to end-to-end encryption: {err}',
          { err: message }
        )
      );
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
      t(
        'BeRead 端到端加密同步 · 恢复密钥备份',
        'BeRead End-to-End Encrypted Sync · Recovery Key Backup'
      ),
      '====================================',
      t('工作库：{vault}', 'Vault: {vault}', { vault: vaultLabel }),
      ...(effectiveSelectedVaultPath
        ? [
            t('本地路径：{path}', 'Local Path: {path}', {
              path: effectiveSelectedVaultPath,
            }),
          ]
        : []),
      ...(s3Config?.bucket
        ? [
            t('远端位置：{loc}', 'Remote Location: {loc}', {
              loc: `${s3Config.bucket}${
                s3Config.prefix ? ` / ${s3Config.prefix}` : ''
              }`,
            }),
          ]
        : []),
      t('生成时间：{time}', 'Generated At: {time}', {
        time: new Date().toISOString(),
      }),
      '',
      t('恢复密钥（Recovery Key）：', 'Recovery Key:'),
      activeRecoveryKey,
      '',
      t(
        '说明：遗忘同步加密密码时，凭此恢复密钥即可解锁或重置密码；且本地文件夹中的 .md 原文始终以明文完整保留在您的设备上。',
        'Note: If you forget your encryption passphrase, this recovery key lets you unlock or reset it. Plain .md files in your local folder always remain intact on your device.'
      ),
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
        throw new Error(
          t('未能导出有效的配对码', 'Failed to export a valid pairing code')
        );
      }
      setPairingPayload(payload);
    } catch (err) {
      setPairingPayload(null);
      setPairingError(
        t('生成配对码失败：{err}', 'Failed to generate pairing code: {err}', {
          err: formatErrorMessage(err),
        })
      );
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
      setLoadedS3ConfigVaultPath(effectiveSelectedVaultPath);
      setSyncExpandState({ path: effectiveSelectedVaultPath, expanded: true });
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
      setS3ActionError(
        t('断开 S3 连接失败：{err}', 'Failed to disconnect S3: {err}', {
          err: formatErrorMessage(err),
        })
      );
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
          t(
            '已清理云端旧明文副本（保留升级信标供其他设备自动接入）',
            'Cleaned legacy cloud plaintext backup (kept migration beacon for other devices)'
          )
        );
      }
    } catch (err) {
      if (latestSelectedVaultPathRef.current !== targetVaultPath) return;
      const { message } = extractS3ErrorInfo(err);
      setS3ActionError(
        t(
          '清理旧明文失败：{err}',
          'Failed to clean legacy plaintext backup: {err}',
          { err: message }
        )
      );
    } finally {
      setIsCleaningLegacyPlaintext(false);
    }
  };

  const toggleAiMenu = (
    kind: AiMenuKind,
    e: React.MouseEvent<HTMLButtonElement>
  ) => {
    if (isAgentStreaming) return;
    const rect = e.currentTarget.getBoundingClientRect();
    setShowMoreCliProviders(false);
    setOpenAiMenu((prev) =>
      prev?.kind === kind ? null : { kind, x: rect.left, y: rect.bottom + 6 }
    );
  };

  const effectiveProviders = providers.length > 0 ? providers : FALLBACK_PROVIDERS;
  const providerOptions = effectiveProviders.map((p) => {
    const localizedBaseLabel =
      p.id === 'builtin' && p.label === 'BeRead 内置助手'
        ? t('BeRead 内置助手', 'BeRead Built-in Assistant')
        : p.id === 'custom_acp' && p.label === '自定义 ACP 助手'
          ? t('自定义 ACP 助手', 'Custom ACP Assistant')
          : p.label;
    const uninstalledLabel =
      p.id === 'builtin' || p.id === 'custom_acp'
        ? t('{label}（未配置）', '{label} (Not Configured)', {
            label: localizedBaseLabel,
          })
        : p.id === 'tivano'
          ? t(
              '{label}（需要安装并更新 Tivano）',
              '{label} (Install & Update Tivano)',
              { label: localizedBaseLabel }
            )
          : t('{label}（未安装）', '{label} (Not Installed)', {
              label: localizedBaseLabel,
            });
    return {
      id: p.id,
      baseLabel: localizedBaseLabel,
      menuLabel: p.available ? localizedBaseLabel : uninstalledLabel,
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

  const combinedAiCacheBytes =
    (chatUsage?.totalBytes ?? 0) + (snapshotUsage?.totalBytes ?? 0);
  const aiCacheSummary =
    combinedAiCacheBytes > 0
      ? t('共 {size}', '{size} total', { size: formatBytes(combinedAiCacheBytes) })
      : t('暂无缓存', 'No cache');

  const isAiProviderUnconfigured =
    (providers.length > 0 || !isRefreshingProviders) &&
    !selectedProviderOption?.available;
  const hasActiveAiProviderFlow =
    activeProvider === 'builtin'
      ? Boolean(
          isOpenRouterAuthorizing ||
            isSavingBuiltin ||
            isTestingBuiltin ||
            builtinFeedback
        )
      : activeProvider === 'custom_acp'
        ? Boolean(isSavingCustomAcp || customAcpFeedback)
        : false;
  const needsAiServiceConfigOpen =
    isAiProviderUnconfigured || hasActiveAiProviderFlow;
  const manualAiServiceExpanded =
    aiServiceExpandState?.provider === activeProvider
      ? aiServiceExpandState.expanded
      : null;
  const isAiServiceConfigExpanded =
    manualAiServiceExpanded ?? needsAiServiceConfigOpen;

  const aiServiceTraySubtitle =
    activeProvider === 'builtin'
      ? selectedProviderOption?.available
        ? t(
            '管理模型提供方、API 密钥与默认模型（本地独立存储）',
            'Manage model provider, API key, and default model (stored locally)'
          )
        : t(
            '支持 OpenRouter 一键登录、本地 Ollama 或自带 API Key',
            'Supports OpenRouter one-click sign-in, local Ollama, or your own API Key'
          )
      : selectedProviderOption?.available
        ? t(
            '管理 ACP 可执行文件、启动参数与显示名称',
            'Manage ACP executable, launch arguments, and display name'
          )
        : t(
            '配置支持 Agent Client Protocol (stdio) 的本地可执行命令',
            'Configure a local executable speaking Agent Client Protocol (stdio)'
          );

  const {
    summary: aiServiceTraySummary,
    tone: aiServiceTrayTone,
  }: { summary: string; tone: SettingsDisclosureSummaryTone } =
    activeProvider === 'builtin' && isOpenRouterAuthorizing
      ? { summary: t('授权中…', 'Authorizing…'), tone: 'syncing' }
      : (activeProvider === 'builtin' && builtinFeedback?.tone === 'error') ||
          (activeProvider === 'custom_acp' &&
            customAcpFeedback?.tone === 'error')
        ? { summary: t('配置异常', 'Config Error'), tone: 'error' }
        : selectedProviderOption?.available
          ? { summary: t('已配置', 'Configured'), tone: 'default' }
          : { summary: t('待配置', 'Setup Required'), tone: 'default' };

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
    setAiServiceExpandState({ provider: 'builtin', expanded: true });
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
        message: t(
          '请填写自定义 OpenAI 兼容接口地址',
          'Enter your custom OpenAI-compatible API URL'
        ),
      });
      return;
    }
    setAiServiceExpandState({ provider: 'builtin', expanded: true });
    setIsSavingBuiltin(true);
    setBuiltinFeedback(null);
    try {
      const updated = await bridge.saveBuiltinAiConfig(buildBuiltinSaveInput());
      if (!isMountedRef.current) return;
      applyBuiltinAiConfig(updated, {
        preserveOpenRouterManual: builtinVendor === 'openrouter' && showOpenRouterManualKey,
      });
      await refreshBuiltinRuntimeState();
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'ok',
        message: t('内置助手配置已保存', 'Built-in Assistant configuration saved'),
      });
    } catch (err) {
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'error',
        message: t('保存配置失败：{err}', 'Failed to save configuration: {err}', {
          err: formatErrorMessage(err),
        }),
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
        message: t(
          '请先填写自定义 OpenAI 兼容接口地址',
          'Enter your custom OpenAI-compatible API URL first'
        ),
      });
      return;
    }
    setAiServiceExpandState({ provider: 'builtin', expanded: true });
    setIsTestingBuiltin(true);
    setBuiltinFeedback(null);
    try {
      if (hasUnsavedBuiltinChanges) {
        const updated = await bridge.saveBuiltinAiConfig(buildBuiltinSaveInput());
        if (!isMountedRef.current) return;
        applyBuiltinAiConfig(updated, {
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
        message: t(
          '连接成功，已加载 {count} 个可用模型',
          'Connected; loaded {count} available model(s)',
          { count: models.length }
        ),
      });
    } catch (err) {
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'error',
        message: t('连接测试失败：{err}', 'Connection test failed: {err}', {
          err: formatErrorMessage(err),
        }),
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
    setAiServiceExpandState({ provider: 'builtin', expanded: true });
    const seq = ++pkceAttemptSeqRef.current;
    setIsOpenRouterAuthorizing(true);
    setBuiltinFeedback(null);
    try {
      const updated = await bridge.startOpenRouterPkceLogin(resolvedLocale);
      if (!isMountedRef.current || pkceAttemptSeqRef.current !== seq) return;
      applyBuiltinAiConfig(updated);
      await refreshBuiltinRuntimeState();
      if (!isMountedRef.current || pkceAttemptSeqRef.current !== seq) return;
      setBuiltinFeedback({
        tone: 'ok',
        message: t(
          '已完成 OpenRouter 授权，可直接开始对话',
          'OpenRouter authorization complete. Ready to chat.'
        ),
      });
    } catch (err) {
      if (!isMountedRef.current || pkceAttemptSeqRef.current !== seq) return;
      if (isCancelledPkceError(err)) {
        setBuiltinFeedback({
          tone: 'info',
          message: t('已取消 OpenRouter 授权', 'OpenRouter authorization cancelled'),
        });
      } else {
        setBuiltinFeedback({
          tone: 'error',
          message: t(
            'OpenRouter 授权失败：{err}',
            'OpenRouter authorization failed: {err}',
            { err: formatErrorMessage(err) }
          ),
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
    setBuiltinFeedback({
      tone: 'info',
      message: t('已取消 OpenRouter 授权', 'OpenRouter authorization cancelled'),
    });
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
    setAiServiceExpandState({ provider: 'builtin', expanded: true });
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
      applyBuiltinAiConfig(updated);
      await refreshBuiltinRuntimeState();
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'info',
        message: t('已断开 OpenRouter 授权', 'Disconnected OpenRouter'),
      });
    } catch (err) {
      if (!isMountedRef.current) return;
      setBuiltinFeedback({
        tone: 'error',
        message: t('断开授权失败：{err}', 'Failed to disconnect: {err}', {
          err: formatErrorMessage(err),
        }),
      });
    } finally {
      if (isMountedRef.current) setIsSavingBuiltin(false);
    }
  };

  const handleSaveCustomAcp = async () => {
    if (isSavingCustomAcp || isAgentStreaming) return;
    setAiServiceExpandState({ provider: 'custom_acp', expanded: true });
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
      applyCustomAcpConfig(updated);
      useAgentStore.getState().invalidateProviderRuntimeSession('custom_acp');
      await useAgentStore
        .getState()
        .refreshProviders({ persistPrefs: false, preserveSelection: true });
      if (!isMountedRef.current) return;
      const probed = useAgentStore
        .getState()
        .providers.find((p) => p.id === 'custom_acp');
      if (!updated.customAcp.command.trim()) {
        setCustomAcpFeedback({
          tone: 'info',
          message: t('已清除自定义 ACP 配置', 'Cleared Custom ACP configuration'),
        });
      } else if (probed?.available) {
        setCustomAcpFeedback({
          tone: 'ok',
          message: t(
            '已保存并检测到可执行文件：{path}',
            'Saved and detected executable: {path}',
            { path: probed.binaryPath || updated.customAcp.command }
          ),
        });
      } else {
        setCustomAcpFeedback({
          tone: 'error',
          message: t(
            '配置已保存，但未检测到可执行命令「{cmd}」，请检查路径或 PATH',
            'Configuration saved, but executable "{cmd}" was not found. Check the path or your PATH.',
            { cmd: updated.customAcp.command }
          ),
        });
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      setCustomAcpFeedback({
        tone: 'error',
        message: t(
          '保存自定义 ACP 配置失败：{err}',
          'Failed to save Custom ACP configuration: {err}',
          { err: formatErrorMessage(err) }
        ),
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
      ?.label ?? t('完全访问', 'Full Access');

  const isBuiltinFormBusy =
    isSavingBuiltin ||
    isTestingBuiltin ||
    isOpenRouterAuthorizing ||
    isAgentStreaming;

  const builtinProviderOptions = providerOptions.filter(
    (opt) => opt.id === 'builtin'
  );
  const detectedCliProviderOptions = providerOptions.filter(
    (opt) => opt.id !== 'builtin' && opt.available
  );
  const moreCliProviderOptions = providerOptions.filter(
    (opt) => opt.id !== 'builtin' && !opt.available
  );

  const renderProviderMenuItem = (
    opt: (typeof providerOptions)[number]
  ): ContextMenuItem => ({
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
  });

  const activeAiMenuConfig =
    openAiMenu?.kind === 'provider'
      ? {
          ariaLabel: t('默认助手', 'Default Assistant'),
          triggerRef: providerBtnRef,
          items: (() => {
            const items: ContextMenuItem[] = [];
            if (builtinProviderOptions.length > 0) {
              items.push({
                type: 'header',
                id: 'provider-group-builtin',
                label: t('内置助手', 'Built-in Assistant'),
              });
              for (const opt of builtinProviderOptions) {
                items.push(renderProviderMenuItem(opt));
              }
            }
            if (detectedCliProviderOptions.length > 0) {
              if (items.length > 0) {
                items.push({
                  type: 'divider',
                  id: 'provider-divider-detected',
                });
              }
              items.push({
                type: 'header',
                id: 'provider-group-detected-cli',
                label: t('已检测到的本地 CLI', 'Detected Local CLIs'),
              });
              for (const opt of detectedCliProviderOptions) {
                items.push(renderProviderMenuItem(opt));
              }
            }
            if (moreCliProviderOptions.length > 0) {
              if (items.length > 0) {
                items.push({
                  type: 'divider',
                  id: 'provider-divider-more',
                });
              }
              const nextExpanded = !showMoreCliProviders;
              const keepMenu = openAiMenu;
              items.push({
                id: 'provider-group-more-cli-toggle',
                label: showMoreCliProviders
                  ? t('收起更多外部 CLI', 'Hide More External CLIs')
                  : t(
                      '更多外部 CLI（{count}）',
                      'More External CLIs ({count})',
                      { count: moreCliProviderOptions.length }
                    ),
                icon: showMoreCliProviders ? (
                  <ChevronDownIcon size={12} />
                ) : (
                  <ChevronRightSmallIcon size={12} />
                ),
                onSelect: () => {
                  setShowMoreCliProviders(nextExpanded);
                  setOpenAiMenu(keepMenu);
                },
              });
              if (showMoreCliProviders) {
                for (const opt of moreCliProviderOptions) {
                  items.push(renderProviderMenuItem(opt));
                }
              }
            }
            return items;
          })(),
        }
      : openAiMenu?.kind === 'permission'
        ? {
            ariaLabel: t('访问权限', 'Access Scope'),
            triggerRef: permissionBtnRef,
            items: PERMISSION_MODE_OPTIONS.map((opt): ContextMenuItem => {
              const disabled = opt.id === 'full_access' && !fullAccessSupported;
              return {
                id: opt.id,
                label: disabled
                  ? activeProvider === 'tivano'
                    ? t(
                        '{label} · 需更新 Tivano',
                        '{label} · Requires Tivano Update',
                        { label: opt.menuLabel }
                      )
                    : activeProvider === 'builtin'
                      ? t(
                          '{label} · 内置助手仅限当前库',
                          '{label} · Built-in Assistant is Vault-only',
                          { label: opt.menuLabel }
                        )
                      : t(
                          '{label} · {provider} 暂不支持',
                          '{label} · Not supported by {provider}',
                          { label: opt.menuLabel, provider: activeProviderLabel }
                        )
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
      aria-label={t('应用设置', 'Settings')}
      aria-hidden={!open}
    >
      <div className="beread-settings-drag-bar" data-tauri-drag-region />

      <div className="beread-settings-tray-slot">
        <div className="beread-settings-tray">
          <button
            type="button"
            className="beread-settings-back-btn"
            onClick={onClose}
            title={t('返回阅读工作区 (Esc)', 'Back to reading workspace (Esc)')}
            aria-label={t('返回主界面', 'Back to Workspace')}
            tabIndex={open ? 0 : -1}
          >
            <span className="beread-settings-back-mark" aria-hidden="true">
              <SettingsBackMark />
            </span>
            <span className="beread-settings-back-label">
              {t('主界面', 'Workspace')}
            </span>
          </button>

          <nav
            className={`beread-settings-nav${hoveredNavIndex !== null ? ' is-hovering' : ''}`}
            role="tablist"
            aria-orientation="vertical"
            aria-label={t('设置分类', 'Settings categories')}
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
                  tabIndex={
                    open && (active || (activeTab === 'hushwood' && index === 0))
                      ? 0
                      : -1
                  }
                >
                  <span className="beread-settings-nav-label">{tab.label}</span>
                  {tab.id === 'version' && hasVersionUpdateDot && (
                    <span
                      className="beread-update-dot"
                      aria-label={t('有可用更新', 'Update available')}
                    />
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

          <div className="beread-settings-tray-bottom">
            <button
              type="button"
              className={`beread-settings-hushwood-btn${
                activeTab === 'hushwood' ? ' is-active' : ''
              }`}
              aria-label="hushwood"
              aria-pressed={activeTab === 'hushwood'}
              tabIndex={open ? 0 : -1}
              onClick={() => {
                setActiveTab('hushwood');
                if (detailScrollRef.current) {
                  detailScrollRef.current.scrollTop = 0;
                }
              }}
            >
              <span
                className="beread-settings-hushwood-seal"
                aria-hidden="true"
                style={{
                  WebkitMaskImage: `url("${hushwoodBrandSealSvg}")`,
                  maskImage: `url("${hushwoodBrandSealSvg}")`,
                }}
              />
              <span
                className="beread-settings-hushwood-wordmark"
                aria-hidden="true"
                style={{
                  WebkitMaskImage: `url("${hushwoodWordmarkSvg}")`,
                  maskImage: `url("${hushwoodWordmarkSvg}")`,
                }}
              />
            </button>
          </div>
        </div>
      </div>

      <div ref={detailScrollRef} className="beread-settings-detail-scroll">
        <div
          className={`beread-settings-detail-inner${
            activeTab === 'hushwood' ? ' is-hushwood-tab' : ''
          }`}
        >
          {activeTab === 'appearance' && (
            <SettingsPanel title={t('外观', 'Appearance')}>
              <SettingsSection title={t('明暗模式', 'Color Mode')}>
                <div
                  className="beread-appearance-picker"
                  role="radiogroup"
                  aria-label={t('明暗模式', 'Color Mode')}
                >
                  {COLOR_OPTIONS.map((opt, idx) => {
                    const active = colorMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        ref={(el) => {
                          appearanceCardRefs.current[idx] = el;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`beread-appearance-card is-${opt.id}${active ? ' is-active' : ''}`}
                        onClick={() =>
                          useVaultStore.getState().setColorMode(opt.id)
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                            e.preventDefault();
                            const nextIdx = (idx + 1) % COLOR_OPTIONS.length;
                            useVaultStore
                              .getState()
                              .setColorMode(COLOR_OPTIONS[nextIdx].id);
                            appearanceCardRefs.current[nextIdx]?.focus();
                          } else if (
                            e.key === 'ArrowLeft' ||
                            e.key === 'ArrowUp'
                          ) {
                            e.preventDefault();
                            const prevIdx =
                              (idx - 1 + COLOR_OPTIONS.length) %
                              COLOR_OPTIONS.length;
                            useVaultStore
                              .getState()
                              .setColorMode(COLOR_OPTIONS[prevIdx].id);
                            appearanceCardRefs.current[prevIdx]?.focus();
                          }
                        }}
                      >
                        <span
                          className="beread-appearance-preview"
                          aria-hidden="true"
                        >
                          {opt.id === 'system' ? (
                            <>
                              {renderAppearanceMiniWindow('light')}
                              {renderAppearanceMiniWindow('dark')}
                              <span className="beread-appearance-split-seam" />
                            </>
                          ) : (
                            renderAppearanceMiniWindow(opt.id)
                          )}
                        </span>
                        <span className="beread-appearance-label">
                          {opt.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </SettingsSection>

              <SettingsSection title={t('页面与顶栏', 'Page & Top Bar')}>
                <SettingsRow
                  label={t('语言', 'Language')}
                  description={t(
                    '切换应用界面显示语言（跟随系统自动匹配中英文）',
                    'Choose the interface display language or follow your system preference'
                  )}
                >
                  <SettingsSegmentedSelect
                    options={LANGUAGE_OPTIONS}
                    value={locale}
                    ariaLabel={t('语言', 'Language')}
                    onChange={(next) => setLocale(next)}
                  />
                </SettingsRow>

                <SettingsRow
                  label={t('正文字号', 'Font Size')}
                  description={t(
                    '调整正文阅读与编辑字号（小 14px · 标准 15px · 舒适 16px · 大 17px）',
                    'Adjust body font size for reading and editing (Small 14px · Default 15px · Comfortable 16px · Large 17px)'
                  )}
                >
                  <SettingsSegmentedSelect
                    options={DOC_FONT_SIZE_OPTIONS}
                    value={docFontSize}
                    ariaLabel={t('正文字号', 'Font Size')}
                    onChange={handleDocFontSizeChange}
                  />
                </SettingsRow>

                <SettingsRow
                  label={t('页宽', 'Page Width')}
                  description={t(
                    '控制正文的最大宽度（标准 820px · 宽屏 1020px · 全宽 100%）',
                    'Control maximum reading column width (Standard 820px · Wide 1020px · Full 100%)'
                  )}
                >
                  <SettingsSegmentedSelect
                    options={PAGE_WIDTH_OPTIONS}
                    value={pageWidth}
                    ariaLabel={t('页宽', 'Page Width')}
                    onChange={(width) => useVaultStore.getState().setPageWidth(width)}
                  />
                </SettingsRow>

                <SettingsRow
                  label={t('窗口不透明度', 'Window Opacity')}
                  description={t(
                    '主窗口背景可调，侧栏保持相对稳定；0% 为透明磨砂，100% 为实色背景',
                    'Adjust main window background opacity while keeping sidebars steady; 0% is frosted glass, 100% is solid'
                  )}
                >
                  <PanelOpacityControl open={open} />
                </SettingsRow>

                <SettingsRow
                  label={t('顶栏自动隐藏', 'Auto-Hide Top Bar')}
                  description={t(
                    '向下滚动阅读时自动收起顶栏，上滚或光标移至顶部边缘时重新显示',
                    'Hide the top bar while scrolling down; scroll up or move the pointer to the top edge to reveal'
                  )}
                >
                  <SettingsToggle
                    checked={topBarAutoHide}
                    ariaLabel={t('顶栏自动隐藏', 'Auto-Hide Top Bar')}
                    onChange={(v) => useVaultStore.getState().setTopBarAutoHide(v)}
                  />
                </SettingsRow>
              </SettingsSection>
            </SettingsPanel>
          )}

          {activeTab === 'ai' && (
            <SettingsPanel title={t('AI 助手', 'AI Assistant')}>
              <SettingsSection title={t('默认后端', 'Default Backend')}>
                <SettingsRow
                  alignTop
                  label={
                    <span className="beread-vault-title-line">
                      <span>{t('默认助手', 'Default Assistant')}</span>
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
                              ? t('已就绪', 'Ready')
                              : selectedProviderOption.id === 'builtin' ||
                                  (selectedProviderOption.id === 'custom_acp' &&
                                    !customAcpCommand.trim())
                                ? t('未配置', 'Not Configured')
                                : t('未检测到', 'Not Detected')}
                          </span>
                        </span>
                      )}
                    </span>
                  }
                  description={t(
                    '选择执行文档问答与编辑的内置或本地助手后端',
                    'Choose the Built-in Assistant or a local CLI agent for document Q&A and editing'
                  )}
                  extraInfo={
                    isRefreshingProviders && providers.length === 0 ? (
                      <div className="beread-settings-row-desc">
                        {t('正在检测本机可用助手…', 'Detecting available local assistants…')}
                      </div>
                    ) : providers.length > 0 && selectedProviderOption ? (
                      selectedProviderOption.available ? (
                        <div
                          className="beread-settings-row-desc"
                          title={selectedProviderOption.binaryPath}
                        >
                          {selectedProviderOption.binaryPath ? (
                            <>
                              {t('路径：', 'Path: ')}
                              <span>{selectedProviderOption.binaryPath}</span>
                              {selectedProviderOption.version
                                ? ` · ${selectedProviderOption.version}`
                                : ''}
                            </>
                          ) : selectedProviderOption.id === 'builtin' &&
                            aiProvidersConfig?.builtin ? (
                            t('当前提供方：{detail}', 'Active provider: {detail}', {
                              detail: `${getBuiltinVendorMeta(aiProvidersConfig.builtin.vendor).label}${
                                aiProvidersConfig.builtin.defaultModel
                                  ? ` · ${aiProvidersConfig.builtin.defaultModel}`
                                  : ''
                              }`,
                            })
                          ) : (
                            t('已就绪，可用于当前工作区对话', 'Ready for chat in the current workspace')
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
                      ariaLabel={t('默认助手', 'Default Assistant')}
                      open={openAiMenu?.kind === 'provider'}
                      disabled={isAgentStreaming}
                      title={
                        isAgentStreaming
                          ? t(
                              'AI 正在回复，完成后可切换默认助手',
                              'AI is responding; switch Default Assistant after it finishes'
                            )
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
                      {isRefreshingProviders
                        ? t('检测中…', 'Detecting…')
                        : t('重新检测', 'Re-detect')}
                    </SettingsButton>
                  </div>
                </SettingsRow>

                {(activeProvider === 'builtin' ||
                  activeProvider === 'custom_acp') && (
                  <SettingsDisclosureTray
                    title={t('服务与密钥配置', 'Provider & Credentials')}
                    subtitle={aiServiceTraySubtitle}
                    summary={aiServiceTraySummary}
                    summaryTone={aiServiceTrayTone}
                    expanded={isAiServiceConfigExpanded}
                    onToggle={() =>
                      setAiServiceExpandState({
                        provider: activeProvider,
                        expanded: !isAiServiceConfigExpanded,
                      })
                    }
                  >
                {activeProvider === 'builtin' && (
                  <div
                    className="beread-s3-flat-block beread-ai-config-block"
                    aria-label={t(
                      '内置助手模型服务配置',
                      'Built-in Assistant model provider configuration'
                    )}
                  >
                    <div className="beread-ai-vendor-group">
                      <span className="beread-s3-field-label">
                        {t('服务提供方', 'Model Provider')}
                      </span>
                      <div
                        className="beread-s3-preset-pills"
                        role="radiogroup"
                        aria-label={t('服务提供方', 'Model Provider')}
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
                                <span>
                                  {t(
                                    '正在等待浏览器完成授权…',
                                    'Waiting for authorization in browser…'
                                  )}
                                </span>
                              </span>
                              <div className="beread-ai-oauth-actions">
                                <SettingsButton
                                  onClick={() => {
                                    void handleCancelOpenRouterPkceLogin();
                                  }}
                                >
                                  {t('取消', 'Cancel')}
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
                                    ? t(
                                        '已通过 OpenRouter 授权 · {key}',
                                        'Authorized with OpenRouter · {key}',
                                        {
                                          key: selectedBuiltinVendorStatus.maskedApiKey,
                                        }
                                      )
                                    : t(
                                        '已通过 OpenRouter 授权',
                                        'Authorized with OpenRouter'
                                      )}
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
                                  {isTestingBuiltin
                                    ? t('测试中…', 'Testing…')
                                    : t('测试连接', 'Test Connection')}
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
                                  {t('重新授权', 'Re-authorize')}
                                </SettingsButton>
                                <SettingsButton
                                  dangerHover
                                  disabled={
                                    isSavingBuiltin ||
                                    isTestingBuiltin ||
                                    isAgentStreaming
                                  }
                                  onClick={() => {
                                    void handleDisconnectOpenRouter();
                                  }}
                                >
                                  {t('断开', 'Disconnect')}
                                </SettingsButton>
                              </div>
                            </>
                          ) : (
                            <>
                              <div className="beread-s3-smart-bar-info">
                                <div className="beread-s3-smart-bar-title">
                                  {t('OpenRouter 一键授权', 'OpenRouter One-Click Sign-In')}
                                </div>
                                <div className="beread-s3-smart-bar-desc">
                                  {t(
                                    '在浏览器中登录 OpenRouter 即可自动获取安全密钥，无需手动复制',
                                    'Sign in to OpenRouter in your browser to issue a scoped key automatically without manual copying'
                                  )}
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
                                  {t('通过 OpenRouter 一键登录', 'Sign In with OpenRouter')}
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
                          <span>{t('手动填写 API Key', 'Enter API Key Manually')}</span>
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
                              {t('服务地址', 'Server URL')}
                            </label>
                            <input
                              id="beread-builtin-base-url"
                              type="text"
                              className="beread-s3-input is-mono"
                              value={builtinBaseUrl}
                              placeholder="http://127.0.0.1:11434/v1"
                              autoComplete="off"
                              spellCheck={false}
                              disabled={isBuiltinFormBusy}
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
                              {t('默认模型（可选）', 'Default Model (Optional)')}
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
                              disabled={isBuiltinFormBusy}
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
                            {isSavingBuiltin
                              ? t('保存中…', 'Saving…')
                              : t('保存', 'Save')}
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
                            {isTestingBuiltin
                              ? t('连接检测中…', 'Testing…')
                              : t('测试连接并刷新模型', 'Test Connection & Refresh Models')}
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
                                  {t('撤销清空', 'Undo Clear')}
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
                                  {t('清空密钥', 'Clear Key')}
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
                                    ? t(
                                        '已保存：{key}（留空保持不变）',
                                        'Saved: {key} (leave blank to keep)',
                                        { key: selectedBuiltinVendorStatus.maskedApiKey }
                                      )
                                    : t(
                                        '已保存 API Key（留空保持不变）',
                                        'API Key saved (leave blank to keep)'
                                      )
                                  : activeBuiltinVendorMeta.apiKeyPlaceholder ||
                                    t('请输入 API Key', 'Enter API Key')
                              }
                              autoComplete="off"
                              spellCheck={false}
                              disabled={isBuiltinFormBusy}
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
                              {showBuiltinApiKey
                                ? t('隐藏', 'Hide')
                                : t('显示', 'Show')}
                            </button>
                          </div>
                          {builtinClearApiKey && (
                            <div className="beread-s3-field-hint is-warn">
                              {t(
                                '点击「保存」后将清除已保存的 API Key',
                                'Click "Save" to clear the saved API Key'
                              )}
                            </div>
                          )}
                        </div>

                        {builtinVendor === 'custom_openai' ? (
                          <div className="beread-s3-field">
                            <label
                              htmlFor="beread-builtin-base-url"
                              className="beread-s3-field-label"
                            >
                              {t('接口地址', 'Base URL')}
                            </label>
                            <input
                              id="beread-builtin-base-url"
                              type="text"
                              className="beread-s3-input is-mono"
                              value={builtinBaseUrl}
                              placeholder="https://api.example.com/v1"
                              autoComplete="off"
                              spellCheck={false}
                              disabled={isBuiltinFormBusy}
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
                              <span>{t('接口地址', 'Base URL')}</span>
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
                                  {t('接口地址', 'Base URL')}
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
                                  disabled={isBuiltinFormBusy}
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
                            {t('默认模型（可选）', 'Default Model (Optional)')}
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
                            disabled={isBuiltinFormBusy}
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
                            {isTestingBuiltin
                              ? t('测试中…', 'Testing…')
                              : t('测试连接', 'Test Connection')}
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
                            {isSavingBuiltin
                              ? t('保存中…', 'Saving…')
                              : t('保存', 'Save')}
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
                    aria-label={t(
                      '自定义 ACP 助手配置',
                      'Custom ACP Assistant configuration'
                    )}
                  >
                    <div className="beread-s3-form-grid">
                      <div className="beread-s3-field-row-2col">
                        <div className="beread-s3-field">
                          <label
                            htmlFor="beread-custom-acp-cmd"
                            className="beread-s3-field-label"
                          >
                            {t('可执行文件 / 命令', 'Executable / Command')}
                          </label>
                          <input
                            id="beread-custom-acp-cmd"
                            type="text"
                            className="beread-s3-input is-mono"
                            value={customAcpCommand}
                            placeholder={t(
                              '如 goose 或 /opt/homebrew/bin/kiro-cli',
                              'e.g. goose or /opt/homebrew/bin/kiro-cli'
                            )}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={isSavingCustomAcp || isAgentStreaming}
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
                            {t('启动参数', 'Arguments')}
                          </label>
                          <input
                            id="beread-custom-acp-args"
                            type="text"
                            className="beread-s3-input is-mono"
                            value={customAcpArgs}
                            placeholder={t(
                              '空格分隔，如 acp 或 --acp --stdio',
                              'Space-separated, e.g. acp or --acp --stdio'
                            )}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={isSavingCustomAcp || isAgentStreaming}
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
                          {t('显示名称（可选）', 'Display Name (Optional)')}
                        </label>
                        <input
                          id="beread-custom-acp-label"
                          type="text"
                          className="beread-s3-input"
                          value={customAcpDisplayLabel}
                          placeholder={t(
                            '留空默认显示“自定义 ACP 助手”',
                            'Defaults to "Custom ACP Assistant" if left blank'
                          )}
                          autoComplete="off"
                          disabled={isSavingCustomAcp || isAgentStreaming}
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
                          {isSavingCustomAcp
                            ? t('保存并检测中…', 'Saving & Detecting…')
                            : t('保存并检测', 'Save & Detect')}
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
                  </SettingsDisclosureTray>
                )}

                <SettingsRow
                  label={t('访问权限', 'Access Scope')}
                  description={
                    activeProvider === 'builtin'
                      ? t(
                          '内置微内核助手仅读写当前库文档，不执行本地终端命令',
                          'Built-in Assistant only reads and edits documents in the current Vault without executing terminal commands'
                        )
                      : t(
                          '控制 AI 助手是否可访问当前库以外的外部目录及执行本地命令',
                          'Control whether the AI Assistant can access folders outside the current Vault and execute local commands'
                        )
                  }
                >
                  <SettingsSelectButton
                    buttonRef={permissionBtnRef}
                    label={activePermissionLabel}
                    ariaLabel={t('访问权限', 'Access Scope')}
                    open={openAiMenu?.kind === 'permission'}
                    disabled={isAgentStreaming}
                    title={
                      isAgentStreaming
                        ? t(
                            'AI 正在回复，完成后可切换访问权限',
                            'AI is responding; switch Access Scope after it finishes'
                          )
                        : undefined
                    }
                    onClick={(e) => toggleAiMenu('permission', e)}
                  />
                </SettingsRow>
              </SettingsSection>

              <SettingsSection title={t('展示方式', 'Layout')}>
                <SettingsRow
                  label={t('默认展示位置', 'Default Layout')}
                  description={t(
                    '启动应用或恢复默认状态时 AI 助手的初始位置；当前会话中仍可在面板顶栏临时切换',
                    'Default placement of the AI Assistant on launch; you can still switch temporarily from the panel header during a session'
                  )}
                >
                  <SettingsSegmentedSelect
                    options={ASSISTANT_LAYOUT_OPTIONS}
                    value={defaultAssistantLayout ?? 'floating'}
                    ariaLabel={t('默认展示位置', 'Default Layout')}
                    onChange={(layout) =>
                      useAgentStore.getState().setDefaultAssistantLayout(layout)
                    }
                  />
                </SettingsRow>
              </SettingsSection>

              <SettingsSection title={t('对话与快照缓存', 'Chat & Snapshot Cache')}>
                <SettingsDisclosureTray
                  title={t('AI 对话与撤销快照', 'AI Conversations & Undo Snapshots')}
                  subtitle={t(
                    '保存在本地应用目录，不写入工作库',
                    'Stored in local app data directory, never written into your Vault'
                  )}
                  summary={aiCacheSummary}
                  expanded={aiCacheExpanded}
                  onToggle={() => setAiCacheExpanded((prev) => !prev)}
                >
                <SettingsStorageRow
                  alignTop
                  label={t('AI 对话历史', 'AI Chat History')}
                  stat={formatStorageStat(vaultPath, chatUsage, '会话文件')}
                  note={t(
                    '保存在本地应用目录，不写入 Vault；默认最多保留 50 个会话或 30 天记录',
                    'Stored locally outside your Vault; retains up to 50 conversations or 30 days by default'
                  )}
                >
                  <SettingsInlineConfirmAction
                    confirming={confirmClearChat}
                    busy={isClearingChat}
                    triggerLabel={t('清理对话历史', 'Clear Chat History')}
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
                        t('清理 AI 对话历史失败', 'Failed to clear AI chat history'),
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
                  label={t('AI 撤销快照', 'AI Undo Snapshots')}
                  stat={formatStorageStat(vaultPath, snapshotUsage, '文件')}
                  note={t(
                    '保存在本地应用目录，不写入 Vault；仅记录被修改文件的增量快照，自动按最近 20 轮、7 天或 100 MB 上限清理',
                    'Stored locally outside your Vault; records incremental snapshots of edited files only, capped at 20 turns, 7 days, or 100 MB'
                  )}
                >
                  <SettingsInlineConfirmAction
                    confirming={confirmClearSnapshots}
                    busy={isClearingSnapshots}
                    triggerLabel={t('清理快照', 'Clear Snapshots')}
                    triggerDisabled={
                      !hasClearableUsage(vaultPath, snapshotUsage) ||
                      isClearingSnapshots ||
                      isAgentStreaming
                    }
                    confirmDisabled={isClearingSnapshots || isAgentStreaming}
                    cancelDisabled={isClearingSnapshots}
                    title={
                      isAgentStreaming
                        ? t(
                            'AI 正在回复，完成后可清理撤销快照',
                            'AI is responding; clear undo snapshots after it finishes'
                          )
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
                        t('清理 AI 撤销快照失败', 'Failed to clear AI undo snapshots'),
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
                </SettingsDisclosureTray>
              </SettingsSection>
            </SettingsPanel>
          )}

          {activeTab === 'vault' && (
            <SettingsPanel title={t('Vault 管理', 'Vault')}>
              {!selectedVaultItem ? (
                <SettingsSection title={t('工作库', 'Vault')}>
                  <SettingsRow
                    label={t('尚未添加工作库', 'No Vault Added Yet')}
                    description={t(
                      '选择一个本地 Markdown 目录作为工作库',
                      'Choose a local Markdown folder to open as a Vault'
                    )}
                  >
                    <SettingsButton
                      variant="primary"
                      onClick={() => {
                        void handleAddVault();
                      }}
                    >
                      {t('添加 Vault…', 'Add Vault…')}
                    </SettingsButton>
                  </SettingsRow>
                </SettingsSection>
              ) : (
                <>
                  <SettingsSection title={t('工作库', 'Vault')}>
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
                              ? t('当前工作库', 'Current Vault')
                              : t('正在配置', 'Configuring')}
                          </span>
                          {!selectedVaultItem.exists && (
                            <span className="beread-vault-state-tag is-danger">
                              {t('目录不存在', 'Folder Missing')}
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
                            {t('切换至此库', 'Switch to Vault')}
                          </SettingsButton>
                        )}

                        <SettingsButton
                          aria-label={
                            selectedVaultItem.isPinned
                              ? t('取消固定 {name}', 'Unpin {name}', {
                                  name: selectedVaultItem.name,
                                })
                              : t('固定 {name}', 'Pin {name}', {
                                  name: selectedVaultItem.name,
                                })
                          }
                          aria-pressed={selectedVaultItem.isPinned}
                          title={
                            selectedVaultItem.isPinned
                              ? selectedVaultItem.pinShortcut
                                ? t(
                                    '已固定「{name}」（{shortcut} 快捷键直达）· 点击取消',
                                    'Pinned "{name}" ({shortcut} shortcut) · Click to unpin',
                                    {
                                      name: selectedVaultItem.name,
                                      shortcut: selectedVaultItem.pinShortcut,
                                    }
                                  )
                                : t(
                                    '已固定「{name}」· 点击取消',
                                    'Pinned "{name}" · Click to unpin',
                                    { name: selectedVaultItem.name }
                                  )
                              : pinnedVaultJumpDisplay
                                ? t(
                                    '固定「{name}」（分配 {shortcut} 快捷键）',
                                    'Pin "{name}" (assigns {shortcut} shortcut)',
                                    {
                                      name: selectedVaultItem.name,
                                      shortcut: pinnedVaultJumpDisplay,
                                    }
                                  )
                                : t('固定「{name}」', 'Pin "{name}"', {
                                    name: selectedVaultItem.name,
                                  })
                          }
                          onClick={() => togglePinVault(selectedVaultItem.path)}
                        >
                          {selectedVaultItem.isPinned
                            ? selectedVaultItem.pinShortcut
                              ? t(
                                  '已固定 · {shortcut}',
                                  'Pinned · {shortcut}',
                                  { shortcut: selectedVaultItem.pinShortcut }
                                )
                              : t('已固定', 'Pinned')
                            : t('固定', 'Pin')}
                        </SettingsButton>

                        <button
                          ref={vaultPopoverTriggerRef}
                          type="button"
                          className={`beread-provider-picker-btn beread-vault-picker-btn${vaultPopoverOpen ? ' is-open' : ''}`}
                          aria-haspopup="dialog"
                          aria-expanded={vaultPopoverOpen}
                          onClick={() => setVaultPopoverOpen((prev) => !prev)}
                        >
                          <span>
                            {t(
                              '切换工作库 ({count})',
                              'Switch Vault ({count})',
                              { count: knownVaultItems.length }
                            )}
                          </span>
                          <ChevronDownIcon size={12} />
                        </button>

                        <SettingsButton
                          aria-label={t('添加 Vault', 'Add Vault')}
                          title={t('添加 Vault…', 'Add Vault…')}
                          onClick={() => {
                            void handleAddVault();
                          }}
                        >
                          {t('添加…', 'Add…')}
                        </SettingsButton>

                        {vaultPopoverOpen && (
                          <div
                            className="beread-vault-popover"
                            role="dialog"
                            aria-label={t('全部工作库', 'All Vaults')}
                          >
                            <div className="beread-vault-popover-head">
                              <span>
                                {t(
                                  '全部工作库 · {count}',
                                  'All Vaults · {count}',
                                  { count: knownVaultItems.length }
                                )}
                              </span>
                              <span>
                                {pinnedVaultJumpDisplay
                                  ? t(
                                      '点击配置 · {shortcut} 快捷切换',
                                      'Click to configure · {shortcut} quick switch',
                                      { shortcut: pinnedVaultJumpDisplay }
                                    )
                                  : t('点击配置工作库', 'Click to configure Vault')}
                              </span>
                            </div>

                            <div
                              className="beread-vault-popover-list"
                              role="listbox"
                              aria-label={t('已添加的 Vault', 'Added Vaults')}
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
                                            {t('目录不存在', 'Folder Missing')}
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
                                          title={t('当前工作库', 'Current Vault')}
                                        >
                                          {t('当前', 'Current')}
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          className="beread-vault-popover-act"
                                          disabled={isSwitchingVault}
                                          title={t(
                                            '切换至此库：{name}',
                                            'Switch to Vault: {name}',
                                            { name: item.name }
                                          )}
                                          onClick={() => {
                                            setVaultPopoverOpen(false);
                                            void switchVault(item.path);
                                          }}
                                        >
                                          {t('使用', 'Use')}
                                        </button>
                                      )}

                                      <button
                                        type="button"
                                        className={`beread-vault-popover-act${item.isPinned ? ' is-active' : ''}`}
                                        title={
                                          item.isPinned
                                            ? item.pinShortcut
                                              ? t(
                                                  '已固定「{name}」（{shortcut}）· 点击取消',
                                                  'Pinned "{name}" ({shortcut}) · Click to unpin',
                                                  {
                                                    name: item.name,
                                                    shortcut: item.pinShortcut,
                                                  }
                                                )
                                              : t(
                                                  '已固定「{name}」· 点击取消',
                                                  'Pinned "{name}" · Click to unpin',
                                                  { name: item.name }
                                                )
                                            : pinnedVaultJumpDisplay
                                              ? t(
                                                  '固定「{name}」（分配 {shortcut}）',
                                                  'Pin "{name}" (assigns {shortcut})',
                                                  {
                                                    name: item.name,
                                                    shortcut: pinnedVaultJumpDisplay,
                                                  }
                                                )
                                              : t('固定「{name}」', 'Pin "{name}"', {
                                                  name: item.name,
                                                })
                                        }
                                        aria-label={
                                          item.isPinned
                                            ? t('取消固定 {name}', 'Unpin {name}', {
                                                name: item.name,
                                              })
                                            : t('固定 {name}', 'Pin {name}', {
                                                name: item.name,
                                              })
                                        }
                                        aria-pressed={item.isPinned}
                                        onClick={() =>
                                          togglePinVault(item.path)
                                        }
                                      >
                                        {item.isPinned
                                          ? (item.pinShortcut ?? t('已固定', 'Pinned'))
                                          : t('固定', 'Pin')}
                                      </button>

                                      {!item.isCurrent && (
                                        <button
                                          type="button"
                                          className="beread-vault-popover-remove"
                                          title={t(
                                            '从列表移除「{name}」（不删本地文件）',
                                            'Remove "{name}" from list (keeps local files)',
                                            { name: item.name }
                                          )}
                                          aria-label={t('移除 {name}', 'Remove {name}', {
                                            name: item.name,
                                          })}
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
                                {t('添加本地 Vault…', 'Add Local Vault…')}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </SettingsRow>
                  </SettingsSection>

                  <SettingsSection title={t('数据同步', 'Data Sync')}>
                    <SettingsDisclosureTray
                      title={syncTrayTitle}
                      subtitle={syncTraySubtitle}
                      summary={syncTraySummary}
                      summaryTone={syncTraySummaryTone}
                      expanded={syncSectionExpanded}
                      onToggle={() =>
                        setSyncExpandState({
                          path: effectiveSelectedVaultPath,
                          expanded: !syncSectionExpanded,
                        })
                      }
                    >
                    <SettingsRow
                      label={t('同步方式', 'Sync Method')}
                      description={syncModeRowDesc}
                    >
                      <SettingsSegmentedSelect
                        ariaLabel={t('同步引擎', 'Sync Engine')}
                        value={selectedSyncMode}
                        disabled={!effectiveSelectedVaultPath}
                        options={SYNC_MODE_OPTIONS}
                        onChange={(mode) => {
                          if (effectiveSelectedVaultPath) {
                            setSyncExpandState({
                              path: effectiveSelectedVaultPath,
                              expanded: true,
                            });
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
                            <span>{t('Git 状态', 'Git Status')}</span>
                            {selectedGitStatus?.isRepo ? (
                              <span className="beread-vault-inline-meta">
                                {selectedGitStatus.branch || 'HEAD'}
                              </span>
                            ) : !isLoadingSelectedGit ? (
                              <span className="beread-vault-state-tag is-preview">
                                {t('未初始化', 'Not Initialized')}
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
                          {isSyncing
                            ? t('同步中…', 'Syncing…')
                            : t('立即同步', 'Sync Now')}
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
                              aria-label={t('恢复密钥备份', 'Recovery Key Backup')}
                            >
                            <div className="beread-s3-recovery-head">
                              <div className="beread-s3-recovery-title-row">
                                <span className="beread-s3-recovery-title">
                                  {t(
                                    '请备份一次性恢复密钥',
                                    'Back Up Your One-Time Recovery Key'
                                  )}
                                </span>
                                <span className="beread-s3-enc-badge is-e2ee">
                                  {t('仅显示一次', 'Shown Once')}
                                </span>
                              </div>
                              <p className="beread-s3-recovery-note">
                                {t(
                                  '遗忘密码时可用恢复密钥重置；且本地文件夹中的 .md 原文始终以明文完整保留在您的设备上。',
                                  'Use this recovery key to reset a forgotten passphrase. Plain .md files in your local folder always remain intact on your device.'
                                )}
                              </p>
                            </div>

                            <div className="beread-s3-recovery-code-box">
                              <span className="beread-s3-recovery-code">
                                {activeRecoveryKey}
                              </span>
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
                                      ? t('已复制恢复密钥', 'Recovery Key Copied')
                                      : t('复制恢复密钥', 'Copy Recovery Key')}
                                  </span>
                                </SettingsButton>
                                <SettingsButton
                                  onClick={handleDownloadRecoveryKeyTxt}
                                >
                                  {t('下载恢复密钥 (.txt)', 'Download Recovery Key (.txt)')}
                                </SettingsButton>
                              </div>

                              <SettingsButton
                                variant="primary"
                                onClick={handleDismissRecoveryKey}
                              >
                                {t('我已妥善保存', 'I Have Saved It')}
                              </SettingsButton>
                            </div>
                          </div>
                        </div>
                        )}

                        {isLoadingS3Config ? (
                          <SettingsRow
                            label={t('连接状态', 'Connection Status')}
                            description={t(
                              '正在读取 S3 同步配置…',
                              'Reading S3 sync configuration…'
                            )}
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
                                        ? t('同步异常', 'Sync Error')
                                        : isSelectedS3Syncing
                                          ? t('同步中…', 'Syncing…')
                                          : isConnectedE2eeLocked
                                            ? t('待解锁', 'Locked')
                                            : t('已连接', 'Connected')}
                                    </span>
                                  </span>
                                  {connectedEncryptionMode === 'e2ee' && (
                                    <span className="beread-vault-inline-meta">
                                      {t('端到端加密', 'End-to-End Encrypted')}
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
                                      ? t(
                                          '请先在下方解锁端到端加密密钥',
                                          'Unlock the end-to-end encryption key below first'
                                        )
                                      : undefined
                                  }
                                  onClick={() => {
                                    void handleSyncS3Now();
                                  }}
                                >
                                  {isSelectedS3Syncing
                                    ? t('同步中…', 'Syncing…')
                                    : t('立即同步', 'Sync Now')}
                                </SettingsButton>

                                <SettingsButton onClick={handleEnterEditS3}>
                                  {t('编辑', 'Edit')}
                                </SettingsButton>

                                <SettingsInlineConfirmAction
                                  confirming={confirmDisconnectS3}
                                  busy={isDisconnectingS3}
                                  triggerLabel={t('断开', 'Disconnect')}
                                  confirmLabel={t('确认断开', 'Confirm Disconnect')}
                                  busyLabel={t('断开中…', 'Disconnecting…')}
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
                                    aria-label={t('解锁端到端加密', 'Unlock End-to-End Encryption')}
                                  >
                                    <div className="beread-s3-inline-head">
                                      <span className="beread-s3-inline-title">
                                        {t('端到端加密密钥待解锁', 'End-to-End Encryption Key Locked')}
                                      </span>
                                      <div
                                        className="beread-s3-mini-switch"
                                        role="radiogroup"
                                        aria-label={t('解锁凭据类型', 'Unlock Credential Type')}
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
                                          {t('加密密码', 'Passphrase')}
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
                                          {t('恢复密钥', 'Recovery Key')}
                                        </button>
                                      </div>
                                    </div>

                                    <div className="beread-s3-unlock-row">
                                      {unlockKind === 'recovery' ? (
                                        <input
                                          type="text"
                                          className="beread-s3-input is-mono"
                                          aria-label={t('恢复密钥', 'Recovery Key')}
                                          value={unlockRecoveryKey}
                                          placeholder={t(
                                            '输入恢复密钥（BRK2-...）',
                                            'Enter recovery key (BRK2-...)'
                                          )}
                                          autoComplete="off"
                                          spellCheck={false}
                                          onChange={(e) => {
                                            setUnlockRecoveryKey(
                                              e.target.value
                                            );
                                            setUnlockError(null);
                                          }}
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter' && !isComposingKeyboardEvent(e)) {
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
                                            aria-label={t('加密密码', 'Passphrase')}
                                            value={unlockPassphrase}
                                            placeholder={t(
                                              '输入同步加密密码',
                                              'Enter encryption passphrase'
                                            )}
                                            autoComplete="off"
                                            spellCheck={false}
                                            onChange={(e) => {
                                              setUnlockPassphrase(
                                                e.target.value
                                              );
                                              setUnlockError(null);
                                            }}
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter' && !isComposingKeyboardEvent(e)) {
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
                                                ? t('隐藏加密密码', 'Hide passphrase')
                                                : t('显示加密密码', 'Show passphrase')
                                            }
                                            onClick={() =>
                                              setShowUnlockSecret(
                                                (prev) => !prev
                                              )
                                            }
                                          >
                                            {showUnlockSecret
                                              ? t('隐藏', 'Hide')
                                              : t('显示', 'Show')}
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
                                          ? t('解锁中…', 'Unlocking…')
                                          : t('解锁并同步', 'Unlock & Sync')}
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
                                        {t(
                                          '在此设备记住解锁状态（重启后自动同步）',
                                          'Remember unlock state on this device (auto-sync after restart)'
                                        )}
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
                              label={t('自动同步', 'Auto-Sync')}
                              description={t(
                                '文档保存或外部变更后自动在后台同步',
                                'Automatically sync in the background after saving or external edits'
                              )}
                            >
                              <SettingsToggle
                                checked={Boolean(
                                  s3Config.autoSyncEnabled ?? true
                                )}
                                ariaLabel={t('自动同步', 'Auto-Sync')}
                                disabled={isUpdatingS3AutoSync}
                                onChange={() => {
                                  void handleToggleS3AutoSync();
                                }}
                              />
                            </SettingsRow>

                            <SettingsRow
                              label={t('跨端与安全', 'Devices & Security')}
                              description={
                                connectedEncryptionMode === 'e2ee'
                                  ? t(
                                      '生成配对码接入其他设备，或管理端到端加密密钥',
                                      'Generate a pairing code for other devices or manage end-to-end encryption keys'
                                    )
                                  : t(
                                      '生成配对码接入其他设备，或升级为端到端加密',
                                      'Generate a pairing code for other devices or upgrade to end-to-end encryption'
                                    )
                              }
                            >
                              <div className="beread-diag-row-actions">
                                <SettingsButton
                                  aria-expanded={showPairingPanel}
                                  onClick={() => {
                                    void handleTogglePairingPanel();
                                  }}
                                >
                                  {t('跨端配对', 'Pair Device')}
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
                                        {t('修改加密密码', 'Change Passphrase')}
                                      </SettingsButton>

                                      <SettingsButton
                                        disabled={isLockingE2ee}
                                        onClick={() => {
                                          void handleLockE2ee();
                                        }}
                                      >
                                        {isLockingE2ee
                                          ? t('锁定中…', 'Locking…')
                                          : t('锁定密钥', 'Lock Key')}
                                      </SettingsButton>
                                    </>
                                  )}

                                {connectedEncryptionMode === 'standard' && (
                                  <SettingsButton
                                    aria-expanded={showMigrateE2eePanel}
                                    onClick={handleToggleMigrateE2eePanel}
                                  >
                                    {t('升级为端到端加密', 'Upgrade to E2EE')}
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
                                    aria-label={t('修改加密密码', 'Change Passphrase')}
                                  >
                                    <div className="beread-s3-inline-head">
                                      <span className="beread-s3-inline-title">
                                        {t('修改同步加密密码', 'Change Encryption Passphrase')}
                                      </span>
                                      <div
                                        className="beread-s3-mini-switch"
                                        role="radiogroup"
                                        aria-label={t('身份验证方式', 'Verification Method')}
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
                                          {t('当前密码', 'Current Passphrase')}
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
                                          {t('恢复密钥', 'Recovery Key')}
                                        </button>
                                      </div>
                                    </div>

                                    <p className="beread-s3-inline-desc">
                                      {t(
                                        '仅重新封装主密钥信封，无需重新上传文件，且原恢复密钥继续有效。',
                                        'Re-wraps the master key envelope without re-uploading files; your existing recovery key remains valid.'
                                      )}
                                    </p>

                                    <div className="beread-s3-field">
                                      <label
                                        className="beread-s3-field-label"
                                        htmlFor="beread-s3-change-verify"
                                      >
                                        {changeVerifyKind === 'recovery'
                                          ? t('恢复密钥', 'Recovery Key')
                                          : t('当前加密密码', 'Current Passphrase')}
                                      </label>
                                      {changeVerifyKind === 'recovery' ? (
                                        <input
                                          id="beread-s3-change-verify"
                                          type="text"
                                          className="beread-s3-input is-mono"
                                          value={changeRecoveryKey}
                                          placeholder={t(
                                            '输入恢复密钥（BRK2-...）',
                                            'Enter recovery key (BRK2-...)'
                                          )}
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
                                            placeholder={t(
                                              '输入当前同步加密密码',
                                              'Enter current encryption passphrase'
                                            )}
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
                                            {showChangeSecret
                                              ? t('隐藏', 'Hide')
                                              : t('显示', 'Show')}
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
                                          {t('新加密密码', 'New Passphrase')}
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
                                          placeholder={t('至少 8 位字符', 'At least 8 characters')}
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
                                          {t('确认新密码', 'Confirm New Passphrase')}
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
                                          placeholder={t(
                                            '再次输入新加密密码',
                                            'Re-enter new passphrase'
                                          )}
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
                                        {t('取消', 'Cancel')}
                                      </SettingsButton>
                                      <SettingsButton
                                        variant="primary"
                                        disabled={isChangingPassphrase}
                                        onClick={() => {
                                          void handleChangeE2eePassphrase();
                                        }}
                                      >
                                        {isChangingPassphrase
                                          ? t('更新中…', 'Updating…')
                                          : t('保存新密码', 'Save New Passphrase')}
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
                                    aria-label={t('升级为端到端加密', 'Upgrade to End-to-End Encryption')}
                                  >
                                    <div className="beread-s3-inline-head">
                                      <span className="beread-s3-inline-title">
                                        {t('升级为端到端加密', 'Upgrade to End-to-End Encryption')}
                                      </span>
                                    </div>

                                    <p className="beread-s3-inline-desc">
                                      {t(
                                        '自动将知识库加密迁移至全新 -e2ee/ 远端前缀；旧明文前缀原样保留以便安全回退，本地 .md 原文不受影响。',
                                        'Encrypts and migrates your Vault to a new -e2ee/ remote prefix; keeps the previous plaintext prefix intact for safe rollback without touching local .md files.'
                                      )}
                                    </p>

                                    <div className="beread-s3-field-row-2col">
                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-migrate-pass"
                                        >
                                          {t('新加密密码', 'New Passphrase')}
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
                                            placeholder={t('至少 8 位字符', 'At least 8 characters')}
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
                                              ? t('隐藏', 'Hide')
                                              : t('显示', 'Show')}
                                          </button>
                                        </div>
                                      </div>

                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-migrate-confirm"
                                        >
                                          {t('确认加密密码', 'Confirm Passphrase')}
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
                                          placeholder={t('再次输入加密密码', 'Re-enter passphrase')}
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
                                        {t(
                                          '在此设备记住解锁状态（重启后自动同步）',
                                          'Remember unlock state on this device (auto-sync after restart)'
                                        )}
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
                                        {t('取消', 'Cancel')}
                                      </SettingsButton>
                                      <SettingsButton
                                        variant="primary"
                                        disabled={isMigratingE2ee}
                                        onClick={() => {
                                          void handleMigrateToE2ee();
                                        }}
                                      >
                                        {isMigratingE2ee
                                          ? t('迁移加密中…', 'Migrating…')
                                          : t('确认升级并迁移', 'Upgrade & Migrate')}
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
                                  aria-label={t('跨端配对', 'Pair Device')}
                                >
                                  {isLoadingPairingKey ? (
                                    <div className="beread-s3-pairing-loading">
                                      {t('正在生成跨端配对码…', 'Generating pairing code…')}
                                    </div>
                                  ) : pairingError ? (
                                    <div className="beread-s3-pairing-error">
                                      <span>{pairingError}</span>
                                      <SettingsButton
                                        onClick={() => {
                                          void fetchPairingKey();
                                        }}
                                      >
                                        {t('重试', 'Retry')}
                                      </SettingsButton>
                                    </div>
                                  ) : pairingPayload ? (
                                    <div className="beread-s3-pairing-body">
                                      <div className="beread-s3-pairing-info">
                                        <div className="beread-s3-pairing-title">
                                          {t(
                                            '在其他设备粘贴配对码',
                                            'Paste Pairing Code on Another Device'
                                          )}
                                        </div>
                                        <div className="beread-s3-pairing-desc">
                                          {t(
                                            '在新设备的「S3 存储」设置中点击「智能粘贴配置或配对码」一键导入。',
                                            'Open S3 Storage settings on your other device and click "Smart Paste Config or Pairing Code" to import.'
                                          )}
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
                                                ? t('已复制配对码', 'Pairing Code Copied')
                                                : t('复制配对码', 'Copy Pairing Code')}
                                            </span>
                                          </SettingsButton>
                                        </div>
                                        <div className="beread-s3-pairing-security">
                                          {connectedEncryptionMode === 'e2ee'
                                            ? t(
                                                '安全提示：配对码包含此 S3 存储桶的连接凭证（Access Key / Secret Key），不含端到端加密密码；请仅在本人设备间粘贴使用，新设备导入后输入一次加密密码即可解锁。',
                                                'Security notice: This pairing code includes your S3 bucket credentials (Access Key / Secret Key) without your encryption passphrase. Use it only between your own devices and enter your passphrase once on the new device to unlock.'
                                              )
                                            : t(
                                                '安全提示：配对码包含此 S3 存储桶的连接凭证与访问密钥（Access Key / Secret Key），请勿分享给他人，仅在本人设备间粘贴使用。',
                                                'Security notice: This pairing code includes your S3 bucket credentials (Access Key / Secret Key). Never share it with others; use it only between your own devices.'
                                              )}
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
                                  label={t('旧明文云端副本', 'Legacy Cloud Plaintext Backup')}
                                  description={t(
                                    '旧路径 {prefix} 下仍保留迁移前的明文备份',
                                    'Pre-migration plaintext backup is still retained under {prefix}',
                                    { prefix: s3Config.legacyPlaintextPrefix ?? '' }
                                  )}
                                >
                                  <SettingsInlineConfirmAction
                                    confirming={confirmCleanupLegacyPlaintext}
                                    busy={isCleaningLegacyPlaintext}
                                    triggerLabel={t('清理旧明文', 'Clean Legacy Plaintext')}
                                    confirmLabel={t('确认清理', 'Confirm Clean')}
                                    busyLabel={t('清理中…', 'Cleaning…')}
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
                                    {t(
                                      '一键识别已有配置或跨端配对码',
                                      'Autofill from Existing Config or Pairing Code'
                                    )}
                                  </div>
                                  <div className="beread-s3-smart-bar-desc">
                                    {t(
                                      '支持配对码、R2 / OSS / COS 控制台片段、环境变量或 JSON',
                                      'Supports pairing codes, R2 / OSS / COS console snippets, env vars, or JSON'
                                    )}
                                  </div>
                                </div>
                                <div className="beread-s3-smart-bar-actions">
                                  <SettingsButton
                                    variant="primary"
                                    disabled={isSavingS3}
                                    onClick={() => {
                                      void handleSmartPasteClick();
                                    }}
                                  >
                                    {t(
                                      '智能粘贴配置或配对码',
                                      'Smart Paste Config or Pairing Code'
                                    )}
                                  </SettingsButton>
                                  <SettingsButton
                                    aria-expanded={showQuickPasteBox}
                                    disabled={isSavingS3}
                                    onClick={() =>
                                      setShowQuickPasteBox((prev) => !prev)
                                    }
                                  >
                                    {showQuickPasteBox
                                      ? t('收起输入框', 'Hide Input')
                                      : t('手动粘贴', 'Paste Manually')}
                                  </SettingsButton>
                                </div>
                              </div>

                              {showQuickPasteBox && (
                                <div className="beread-s3-quick-paste-box">
                                  <textarea
                                    className="beread-s3-textarea"
                                    rows={3}
                                    value={quickPasteDraft}
                                    disabled={isSavingS3}
                                    aria-label={t('粘贴配置或配对码', 'Paste configuration or pairing code')}
                                    placeholder={t(
                                      '在此按 ⌘V 粘贴配对码（bereadsync2:...）、Endpoint、Access Key 等文本…',
                                      'Press ⌘V here to paste a pairing code (bereadsync2:...), Endpoint, Access Key, etc.…'
                                    )}
                                    onChange={(e) =>
                                      setQuickPasteDraft(e.target.value)
                                    }
                                    onPaste={(e) => {
                                      if (isSavingS3) return;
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
                                      disabled={
                                        isSavingS3 || !quickPasteDraft.trim()
                                      }
                                      onClick={() => {
                                        void applySmartPasteText(
                                          quickPasteDraft
                                        );
                                      }}
                                    >
                                      {t('识别并填充', 'Parse & Autofill')}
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
                                    {t('同步加密模式', 'Encryption Mode')}
                                  </span>
                                  <SettingsSegmentedSelect
                                    compact
                                    options={S3_ENCRYPTION_MODE_OPTIONS}
                                    value={s3Form.encryptionMode}
                                    ariaLabel={t('同步加密模式', 'Encryption Mode')}
                                    disabled={isSavingS3}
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
                                        aria-label={t('加密库连接方式', 'Encrypted Vault Setup Mode')}
                                      >
                                        <button
                                          type="button"
                                          role="radio"
                                          disabled={isSavingS3}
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
                                          {t('新建加密库', 'Create Encrypted Vault')}
                                        </button>
                                        <button
                                          type="button"
                                          role="radio"
                                          disabled={isSavingS3}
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
                                          {t('连接已有加密库', 'Connect Existing Encrypted Vault')}
                                        </button>
                                      </div>

                                      {s3Form.e2eeSetupIntent ===
                                        'existing' && (
                                        <div
                                          className="beread-s3-mini-switch"
                                          role="radiogroup"
                                          aria-label={t('已有加密库解锁凭据', 'Existing Encrypted Vault Credential')}
                                        >
                                          <button
                                            type="button"
                                            role="radio"
                                            disabled={isSavingS3}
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
                                            {t('加密密码', 'Passphrase')}
                                          </button>
                                          <button
                                            type="button"
                                            role="radio"
                                            disabled={isSavingS3}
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
                                            {t('恢复密钥 BRK2-...', 'Recovery Key BRK2-...')}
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
                                              {t('同步加密密码', 'Encryption Passphrase')}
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
                                                placeholder={t('至少 8 位字符', 'At least 8 characters')}
                                                autoComplete="off"
                                                spellCheck={false}
                                                disabled={isSavingS3}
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
                                                disabled={isSavingS3}
                                                aria-label={
                                                  showE2eeSecret
                                                    ? t('隐藏同步加密密码', 'Hide encryption passphrase')
                                                    : t('显示同步加密密码', 'Show encryption passphrase')
                                                }
                                                onClick={() =>
                                                  setShowE2eeSecret(
                                                    (prev) => !prev
                                                  )
                                                }
                                              >
                                                {showE2eeSecret
                                                  ? t('隐藏', 'Hide')
                                                  : t('显示', 'Show')}
                                              </button>
                                            </div>
                                          </div>

                                          <div className="beread-s3-field">
                                            <label
                                              className="beread-s3-field-label"
                                              htmlFor="beread-s3-e2ee-pass-confirm"
                                            >
                                              {t('确认加密密码', 'Confirm Passphrase')}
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
                                              placeholder={t('再次输入加密密码', 'Re-enter passphrase')}
                                              autoComplete="off"
                                              spellCheck={false}
                                              disabled={isSavingS3}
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
                                          {t(
                                            '主密钥经 Argon2id 派生，文档与附件分块使用 ChaCha20-Poly1305 加密，路径清单与密钥信封使用 XChaCha20-Poly1305 加密后上传；首次创建将生成一次性恢复密钥。',
                                            'Master key derived via Argon2id; document and asset chunks encrypted with ChaCha20-Poly1305, path manifests and key envelopes encrypted with XChaCha20-Poly1305 before upload. A one-time recovery key is generated on creation.'
                                          )}
                                        </div>
                                      </>
                                    ) : (
                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-e2ee-existing-input"
                                        >
                                          {s3Form.e2eeUnlockKind === 'recovery'
                                            ? t('恢复密钥 BRK2-...', 'Recovery Key BRK2-...')
                                            : t('加密密码', 'Passphrase')}
                                        </label>
                                        {s3Form.e2eeUnlockKind ===
                                        'recovery' ? (
                                          <input
                                            id="beread-s3-e2ee-existing-input"
                                            type="text"
                                            className="beread-s3-input is-mono"
                                            value={s3Form.e2eeRecoveryKey}
                                            placeholder={t(
                                              '输入恢复密钥（如 BRK2-XXXX-...）',
                                              'Enter recovery key (e.g. BRK2-XXXX-...)'
                                            )}
                                            autoComplete="off"
                                            spellCheck={false}
                                            disabled={isSavingS3}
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
                                                  ? t(
                                                      '当前已解锁（留空保持不变）',
                                                      'Currently unlocked (leave blank to keep)'
                                                    )
                                                  : t(
                                                      '输入已有加密库的同步加密密码',
                                                      'Enter passphrase for the existing encrypted Vault'
                                                    )
                                              }
                                              autoComplete="off"
                                              spellCheck={false}
                                              disabled={isSavingS3}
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
                                              disabled={isSavingS3}
                                              aria-label={
                                                showE2eeSecret
                                                  ? t('隐藏加密密码', 'Hide passphrase')
                                                  : t('显示加密密码', 'Show passphrase')
                                              }
                                              onClick={() =>
                                                setShowE2eeSecret(
                                                  (prev) => !prev
                                                )
                                              }
                                            >
                                              {showE2eeSecret
                                                ? t('隐藏', 'Hide')
                                                : t('显示', 'Show')}
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    <label className="beread-s3-checkbox-row is-compact">
                                      <input
                                        type="checkbox"
                                        checked={s3Form.rememberDeviceKey}
                                        disabled={isSavingS3}
                                        onChange={(e) =>
                                          setS3Form((prev) => ({
                                            ...prev,
                                            rememberDeviceKey: e.target.checked,
                                          }))
                                        }
                                      />
                                      <span>
                                        {t(
                                          '在此设备记住解锁状态（重启后自动同步）',
                                          'Remember unlock state on this device (auto-sync after restart)'
                                        )}
                                      </span>
                                    </label>
                                  </div>
                                )}
                              </div>

                              <div className="beread-s3-presets-section">
                                <div className="beread-s3-field-label">
                                  {t('服务商预设', 'Provider Preset')}
                                </div>
                                <div
                                  className="beread-s3-preset-pills"
                                  role="radiogroup"
                                  aria-label={t('S3 服务商预设', 'S3 Provider Preset')}
                                >
                                  {S3_PROVIDER_PRESETS.map((preset) => {
                                    const active =
                                      s3Form.provider === preset.id;
                                    return (
                                      <button
                                        key={preset.id}
                                        type="button"
                                        role="radio"
                                        disabled={isSavingS3}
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
                                    disabled={isSavingS3}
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
                                      placeholder={t('输入 Access Key ID', 'Enter Access Key ID')}
                                      autoComplete="off"
                                      spellCheck={false}
                                      disabled={isSavingS3}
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
                                            ? t(
                                                '已保存密钥（留空保持不变）',
                                                'Secret saved (leave blank to keep)'
                                              )
                                            : isEditingS3 && s3Config
                                              ? t(
                                                  '请输入新的 Secret Access Key',
                                                  'Enter a new Secret Access Key'
                                                )
                                              : t(
                                                  '输入 Secret Access Key',
                                                  'Enter Secret Access Key'
                                                )
                                        }
                                        autoComplete="off"
                                        spellCheck={false}
                                        disabled={isSavingS3}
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
                                        disabled={isSavingS3}
                                        aria-label={
                                          showS3Secret
                                            ? t('隐藏 Secret Access Key', 'Hide Secret Access Key')
                                            : t('显示 Secret Access Key', 'Show Secret Access Key')
                                        }
                                        onClick={() =>
                                          setShowS3Secret((prev) => !prev)
                                        }
                                      >
                                        {showS3Secret
                                          ? t('隐藏', 'Hide')
                                          : t('显示', 'Show')}
                                      </button>
                                    </div>
                                    {isEditingS3 &&
                                      s3Config &&
                                      !canUseExistingS3Secret && (
                                        <div className="beread-s3-field-hint is-warn">
                                          {t(
                                            '已更改 Endpoint 或 Access Key ID，请重新输入 Secret Access Key',
                                            'Endpoint or Access Key ID changed; please re-enter your Secret Access Key'
                                          )}
                                        </div>
                                      )}
                                  </div>
                                </div>

                                <div className="beread-s3-field">
                                  <label
                                    className="beread-s3-field-label"
                                    htmlFor="beread-s3-bucket"
                                  >
                                    {t('存储桶（Bucket）', 'Bucket')}
                                  </label>
                                  <div className="beread-s3-bucket-row">
                                    <input
                                      id="beread-s3-bucket"
                                      type="text"
                                      className="beread-s3-input is-mono"
                                      value={s3Form.bucket}
                                      placeholder={t('例如：my-beread-notes', 'e.g. my-beread-notes')}
                                      autoComplete="off"
                                      spellCheck={false}
                                      disabled={isSavingS3}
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
                                      disabled={isListingBuckets || isSavingS3}
                                      onClick={() => {
                                        void handleDiscoverBuckets();
                                      }}
                                    >
                                      {isListingBuckets
                                        ? t('获取中…', 'Listing…')
                                        : t('获取列表', 'List Buckets')}
                                    </SettingsButton>
                                  </div>

                                  {discoveredBuckets.length > 0 && (
                                    <div
                                      className="beread-s3-bucket-chips"
                                      role="listbox"
                                      aria-label={t('已发现的存储桶', 'Discovered Buckets')}
                                    >
                                      {discoveredBuckets.map((bucketName) => {
                                        const selected =
                                          s3Form.bucket.trim() === bucketName;
                                        return (
                                          <button
                                            key={bucketName}
                                            type="button"
                                            role="option"
                                            disabled={isSavingS3}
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
                                    <span>{t('高级选项', 'Advanced Options')}</span>
                                  </button>

                                  {showS3Advanced && (
                                    <div className="beread-s3-advanced-body">
                                      <div className="beread-s3-field">
                                        <label
                                          className="beread-s3-field-label"
                                          htmlFor="beread-s3-prefix"
                                        >
                                          {t('路径前缀（Prefix）', 'Path Prefix')}
                                        </label>
                                        <input
                                          id="beread-s3-prefix"
                                          type="text"
                                          className="beread-s3-input is-mono"
                                          value={s3Form.prefix}
                                          placeholder={t(
                                            '自动按知识库生成唯一前缀：beread/<slug>-<id>/',
                                            'Auto-generated per Vault: beread/<slug>-<id>/'
                                          )}
                                          autoComplete="off"
                                          spellCheck={false}
                                          disabled={isSavingS3}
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
                                            disabled={isSavingS3}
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
                                            {t('寻址风格（Addressing Style）', 'Addressing Style')}
                                          </span>
                                          <SettingsSegmentedSelect
                                            compact
                                            options={S3_ADDRESSING_OPTIONS}
                                            value={s3Form.addressingStyle}
                                            ariaLabel={t('寻址风格', 'Addressing Style')}
                                            disabled={isSavingS3}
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
                                          disabled={isSavingS3}
                                          onChange={(e) =>
                                            setS3Form((prev) => ({
                                              ...prev,
                                              autoSyncEnabled: e.target.checked,
                                            }))
                                          }
                                        />
                                        <span>
                                          {t(
                                            '开启后台自动同步（窗口聚焦与定时增量同步）',
                                            'Enable background Auto-Sync (on window focus and periodic incremental sync)'
                                          )}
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
                                        ? t('连接中…', 'Connecting…')
                                        : t('确认连接已有远端库', 'Confirm & Connect Existing Remote Vault')}
                                    </SettingsButton>
                                    <SettingsButton
                                      disabled={isSavingS3}
                                      onClick={() =>
                                        setConfirmExistingRemoteMsg(null)
                                      }
                                    >
                                      {t('取消', 'Cancel')}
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
                                    ? t(
                                        '零知识端到端加密：文档与路径在本机加密后上传，存储桶内仅保存密文，本地 .md 原文始终保留',
                                        'Zero-knowledge end-to-end encryption: documents and paths are encrypted locally before upload; bucket stores ciphertext only while local .md files remain plain text'
                                      )
                                    : t(
                                        '密钥仅保存在本机私有文件中；传输经 HTTPS 保护，存储桶内按明文存放',
                                        'Credentials are stored only in a private local file; transport is protected by HTTPS while files are stored as plaintext in the bucket'
                                      )}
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
                                      {t('取消编辑', 'Cancel Edit')}
                                    </SettingsButton>
                                  )}
                                  <SettingsButton
                                    disabled={isTestingS3 || isSavingS3}
                                    onClick={() => {
                                      void handleTestS3Connection();
                                    }}
                                  >
                                    {isTestingS3
                                      ? t('测试中…', 'Testing…')
                                      : t('测试连接', 'Test Connection')}
                                  </SettingsButton>
                                  <SettingsButton
                                    variant="primary"
                                    disabled={isSavingS3 || isTestingS3}
                                    onClick={() => {
                                      void handleSaveAndEnableS3();
                                    }}
                                  >
                                    {isSavingS3
                                      ? t('验证中…', 'Verifying…')
                                      : t('验证并开启同步', 'Verify & Enable Sync')}
                                  </SettingsButton>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                    </SettingsDisclosureTray>
                  </SettingsSection>

                  <SettingsSection title={t('附件管理', 'Attachments')}>
                    <SettingsRow
                      label={t('附件归档', 'Asset Consolidation')}
                      description={t(
                        '粘贴或插入的图片、视频与 PDF 统一归集至根目录 assets/',
                        'Consolidate pasted or embedded images, videos, and PDFs into root assets/'
                      )}
                    >
                      <SettingsButton
                        disabled={!selectedVaultItem.isCurrent}
                        title={
                          !selectedVaultItem.isCurrent
                            ? t(
                                '请先切换至此工作库后再管理附件',
                                'Switch to this Vault before managing its assets'
                              )
                            : undefined
                        }
                        onClick={() => {
                          if (selectedVaultItem.isCurrent) {
                            setAssetManagerOpen(true);
                          }
                        }}
                      >
                        {t('管理附件…', 'Manage Assets…')}
                      </SettingsButton>
                    </SettingsRow>
                  </SettingsSection>
                </>
              )}
            </SettingsPanel>
          )}

          {activeTab === 'shortcuts' && (
            <SettingsPanel
              title={t('快捷键', 'Shortcuts')}
              customHeader={
                <div className="beread-shortcuts-header">
                  <div className="beread-shortcuts-header-main">
                    <p className="beread-shortcuts-subtitle">
                      {t(
                        '点击任意快捷键即可重新录制，按 Delete / Backspace 留空，Esc 取消',
                        'Click any shortcut to record a new keybinding; press Delete / Backspace to clear, or Esc to cancel'
                      )}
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
                    {t('恢复全部默认', 'Reset All to Default')}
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
                    aria-label={t('关闭提示', 'Dismiss notice')}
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
                const unsetLabel = t('未设置', 'Not Set');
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
                            ? unsetLabel
                            : formatShortcutForDisplay(resolved) || unsetLabel;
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
                                    aria-label={t(
                                      '恢复 {label} 默认快捷键',
                                      'Reset {label} to default shortcut',
                                      { label: def.label }
                                    )}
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
                                          'restored'
                                        )
                                      );
                                    }}
                                  >
                                    {t('恢复默认', 'Reset')}
                                  </button>
                                )}
                                {resolved !== null && (
                                  <button
                                    type="button"
                                    className="beread-shortcut-action-btn is-clear"
                                    aria-label={t(
                                      '清空 {label} 快捷键',
                                      'Clear {label} shortcut',
                                      { label: def.label }
                                    )}
                                    onClick={() => {
                                      if (recordingId === def.id) {
                                        setRecordingId(null);
                                      }
                                      setShortcutNotice(null);
                                      setShortcutBinding(def.id, null);
                                    }}
                                  >
                                    {t('清空', 'Clear')}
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
                                aria-label={t(
                                  '修改 {label} 快捷键，当前 {display}',
                                  'Edit {label} shortcut, currently {display}',
                                  { label: def.label, display }
                                )}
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
                                    ? t('按下修饰键 + 1–9…', 'Press modifier + 1–9…')
                                    : t('按下快捷键…', 'Press shortcut…')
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

          {activeTab === 'hushwood' && <HushwoodStudioTab />}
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
          onClose={() => {
            setOpenAiMenu(null);
            setShowMoreCliProviders(false);
          }}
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
