import { create } from 'zustand';
import { t } from '../i18n';
import type {
  AgentPermissionMode,
  AgentProviderId,
  AgentProviderInfo,
  ContextChip,
  FileBlockDiffs,
  PermissionRequestItem,
  PersistedChatSession,
  StorageUsageInfo,
  TurnDiffsPayload,
  UnifiedAgentEvent,
} from '../types';
import * as bridge from '../services/bridge';
import { DEMO_VAULT_ROOT } from '../services/demoVault';
import {
  isPathWithinVault,
  normalizePosixPath,
  toVaultAbsolutePath,
  toVaultRelativePath,
} from '../utils/vaultPath';
import { useVaultStore } from './vaultStore';

export type { AgentPermissionMode } from '../types';

export const AGENT_PREFS_STORAGE_KEY = 'beread.agent.v1';
export const DEFAULT_AGENT_PERMISSION_MODE: AgentPermissionMode = 'vault_only';

export type AssistantLayoutMode = 'floating' | 'sidebar';
export const DEFAULT_ASSISTANT_LAYOUT: AssistantLayoutMode = 'floating';

export const ASSISTANT_SIDEBAR_WIDTH_MIN = 320;
export const ASSISTANT_SIDEBAR_WIDTH_MAX = 560;
export const ASSISTANT_SIDEBAR_WIDTH_DEFAULT = 388;

export function clampAssistantSidebarWidth(width: number): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) {
    return ASSISTANT_SIDEBAR_WIDTH_DEFAULT;
  }
  return Math.max(
    ASSISTANT_SIDEBAR_WIDTH_MIN,
    Math.min(ASSISTANT_SIDEBAR_WIDTH_MAX, Math.round(width))
  );
}

export interface AgentModelOption {
  id: string | null;
  label: string;
}

const CLAUDE_STATIC_MODEL_IDS = ['opus', 'sonnet', 'haiku'] as const;

export function formatProviderDisplayLabel(
  providerId: AgentProviderId,
  rawLabel?: string | null
): string {
  const trimmed = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  if (providerId === 'builtin' && (!trimmed || trimmed === 'BeRead 内置助手')) {
    return t('BeRead 内置助手', 'BeRead Built-in Assistant');
  }
  if (providerId === 'custom_acp' && (!trimmed || trimmed === '自定义 ACP 助手')) {
    return t('自定义 ACP 助手', 'Custom ACP Assistant');
  }
  return trimmed || DEFAULT_PROVIDER_LABELS[providerId] || providerId;
}

export function getModelsForProvider(
  providerId: AgentProviderId,
  providers?: AgentProviderInfo[],
  selectedId?: string | null
): AgentModelOption[] {
  const defaultLabel = t('默认', 'Default');
  const normalizedSelected =
    typeof selectedId === 'string' && selectedId.trim().length > 0
      ? selectedId.trim()
      : null;
  const probed = providers?.find((p) => p.id === providerId);
  const rawModels = probed?.models ?? [];

  if (rawModels.length > 0) {
    const ordered = [
      ...rawModels.filter((m) => m.isDefault),
      ...rawModels.filter((m) => !m.isDefault),
    ];
    const options: AgentModelOption[] = [
      { id: null, label: defaultLabel },
      ...ordered.map((m) => ({ id: m.id, label: m.label })),
    ];
    // Keep a saved model that the provider no longer lists visible, so what is shown is what is sent.
    if (normalizedSelected && !options.some((m) => m.id === normalizedSelected)) {
      options.push({
        id: normalizedSelected,
        label: t('{model}（不可用）', '{model} (unavailable)', {
          model: normalizedSelected,
        }),
      });
    }
    return options;
  }

  const baseOptions: AgentModelOption[] =
    providerId === 'claude'
      ? [
          { id: null, label: defaultLabel },
          ...CLAUDE_STATIC_MODEL_IDS.map((id) => ({ id, label: id })),
        ]
      : [{ id: null, label: defaultLabel }];
  if (
    normalizedSelected &&
    !baseOptions.some((m) => m.id === normalizedSelected)
  ) {
    return [
      ...baseOptions,
      { id: normalizedSelected, label: normalizedSelected },
    ];
  }
  return baseOptions;
}

export function formatAgentModelPillLabel(
  provider: AgentProviderInfo | undefined,
  selectedModelId: string | null | undefined
): string {
  const defaultLabel = t('默认', 'Default');
  const normalizedSelected =
    typeof selectedModelId === 'string' && selectedModelId.trim().length > 0
      ? selectedModelId.trim()
      : null;

  if (provider) {
    const options = getModelsForProvider(
      provider.id,
      [provider],
      normalizedSelected
    );
    if (normalizedSelected !== null) {
      const matched = options.find((opt) => opt.id === normalizedSelected);
      if (matched) {
        return matched.label;
      }
      return normalizedSelected;
    }
    const defaultModel = provider.models?.find((m) => m.isDefault);
    if (defaultModel?.label?.trim()) {
      return defaultModel.label.trim();
    }
    return formatProviderDisplayLabel(provider.id, provider.label) || defaultLabel;
  }

  return normalizedSelected ?? defaultLabel;
}

interface PersistedAgentPrefs {
  providerId?: AgentProviderId;
  modelByProvider?: Partial<Record<AgentProviderId, string | null>>;
  permissionMode?: AgentPermissionMode;
  defaultAssistantLayout?: AssistantLayoutMode;
  assistantOpen?: boolean;
  assistantSidebarWidth?: number;
}

export const ALL_PROVIDER_IDS = [
  'builtin',
  'claude',
  'codex',
  'agy',
  'pi',
  'dsh',
  'tivano',
  'custom_acp',
] as const;

export const DEFAULT_PROVIDER_LABELS: Record<AgentProviderId, string> = {
  builtin: 'BeRead 内置助手',
  claude: 'Claude Code (CLI)',
  codex: 'Codex (CLI)',
  agy: 'Agy (CLI)',
  pi: 'pi (CLI)',
  dsh: 'DSH (CLI)',
  tivano: 'Tivano',
  custom_acp: '自定义 ACP 助手',
};

export const FALLBACK_PROVIDERS: ReadonlyArray<AgentProviderInfo> = ALL_PROVIDER_IDS.map((id) => ({
  id,
  label: DEFAULT_PROVIDER_LABELS[id],
  available: false,
  ...(id === 'builtin' ? { capabilities: { supportsFullAccess: false } } : {}),
}));

function parseKnownProviderId(val: unknown): AgentProviderId | null {
  if (typeof val !== 'string') return null;
  const normalized = val.trim().toLowerCase();
  if (normalized === 'builtin' || normalized === 'built-in') return 'builtin';
  if (normalized === 'claude' || normalized === 'claude-code') return 'claude';
  if (normalized === 'codex') return 'codex';
  if (normalized === 'agy' || normalized === 'antigravity') return 'agy';
  if (normalized === 'pi') return 'pi';
  if (normalized === 'dsh' || normalized === 'deepseek-harness') return 'dsh';
  if (normalized === 'tivano') return 'tivano';
  if (normalized === 'custom_acp' || normalized === 'custom-acp') return 'custom_acp';
  return null;
}

export function toCanonicalProviderId(id: string): AgentProviderId {
  return parseKnownProviderId(id) ?? 'builtin';
}

function isValidPermissionMode(val: unknown): val is AgentPermissionMode {
  return val === 'vault_only' || val === 'full_access';
}

function isValidAssistantLayout(val: unknown): val is AssistantLayoutMode {
  return val === 'floating' || val === 'sidebar';
}

function sanitizeModelForProvider(
  providerId: AgentProviderId,
  rawModel: unknown,
  providers?: AgentProviderInfo[]
): string | null {
  if (typeof rawModel !== 'string') return null;
  const trimmed = rawModel.trim();
  if (!trimmed) return null;
  if (!providers || providers.length === 0) return trimmed;
  const probed = providers.find((p) => p.id === providerId);
  const probedModels = probed?.models ?? [];
  if (probedModels.length > 0) {
    return probedModels.find((m) => m.id === trimmed)?.id ?? trimmed;
  }
  if (providerId === 'claude') {
    return CLAUDE_STATIC_MODEL_IDS.includes(trimmed as (typeof CLAUDE_STATIC_MODEL_IDS)[number])
      ? trimmed
      : null;
  }
  return trimmed;
}

function hasPersistedExplicitProvider(): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    const raw = window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as PersistedAgentPrefs;
    return parseKnownProviderId(parsed?.providerId) !== null;
  } catch {
    return false;
  }
}

function resolveEffectiveActiveProvider(
  currentProvider: AgentProviderId,
  providers: AgentProviderInfo[]
): AgentProviderId {
  if (providers.length === 0 || hasPersistedExplicitProvider()) return currentProvider;
  const currentInfo = providers.find((p) => p.id === currentProvider);
  if (currentInfo && !currentInfo.available) {
    return (
      providers.find((p) => p.available)?.id ??
      (providers.some((p) => p.id === 'builtin') ? 'builtin' : currentProvider)
    );
  }
  return currentProvider;
}

let persistedAssistantOpen: boolean | undefined;

function loadAgentPrefs(): {
  activeProvider: AgentProviderId;
  modelByProvider: Partial<Record<AgentProviderId, string | null>>;
  permissionMode: AgentPermissionMode;
  defaultAssistantLayout: AssistantLayoutMode;
  assistantLayout: AssistantLayoutMode;
  assistantOpen: boolean;
  assistantSidebarWidth: number;
} {
  persistedAssistantOpen = undefined;
  const fallback = {
    activeProvider: 'builtin' as AgentProviderId,
    modelByProvider: {} as Partial<Record<AgentProviderId, string | null>>,
    permissionMode: DEFAULT_AGENT_PERMISSION_MODE,
    defaultAssistantLayout: DEFAULT_ASSISTANT_LAYOUT,
    assistantLayout: DEFAULT_ASSISTANT_LAYOUT,
    assistantOpen: false,
    assistantSidebarWidth: ASSISTANT_SIDEBAR_WIDTH_DEFAULT,
  };
  if (typeof window === 'undefined' || !window.localStorage) return fallback;
  try {
    const raw = window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as PersistedAgentPrefs;
    const modelByProvider: Partial<Record<AgentProviderId, string | null>> = {};
    if (parsed?.modelByProvider && typeof parsed.modelByProvider === 'object') {
      for (const [rawKey, rawModel] of Object.entries(parsed.modelByProvider)) {
        const canonical = parseKnownProviderId(rawKey);
        if (!canonical) continue;
        if (canonical === rawKey || !(canonical in modelByProvider)) {
          modelByProvider[canonical] = sanitizeModelForProvider(canonical, rawModel);
        }
      }
    }
    const defaultAssistantLayout = isValidAssistantLayout(parsed?.defaultAssistantLayout)
      ? parsed.defaultAssistantLayout
      : DEFAULT_ASSISTANT_LAYOUT;
    const assistantOpen = typeof parsed?.assistantOpen === 'boolean' ? parsed.assistantOpen : false;
    if (typeof parsed?.assistantOpen === 'boolean') persistedAssistantOpen = parsed.assistantOpen;
    return {
      activeProvider: parseKnownProviderId(parsed?.providerId) ?? 'builtin',
      modelByProvider,
      permissionMode: isValidPermissionMode(parsed?.permissionMode) ? parsed.permissionMode : DEFAULT_AGENT_PERMISSION_MODE,
      defaultAssistantLayout,
      assistantLayout: defaultAssistantLayout,
      assistantOpen,
      assistantSidebarWidth: clampAssistantSidebarWidth(parsed?.assistantSidebarWidth ?? ASSISTANT_SIDEBAR_WIDTH_DEFAULT),
    };
  } catch {
    return fallback;
  }
}

interface SaveAgentPrefsInput {
  providerId: AgentProviderId;
  modelByProvider: Partial<Record<AgentProviderId, string | null>>;
  permissionMode: AgentPermissionMode;
  defaultAssistantLayout: AssistantLayoutMode;
  assistantOpen?: boolean;
  assistantSidebarWidth: number;
}

function saveAgentPrefs(input: SaveAgentPrefsInput): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const nextPersistedOpen = typeof input.assistantOpen === 'boolean' ? input.assistantOpen : persistedAssistantOpen;
    const payload: PersistedAgentPrefs = {
      providerId: input.providerId,
      modelByProvider: input.modelByProvider,
      permissionMode: input.permissionMode,
      defaultAssistantLayout: input.defaultAssistantLayout,
      ...(typeof nextPersistedOpen === 'boolean' ? { assistantOpen: nextPersistedOpen } : {}),
      assistantSidebarWidth: clampAssistantSidebarWidth(input.assistantSidebarWidth),
    };
    window.localStorage.setItem(AGENT_PREFS_STORAGE_KEY, JSON.stringify(payload));
    if (typeof nextPersistedOpen === 'boolean') persistedAssistantOpen = nextPersistedOpen;
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function savePrefsFromState(
  state: Pick<
    AgentState,
    'activeProvider' | 'modelByProvider' | 'permissionMode' | 'defaultAssistantLayout' | 'assistantSidebarWidth'
  >,
  patch?: Partial<SaveAgentPrefsInput>
): void {
  saveAgentPrefs({
    providerId: state.activeProvider,
    modelByProvider: state.modelByProvider,
    permissionMode: state.permissionMode,
    defaultAssistantLayout: state.defaultAssistantLayout,
    assistantSidebarWidth: state.assistantSidebarWidth,
    ...patch,
  });
}

const initialPrefs = loadAgentPrefs();

export interface AgentToolCall {
  callId: string;
  toolName: string;
  inputPreview: string;
  done: boolean;
  ok: boolean;
  summary?: string;
}

export type AgentTurnStatus =
  | 'streaming'
  | 'complete'
  | 'cancelled'
  | 'error'
  | 'empty';

export type AgentSurface = 'sidebar' | 'capsule';

export interface SendPromptOptions {
  overrideChips?: ContextChip[];
  surface?: AgentSurface;
}

export type AgentMessageNoticeKind =
  | 'model_switch'
  | 'provider_switch'
  | 'session_expired';

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  displayContent: string;
  noticeKind?: AgentMessageNoticeKind;
  contextChips?: ContextChip[];
  thinking?: string;
  toolCalls?: AgentToolCall[];
  turnId?: string;
  canRevert?: boolean;
  reverted?: boolean;
  turnStatus?: AgentTurnStatus;
  surface?: AgentSurface;
}

export interface ChatConversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId: AgentProviderId;
  model: string | null;
  externalSessionIds: Partial<Record<AgentProviderId, string>>;
  permissionMode?: AgentPermissionMode;
  associatedDocs: string[];
  messages: AgentMessage[];
}

export interface AgentErrorState {
  message: string;
  recoverable: boolean;
  turnId?: string;
  retryPrompt?: string;
  retryChips?: ContextChip[];
  retrySurface?: AgentSurface;
}

function formatAgentError(err: unknown): string {
  const unknownError = t('未知错误', 'Unknown error');
  if (err instanceof Error) {
    return err.message || err.name || unknownError;
  }
  if (typeof err === 'string') {
    return err || unknownError;
  }
  if (typeof err === 'object' && err !== null) {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? rec.code.trim() : '';
    const message = typeof rec.message === 'string' ? rec.message.trim() : '';
    if (code && message) return `[${code}] ${message}`;
    if (message) return message;
    if (code) return `[${code}]`;
    return unknownError;
  }
  if (err === null || err === undefined) return unknownError;
  return String(err);
}

function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function createSystemNoticeMessage(
  noticeKind: AgentMessageNoticeKind,
  displayContent: string
): AgentMessage {
  return {
    id: generateId('msg-sys'),
    role: 'system',
    noticeKind,
    displayContent,
  };
}

function supportsInPlaceModelSwitch(
  providerId: AgentProviderId,
  providers: AgentProviderInfo[]
): boolean {
  const info = providers.find((p) => p.id === providerId);
  if (info?.capabilities?.supportsModelSwitch !== undefined) {
    return info.capabilities.supportsModelSwitch !== false;
  }
  return true;
}

export function supportsProviderFullAccess(
  providerId: AgentProviderId,
  providers?: AgentProviderInfo[]
): boolean {
  if (providerId === 'builtin') return false;
  const info = providers?.find((p) => p.id === providerId);
  return info?.capabilities?.supportsFullAccess !== false;
}

export function canProviderSwitchPermissionInPlace(
  providerId: AgentProviderId,
  providers?: AgentProviderInfo[]
): boolean {
  if (providerId === 'claude') return true;
  if (providerId === 'tivano') {
    const info = providers?.find((p) => p.id === 'tivano');
    return info?.capabilities?.supportsSystemPrompt === true;
  }
  return false;
}

function getProviderDisplayLabel(
  providerId: AgentProviderId,
  providers: AgentProviderInfo[]
): string {
  return formatProviderDisplayLabel(
    providerId,
    providers.find((p) => p.id === providerId)?.label
  );
}

function getModelDisplayLabel(
  providerId: AgentProviderId,
  modelId: string | null,
  providers: AgentProviderInfo[]
): string {
  const options = getModelsForProvider(providerId, providers, modelId);
  const match = options.find((opt) => opt.id === modelId);
  return match?.label ?? modelId ?? t('默认', 'Default');
}

function isPlaceholderConversationTitle(title?: string | null): boolean {
  const trimmed = title?.trim() ?? '';
  return !trimmed || trimmed === '新对话' || trimmed === 'New Chat';
}

function deriveConversationTitle(
  messages: AgentMessage[],
  fallback = t('新对话', 'New Chat')
): string {
  const firstUser = messages.find(
    (m) => m.role === 'user' && m.displayContent.trim().length > 0
  );
  if (!firstUser) return fallback;
  const compact = firstUser.displayContent.replace(/\s+/g, ' ').trim();
  if (compact.length <= 42) return compact;
  return `${compact.slice(0, 41).trimEnd()}…`;
}

function mergeAssociatedDocs(
  existing: string[],
  activePath: string | null,
  chips: ContextChip[]
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const add = (p?: string | null) => {
    const trimmed = p?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    result.push(trimmed);
  };
  for (const doc of existing) add(doc);
  add(activePath);
  for (const chip of chips) {
    add(chip.path);
  }
  return result;
}

function sanitizePersistedMessages(rawMessages: unknown): AgentMessage[] {
  if (!Array.isArray(rawMessages)) return [];
  const result: AgentMessage[] = [];
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const role = obj.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'system') continue;
    const displayContent =
      typeof obj.displayContent === 'string' ? obj.displayContent : '';
    const msg: AgentMessage = {
      id: typeof obj.id === 'string' && obj.id ? obj.id : generateId('msg'),
      role,
      displayContent,
    };
    if (
      obj.noticeKind === 'model_switch' ||
      obj.noticeKind === 'provider_switch' ||
      obj.noticeKind === 'session_expired'
    ) {
      msg.noticeKind = obj.noticeKind;
    }
    if (Array.isArray(obj.contextChips)) {
      msg.contextChips = obj.contextChips.filter(
        (c): c is ContextChip =>
          Boolean(
            c &&
              typeof c === 'object' &&
              typeof (c as ContextChip).id === 'string' &&
              typeof (c as ContextChip).path === 'string'
          )
      );
    }
    if (typeof obj.thinking === 'string') {
      msg.thinking = obj.thinking;
    }
    if (Array.isArray(obj.toolCalls)) {
      msg.toolCalls = obj.toolCalls
        .filter(
          (tc): tc is AgentToolCall =>
            Boolean(
              tc &&
                typeof tc === 'object' &&
                typeof (tc as AgentToolCall).callId === 'string' &&
                typeof (tc as AgentToolCall).toolName === 'string'
            )
        )
        .map((tc) => ({
          callId: tc.callId,
          toolName: tc.toolName,
          inputPreview: typeof tc.inputPreview === 'string' ? tc.inputPreview : '',
          done: true,
          ok: Boolean(tc.ok),
          ...(typeof tc.summary === 'string' && tc.summary.length > 0
            ? { summary: tc.summary }
            : {}),
        }));
    }
    if (typeof obj.turnId === 'string') msg.turnId = obj.turnId;
    if (typeof obj.canRevert === 'boolean') msg.canRevert = obj.canRevert;
    if (typeof obj.reverted === 'boolean') msg.reverted = obj.reverted;
    if (
      obj.turnStatus === 'complete' ||
      obj.turnStatus === 'cancelled' ||
      obj.turnStatus === 'error' ||
      obj.turnStatus === 'empty'
    ) {
      msg.turnStatus = obj.turnStatus;
    } else if (obj.turnStatus === 'streaming') {
      msg.turnStatus = 'cancelled';
    }
    if (obj.surface === 'sidebar' || obj.surface === 'capsule') {
      msg.surface = obj.surface;
    }
    result.push(msg);
  }
  return result;
}

function toChatConversation(
  raw: PersistedChatSession,
  providers?: AgentProviderInfo[]
): ChatConversation {
  const knownProvider = parseKnownProviderId(raw.providerId);
  const providerId: AgentProviderId = knownProvider ?? 'builtin';
  const model = knownProvider
    ? sanitizeModelForProvider(providerId, raw.model, providers)
    : null;
  const externalSessionIds: Partial<Record<AgentProviderId, string>> = {};
  if (raw.externalSessionIds && typeof raw.externalSessionIds === 'object') {
    for (const [k, v] of Object.entries(raw.externalSessionIds)) {
      const knownKey = parseKnownProviderId(k);
      if (knownKey && typeof v === 'string' && v.trim()) {
        externalSessionIds[knownKey] = v.trim();
      }
    }
  }
  const messages = sanitizePersistedMessages(raw.messages);
  const associatedDocs = mergeAssociatedDocs(
    Array.isArray(raw.associatedDocs) ? raw.associatedDocs : [],
    null,
    []
  );
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
      ? raw.createdAt
      : Date.now();
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : createdAt;
  const title =
    typeof raw.title === 'string' && raw.title.trim()
      ? raw.title.trim()
      : deriveConversationTitle(messages);

  const permissionMode = isValidPermissionMode(raw.permissionMode)
    ? raw.permissionMode
    : undefined;

  return {
    id: raw.id,
    title,
    createdAt,
    updatedAt,
    providerId,
    model,
    externalSessionIds,
    ...(permissionMode ? { permissionMode } : {}),
    associatedDocs,
    messages,
  };
}

function toPersistedChatSession(conv: ChatConversation): PersistedChatSession {
  return {
    id: conv.id,
    title: conv.title,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    providerId: conv.providerId,
    model: conv.model,
    externalSessionIds: { ...conv.externalSessionIds },
    ...(conv.permissionMode ? { permissionMode: conv.permissionMode } : {}),
    associatedDocs: [...conv.associatedDocs],
    messages: conv.messages,
  };
}

const PERSIST_DEBOUNCE_MS = 300;
const DELTA_FLUSH_MIN_INTERVAL_MS = 32;
const MAX_TURN_DIFFS_PER_SESSION = 30;

interface PendingVaultPersist {
  vaultPath: string;
  gen: number;
  activeSessionId: string | null;
  conversations: ChatConversation[];
  timer: ReturnType<typeof setTimeout>;
}

const vaultPersistChains: Map<string, Promise<void>> = new Map();
const vaultPersistGenerations: Map<string, number> = new Map();
const pendingVaultPersists: Map<string, PendingVaultPersist> = new Map();
const unwrittenDirtySessionIds: Map<string, Set<string>> = new Map();
const unwrittenFullSyncVaults: Set<string> = new Set();

function isSameVaultAsOrigin(
  originVaultKey: string,
  liveLoadedVaultPath: string | null,
  liveStoreVaultPath: string
): boolean {
  if (!originVaultKey) return !liveLoadedVaultPath && !liveStoreVaultPath;
  if (!liveLoadedVaultPath && !liveStoreVaultPath) return false;
  if (liveLoadedVaultPath && normalizePosixPath(liveLoadedVaultPath) !== originVaultKey) return false;
  if (liveStoreVaultPath && normalizePosixPath(liveStoreVaultPath) !== originVaultKey) return false;
  return true;
}

function isTerminalSessionError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.toUpperCase()
      : '';
  return code === 'SESSION_NOT_FOUND' || code === 'SESSION_CLOSED';
}

function isSnapshotNotFoundError(err: unknown): boolean {
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string' &&
    (err as { code: string }).code.trim().toUpperCase() === 'SNAPSHOT_NOT_FOUND'
  ) {
    return true;
  }
  if (err instanceof Error && err.message.includes('SNAPSHOT_NOT_FOUND')) {
    return true;
  }
  if (typeof err === 'string' && err.includes('SNAPSHOT_NOT_FOUND')) {
    return true;
  }
  return false;
}

function omitRecordKey<R extends object>(rec: R, key: keyof R): R {
  if (!(key in rec)) return rec;
  const next = { ...rec };
  delete next[key];
  return next;
}

function mapConversationById(
  conversations: ChatConversation[],
  convId: string | null,
  updater: (conv: ChatConversation) => ChatConversation
): ChatConversation[] {
  if (!convId) return conversations;
  let changed = false;
  const next = conversations.map((c) => {
    if (c.id !== convId) return c;
    const updated = updater(c);
    if (updated !== c) changed = true;
    return updated;
  });
  return changed ? next : conversations;
}

const keepActiveDocChips = (chips: ContextChip[]): ContextChip[] =>
  chips.filter((c) => c.kind === 'active_doc');

function removeTurnPermissions(
  perms: PermissionRequestItem[],
  turnId: string
): PermissionRequestItem[] {
  let removed = false;
  const next: PermissionRequestItem[] = [];
  for (const p of perms) {
    if (p.turnId === turnId) {
      permissionSessionById.delete(p.requestId);
      inflightPermissionIds.delete(p.requestId);
      removed = true;
    } else {
      next.push(p);
    }
  }
  return removed ? next : perms;
}

function finalizeAssistantMessage(
  msg: AgentMessage,
  turnStatus: 'cancelled' | 'error',
  toolSummary: string,
  onlyIfStreaming = false
): AgentMessage {
  if (onlyIfStreaming && msg.turnStatus && msg.turnStatus !== 'streaming') return msg;
  const finalizedTools = finalizePendingToolCalls(msg.toolCalls, false, toolSummary);
  return {
    ...msg,
    turnStatus,
    ...(finalizedTools !== msg.toolCalls ? { toolCalls: finalizedTools } : {}),
  };
}

function recordDirtyVaultPersist(
  key: string,
  changedSessionId?: string | null
): void {
  if (changedSessionId) {
    let dirty = unwrittenDirtySessionIds.get(key);
    if (!dirty) {
      dirty = new Set<string>();
      unwrittenDirtySessionIds.set(key, dirty);
    }
    dirty.add(changedSessionId);
  } else {
    unwrittenFullSyncVaults.add(key);
  }
}

function clearDirtyVaultPersist(key: string): void {
  unwrittenDirtySessionIds.delete(key);
  unwrittenFullSyncVaults.delete(key);
}

function enqueueVaultPersistTask(
  vaultPath: string,
  task: () => Promise<void>
): Promise<void> {
  const key = normalizePosixPath(vaultPath);
  const prev = vaultPersistChains.get(key) ?? Promise.resolve();
  const next: Promise<void> = prev
    .catch(() => undefined)
    .then(task)
    .finally(() => {
      if (vaultPersistChains.get(key) === next) {
        vaultPersistChains.delete(key);
        if (!pendingVaultPersists.has(key)) {
          vaultPersistGenerations.delete(key);
        }
      }
    });
  vaultPersistChains.set(key, next);
  return next;
}

function dispatchVaultPersist(
  key: string,
  pending: Pick<
    PendingVaultPersist,
    'vaultPath' | 'gen' | 'activeSessionId' | 'conversations'
  >
): Promise<void> {
  return enqueueVaultPersistTask(pending.vaultPath, async () => {
    if (vaultPersistGenerations.get(key) !== pending.gen) {
      return;
    }

    const requiresFullSync = unwrittenFullSyncVaults.has(key);
    const dirtySet = unwrittenDirtySessionIds.get(key);
    const dirtySnapshot = dirtySet ? Array.from(dirtySet) : [];
    clearDirtyVaultPersist(key);

    const singleSessionId =
      !requiresFullSync && dirtySnapshot.length === 1 ? dirtySnapshot[0] : null;
    const singleSession =
      singleSessionId && typeof bridge.saveVaultChatSession === 'function'
        ? (pending.conversations.find((c) => c.id === singleSessionId) ?? null)
        : null;

    try {
      if (singleSession) {
        await bridge.saveVaultChatSession(
          pending.vaultPath,
          singleSession,
          pending.activeSessionId
        );
      } else {
        const payload = {
          version: 1,
          vaultPath: pending.vaultPath,
          activeSessionId: pending.activeSessionId,
          sessions: pending.conversations.map(toPersistedChatSession),
        };
        await bridge.saveVaultChatSessions(pending.vaultPath, payload);
      }
    } catch {
      // Non-fatal; keep in-memory state intact and restore dirty markers so the
      // next persist merges and retries any previously failed session writes.
      if (requiresFullSync) {
        recordDirtyVaultPersist(key, null);
      } else {
        for (const sid of dirtySnapshot) {
          recordDirtyVaultPersist(key, sid);
        }
      }
    }
  });
}

function cancelPendingVaultPersist(key: string): void {
  const pending = pendingVaultPersists.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    pendingVaultPersists.delete(key);
  }
  clearDirtyVaultPersist(key);
  if (!vaultPersistChains.has(key)) {
    vaultPersistGenerations.delete(key);
  }
}

export function resetPendingVaultPersistsForTests(): void {
  for (const pending of pendingVaultPersists.values()) {
    clearTimeout(pending.timer);
  }
  pendingVaultPersists.clear();
  unwrittenDirtySessionIds.clear();
  unwrittenFullSyncVaults.clear();
  vaultPersistGenerations.clear();
  vaultPersistChains.clear();
  activeTurnBatchers.clear();
  permissionSessionById.clear();
  inflightPermissionIds.clear();
  failedCancelTurnId = null;
  persistedAssistantOpen = undefined;
}

function flushAllPendingVaultPersists(): void {
  for (const [key, pending] of Array.from(pendingVaultPersists.entries())) {
    clearTimeout(pending.timer);
    pendingVaultPersists.delete(key);
    void dispatchVaultPersist(key, pending);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushAllPendingVaultPersists);
  window.addEventListener('beforeunload', flushAllPendingVaultPersists);
  window.addEventListener('blur', flushAllPendingVaultPersists);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushAllPendingVaultPersists();
    });
  }
}

async function flushPendingVaultPersist(vaultPath: string | null): Promise<void> {
  if (!vaultPath) return;
  const key = normalizePosixPath(vaultPath);
  const pending = pendingVaultPersists.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    pendingVaultPersists.delete(key);
    await dispatchVaultPersist(key, pending);
    return;
  }
  const inflight = vaultPersistChains.get(key);
  if (inflight) {
    await inflight.catch(() => undefined);
  }
}

function persistConversationsToDisk(
  vaultPath: string | null,
  activeSessionId: string | null,
  conversations: ChatConversation[],
  changedSessionId?: string | null
): void {
  if (!vaultPath) return;
  const key = normalizePosixPath(vaultPath);
  recordDirtyVaultPersist(key, changedSessionId);
  const existing = pendingVaultPersists.get(key);
  if (existing) {
    clearTimeout(existing.timer);
  }

  const gen = (vaultPersistGenerations.get(key) ?? 0) + 1;
  vaultPersistGenerations.set(key, gen);

  // Leading edge: an isolated update (nothing pending or in flight) is written
  // immediately so a quick quit cannot drop it; only bursts are debounced.
  if (!existing && !vaultPersistChains.has(key)) {
    pendingVaultPersists.delete(key);
    void dispatchVaultPersist(key, { vaultPath, gen, activeSessionId, conversations });
    return;
  }

  const timer = setTimeout(() => {
    const current = pendingVaultPersists.get(key);
    if (!current || current.gen !== gen) {
      return;
    }
    pendingVaultPersists.delete(key);
    void dispatchVaultPersist(key, current);
  }, PERSIST_DEBOUNCE_MS);

  pendingVaultPersists.set(key, {
    vaultPath,
    gen,
    activeSessionId,
    conversations,
    timer,
  });
}

function syncActiveDocContextChips(
  currentChips: ContextChip[],
  activePath: string | null,
  dropTransient: boolean
): ContextChip[] {
  const retained = dropTransient
    ? []
    : currentChips.filter((c) => c.kind !== 'active_doc');
  if (!activePath) {
    return retained;
  }
  const activeChip: ContextChip = {
    id: `active_doc:${activePath}`,
    kind: 'active_doc',
    path: activePath,
  };
  return [activeChip, ...retained];
}

function truncateHandoffText(text: string, maxChars: number): string {
  const normalized = text.replace(/\n{3,}/g, '\n\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

export function buildConversationHandoff(
  messages: AgentMessage[],
  associatedDocs: string[]
): string | null {
  const hasAssistantActions = (m: AgentMessage): boolean =>
    m.role === 'assistant' &&
    (Boolean(m.canRevert) || Boolean(m.toolCalls && m.toolCalls.length > 0));

  const relevant = messages.filter(
    (m) =>
      (m.role === 'user' && m.displayContent.trim().length > 0) ||
      (m.role === 'assistant' &&
        (m.displayContent.trim().length > 0 || hasAssistantActions(m)))
  );
  if (relevant.length === 0) return null;

  // Walk backwards to capture up to 6 recent user/assistant turns.
  let turnCount = 0;
  let startIdx = relevant.length;
  for (let i = relevant.length - 1; i >= 0; i--) {
    startIdx = i;
    if (relevant[i].role === 'user') {
      turnCount += 1;
      if (turnCount >= 6) break;
    } else if (relevant.length - i >= 12) {
      break;
    }
  }
  const recentMessages = relevant.slice(startIdx);

  const sections: string[] = [];
  const cleanDocs = associatedDocs
    .map((d) => d.trim())
    .filter(Boolean)
    .slice(0, 12);
  if (cleanDocs.length > 0) {
    sections.push(
      `Associated documents:\n${cleanDocs.map((d) => `- ${d}`).join('\n')}`
    );
  }

  const turnLines = recentMessages.map((msg) => {
    const speaker = msg.role === 'user' ? 'User' : 'Assistant';
    const limit = msg.role === 'user' ? 400 : 600;
    const text =
      msg.displayContent.trim().length > 0
        ? truncateHandoffText(msg.displayContent, limit)
        : t('[已执行文档修改]', '[Document modified]');
    return `${speaker}: ${text}`;
  });
  sections.push(`Recent conversation turns:\n${turnLines.join('\n\n')}`);

  const combined = sections.join('\n\n');
  return truncateHandoffText(combined, 4500);
}

function isDemoVaultPath(vaultPath: string): boolean {
  return (
    !vaultPath ||
    vaultPath === DEMO_VAULT_ROOT ||
    vaultPath.startsWith(`${DEMO_VAULT_ROOT}/`)
  );
}

function normalizePath(p: string): string {
  return normalizePosixPath(p.trim().replace(/\\/g, '/'));
}

export function matchesFilePath(
  diffFilePath: string,
  diffRelPath: string,
  targetPath: string,
  vaultRoot?: string | null
): boolean {
  const normDiffFile = normalizePath(diffFilePath);
  const normDiffRel = normalizePath(diffRelPath).replace(/^\/+/, '');
  const normTarget = normalizePath(targetPath);
  if (!normTarget) return false;

  if (normDiffFile && normDiffFile === normTarget) return true;

  let effectiveVaultRoot = vaultRoot ? normalizePath(vaultRoot) : '';
  if (
    !effectiveVaultRoot &&
    normDiffFile &&
    normDiffRel &&
    normDiffFile.endsWith(`/${normDiffRel}`)
  ) {
    effectiveVaultRoot = normDiffFile.slice(
      0,
      normDiffFile.length - normDiffRel.length - 1
    );
  }

  const resolveDiffRel = () =>
    normDiffRel ||
    (effectiveVaultRoot && isPathWithinVault(normDiffFile, effectiveVaultRoot)
      ? toVaultRelativePath(normDiffFile, effectiveVaultRoot)
      : '');

  if (normTarget.startsWith('/')) {
    if (!effectiveVaultRoot || !isPathWithinVault(normTarget, effectiveVaultRoot)) {
      return false;
    }
    const targetRel = toVaultRelativePath(normTarget, effectiveVaultRoot);
    const diffRel = resolveDiffRel();
    return Boolean(diffRel) && diffRel === targetRel;
  }

  const diffRel = resolveDiffRel();
  return Boolean(diffRel) && diffRel === normTarget;
}

function removeBlockDiffFromTurn(
  turnDiffsByTurnId: Record<string, FileBlockDiffs[]>,
  turnId: string,
  path: string,
  blockIndex: number,
  vaultRoot?: string | null,
  blockId?: string
): Record<string, FileBlockDiffs[]> {
  const existing = turnDiffsByTurnId[turnId];
  if (!existing) return turnDiffsByTurnId;

  const nextFiles: FileBlockDiffs[] = [];
  for (const fileDiff of existing) {
    if (!matchesFilePath(fileDiff.path, fileDiff.relPath, path, vaultRoot)) {
      nextFiles.push(fileDiff);
      continue;
    }
    const hasMatchingBlockId =
      Boolean(blockId) &&
      fileDiff.diffs.some((b) => b.blockId === blockId);
    const remainingBlocks = hasMatchingBlockId
      ? fileDiff.diffs.filter((b) => b.blockId !== blockId)
      : fileDiff.diffs.filter((_, idx) => idx !== blockIndex);
    if (remainingBlocks.length > 0) {
      nextFiles.push({
        ...fileDiff,
        diffs: remainingBlocks,
      });
    }
  }

  const nextMap = { ...turnDiffsByTurnId };
  if (nextFiles.length === 0) {
    delete nextMap[turnId];
  } else {
    nextMap[turnId] = nextFiles;
  }
  return nextMap;
}

function setTurnDiffsWithCap(
  turnDiffsByTurnId: Record<string, FileBlockDiffs[]>,
  turnId: string,
  diffs: FileBlockDiffs[]
): Record<string, FileBlockDiffs[]> {
  const next: Record<string, FileBlockDiffs[]> = { ...turnDiffsByTurnId };
  if (turnId in next) {
    delete next[turnId];
  }
  next[turnId] = diffs;
  const keys = Object.keys(next);
  if (keys.length > MAX_TURN_DIFFS_PER_SESSION) {
    const excess = keys.length - MAX_TURN_DIFFS_PER_SESSION;
    for (let i = 0; i < excess; i++) {
      delete next[keys[i]];
    }
  }
  return next;
}

function replaceMessageById(
  list: AgentMessage[],
  msgId: string,
  updater: (msg: AgentMessage) => AgentMessage
): AgentMessage[] | null {
  const idx = list.findIndex((m) => m.id === msgId);
  if (idx < 0) return null;
  const prev = list[idx];
  const next = updater(prev);
  if (next === prev) return null;
  const copy = list.slice();
  copy[idx] = next;
  return copy;
}

interface ActiveTurnBatcher {
  flush: (options?: {
    syncConversation?: boolean;
    touchUpdatedAt?: boolean;
  }) => void;
  markTerminated: () => void;
}

function isTurnScopedEvent(ev: UnifiedAgentEvent): boolean {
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

const IDLE_CONVERSATION_RESET = {
  activeConversationId: null as string | null,
  messages: [] as AgentMessage[],
  sessionIdByProvider: {} as Partial<Record<AgentProviderId, string>>,
  activeTurnId: null as string | null,
  capsuleActiveTurnId: null as string | null,
  isStreaming: false,
  pendingHandoffReason: null as 'provider_switch' | 'session_expired' | null,
  turnDiffsByTurnId: {} as Record<string, FileBlockDiffs[]>,
  pendingPermissions: [] as PermissionRequestItem[],
  lastError: null as AgentErrorState | null,
};

function finalizePendingToolCalls(
  toolCalls: AgentToolCall[] | undefined,
  ok: boolean,
  fallbackSummary?: string
): AgentToolCall[] | undefined {
  if (!toolCalls || !toolCalls.some((tc) => !tc.done)) {
    return toolCalls;
  }
  return toolCalls.map((tc) =>
    tc.done
      ? tc
      : {
          ...tc,
          done: true,
          ok,
          ...(tc.summary !== undefined || fallbackSummary !== undefined
            ? { summary: tc.summary ?? fallbackSummary }
            : {}),
        }
  );
}

function buildOpenSidebarPromotionPatch(
  state: AgentState,
  explicitTurnId?: string | null
): { patch: Partial<AgentState>; convsChanged: boolean } {
  const targetTurnId = explicitTurnId ?? state.capsuleActiveTurnId;
  const promoteMessages = (list: AgentMessage[]): AgentMessage[] => {
    if (!targetTurnId) return list;
    let changed = false;
    const next = list.map((m) => {
      if (m.turnId === targetTurnId && m.surface === 'capsule') {
        changed = true;
        return { ...m, surface: 'sidebar' as const };
      }
      return m;
    });
    return changed ? next : list;
  };
  const nextMessages = promoteMessages(state.messages);
  let convsChanged = false;
  const nextConversations = targetTurnId
    ? state.conversations.map((conv) => {
        const promoted = promoteMessages(conv.messages);
        if (promoted !== conv.messages) {
          convsChanged = true;
          return { ...conv, messages: promoted };
        }
        return conv;
      })
    : state.conversations;
  const nextLastError =
    targetTurnId &&
    state.lastError?.turnId === targetTurnId &&
    state.lastError.retrySurface === 'capsule'
      ? { ...state.lastError, retrySurface: 'sidebar' as const }
      : state.lastError;
  return {
    convsChanged,
    patch: {
      assistantOpen: true,
      capsuleOpen: false,
      capsuleActiveTurnId: null,
      ...(nextMessages !== state.messages ? { messages: nextMessages } : {}),
      ...(convsChanged ? { conversations: nextConversations } : {}),
      ...(nextLastError !== state.lastError ? { lastError: nextLastError } : {}),
    },
  };
}

const activeTurnBatchers = new Map<string, ActiveTurnBatcher>();
const permissionSessionById = new Map<string, string>();
const inflightPermissionIds = new Set<string>();
let failedCancelTurnId: string | null = null;
let loadVaultSeq = 0;
let refreshProvidersSeq = 0;
let switchConvSeq = 0;

async function stopAllLiveSessions(
  activeTurnId: string | null,
  sessionIdByProvider: Partial<Record<AgentProviderId, string>>,
  clearAllPermissions = false
): Promise<void> {
  if (activeTurnId) {
    const controller = activeTurnBatchers.get(activeTurnId);
    controller?.markTerminated();
    controller?.flush({ syncConversation: true, touchUpdatedAt: true });
    try {
      await bridge.cancelAgentTurn(activeTurnId);
    } catch {
      // Ignore cancellation errors when stopping sessions.
    } finally {
      activeTurnBatchers.get(activeTurnId)?.flush({ syncConversation: true, touchUpdatedAt: true });
      activeTurnBatchers.delete(activeTurnId);
    }
  }

  const sessionIds = Object.values(sessionIdByProvider).filter((sid): sid is string => Boolean(sid));
  const stoppedSet = new Set(sessionIds);
  for (const sid of sessionIds) {
    try {
      await bridge.stopAgentSession(sid);
    } catch {
      // Ignore already-stopped session errors.
    }
  }
  if (clearAllPermissions) {
    permissionSessionById.clear();
    inflightPermissionIds.clear();
  } else if (stoppedSet.size > 0) {
    for (const [reqId, sid] of Array.from(permissionSessionById.entries())) {
      if (stoppedSet.has(sid)) {
        permissionSessionById.delete(reqId);
        inflightPermissionIds.delete(reqId);
      }
    }
  }
}

function buildConversationSnapshotFromState(
  conversations: ChatConversation[],
  activeConversationId: string | null,
  messages: AgentMessage[],
  activeProvider: AgentProviderId,
  model: string | null
): ChatConversation[] {
  if (messages.length === 0) return conversations;
  const now = Date.now();
  if (activeConversationId) {
    const idx = conversations.findIndex((c) => c.id === activeConversationId);
    if (idx >= 0) {
      const existing = conversations[idx];
      const nextConv: ChatConversation = {
        ...existing,
        title: !isPlaceholderConversationTitle(existing.title)
          ? existing.title
          : deriveConversationTitle(messages),
        updatedAt: now,
        providerId: activeProvider,
        model,
        messages: [...messages],
      };
      const next = [...conversations];
      next[idx] = nextConv;
      return next;
    }
  }
  const newConv: ChatConversation = {
    id: activeConversationId ?? generateId('conv'),
    title: deriveConversationTitle(messages),
    createdAt: now,
    updatedAt: now,
    providerId: activeProvider,
    model,
    externalSessionIds: {},
    associatedDocs: [],
    messages: [...messages],
  };
  return [newConv, ...conversations];
}

export function initAgentListeners(): () => void {
  let disposed = false;
  let unlistenFn: (() => void) | null = null;

  void bridge
    .listenTurnDiffs((payload: TurnDiffsPayload) => {
      if (disposed) return;
      if (payload.vaultRoot) {
        const activeVault = useVaultStore.getState().vaultPath;
        const loadedVault = useAgentStore.getState().loadedVaultPath;
        const payloadKey = normalizePosixPath(payload.vaultRoot);
        if (
          (!activeVault && !loadedVault) ||
          (activeVault && payloadKey !== normalizePosixPath(activeVault)) ||
          (loadedVault && payloadKey !== normalizePosixPath(loadedVault))
        ) {
          return;
        }
      }
      useAgentStore.setState((state) => ({
        turnDiffsByTurnId: setTurnDiffsWithCap(state.turnDiffsByTurnId, payload.turnId, payload.diffs),
      }));
    })
    .then((fn) => {
      if (disposed) fn();
      else unlistenFn = fn;
    })
    .catch(() => undefined);

  return () => {
    disposed = true;
    if (unlistenFn) {
      unlistenFn();
      unlistenFn = null;
    }
  };
}

export interface AgentState {
  assistantOpen: boolean;
  defaultAssistantLayout: AssistantLayoutMode;
  assistantLayout: AssistantLayoutMode;
  assistantSidebarWidth: number;
  capsuleOpen: boolean;
  capsuleActiveTurnId: string | null;
  providers: AgentProviderInfo[];
  activeProvider: AgentProviderId;
  modelByProvider: Partial<Record<AgentProviderId, string | null>>;
  permissionMode: AgentPermissionMode;
  sessionIdByProvider: Partial<Record<AgentProviderId, string>>;
  activeConversationId: string | null;
  conversations: ChatConversation[];
  loadedVaultPath: string | null;
  pendingHandoffReason: 'provider_switch' | 'session_expired' | null;
  messages: AgentMessage[];
  activeTurnId: string | null;
  isStreaming: boolean;
  contextChips: ContextChip[];
  turnDiffsByTurnId: Record<string, FileBlockDiffs[]>;
  pendingPermissions: PermissionRequestItem[];
  lastError: AgentErrorState | null;

  openAssistant: (opts?: { persist?: boolean }) => void;
  closeAssistant: (opts?: { persist?: boolean }) => void;
  toggleAssistant: () => void;
  setAssistantOpen: (open: boolean, opts?: { persist?: boolean }) => void;
  setDefaultAssistantLayout: (layout: AssistantLayoutMode) => void;
  setAssistantLayout: (layout: AssistantLayoutMode) => void;
  toggleAssistantLayout: () => void;
  setAssistantSidebarWidth: (width: number) => void;
  setCapsuleOpen: (open: boolean) => void;
  promoteCapsuleTurnToSidebar: (turnId: string | null) => void;
  refreshProviders: (options?: {
    persistPrefs?: boolean;
    preserveSelection?: boolean;
  }) => Promise<void>;
  setActiveProvider: (id: AgentProviderId) => void;
  setActiveModel: (model: string | null) => void;
  setPermissionMode: (mode: AgentPermissionMode) => void;
  invalidateProviderRuntimeSession: (providerId: AgentProviderId) => void;
  loadVaultConversations: (
    vaultPath: string,
    options?: { preserveLocalIfActive?: boolean }
  ) => Promise<void>;
  startNewConversation: () => Promise<void>;
  switchConversation: (conversationId: string) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
  clearAllVaultConversations: (vaultPath?: string) => Promise<StorageUsageInfo>;
  clearVaultSnapshotRevertState: (vaultPath?: string | null) => void;
  addContextChip: (chip: ContextChip) => void;
  removeContextChip: (id: string) => void;
  clearTransientChips: () => void;
  sendPrompt: (
    rawText: string,
    options?: SendPromptOptions
  ) => Promise<string | null>;
  cancelActiveTurn: () => Promise<void>;
  revertTurn: (turnId: string) => Promise<void>;
  respondPermission: (requestId: string, approved: boolean) => Promise<void>;
  retryLastTurn: () => Promise<void>;
  clearError: () => void;
  rejectBlock: (
    turnId: string,
    path: string,
    blockIndex: number,
    blockId?: string
  ) => Promise<void>;
  acceptBlock: (
    turnId: string,
    path: string,
    blockIndex: number,
    blockId?: string
  ) => Promise<void>;
  acceptAllDiffs: (turnId: string) => Promise<void>;
  remapDocumentPaths: (fromPath: string, toPath: string) => void;
}

export const useAgentStore = create<AgentState>((set, get) => {
  const getTargetVaultPath = (state: Pick<AgentState, 'loadedVaultPath'> = get()): string =>
    state.loadedVaultPath || useVaultStore.getState().vaultPath;

  const ensureVaultConversationsLoaded = () => {
    const vaultPath = useVaultStore.getState().vaultPath;
    if (vaultPath && get().loadedVaultPath !== vaultPath) {
      void get().loadVaultConversations(vaultPath, { preserveLocalIfActive: true });
    }
  };

  let providersProbeInFlight = false;
  const ensureProvidersLoaded = () => {
    if (providersProbeInFlight || get().providers.length > 0) return;
    providersProbeInFlight = true;
    void get()
      .refreshProviders()
      .catch(() => {})
      .finally(() => {
        providersProbeInFlight = false;
      });
  };

  const createVaultOriginGuard = (explicitVaultPath?: string | null) => {
    const vaultPath = explicitVaultPath ?? getTargetVaultPath();
    const vaultKey = vaultPath ? normalizePosixPath(vaultPath) : '';
    const isSameOrigin = (state: Pick<AgentState, 'loadedVaultPath'> = get()): boolean =>
      isSameVaultAsOrigin(vaultKey, state.loadedVaultPath, useVaultStore.getState().vaultPath);
    const setIfSameOrigin = (updater: (state: AgentState) => Partial<AgentState>) => {
      set((state) => (isSameOrigin(state) ? updater(state) : {}));
    };
    const setRecoverableError = (err: unknown, opts?: { prefix?: string; turnId?: string }) => {
      if (!isSameOrigin()) return;
      const detail = formatAgentError(err);
      set({
        lastError: {
          message: opts?.prefix ? `${opts.prefix}${detail}` : detail,
          recoverable: true,
          ...(opts?.turnId ? { turnId: opts.turnId } : {}),
        },
      });
    };
    return { vaultPath, vaultKey, isSameOrigin, setIfSameOrigin, setRecoverableError };
  };

  const savePrefsPreservingOpen = (state: AgentState, patch?: Partial<SaveAgentPrefsInput>) => {
    savePrefsFromState(state, {
      assistantOpen: persistedAssistantOpen ?? state.assistantOpen,
      ...patch,
    });
  };

  const stopProviderSession = (
    providerId: AgentProviderId,
    state: AgentState,
    targetVaultPath: string
  ): Partial<Record<AgentProviderId, string>> => {
    const oldSessionId = state.sessionIdByProvider[providerId];
    if (oldSessionId) {
      void bridge.stopAgentSession(oldSessionId).catch(() => {});
    }
    bridge.invalidateCachedAgentSessions({
      providerId,
      ...(targetVaultPath ? { vaultPath: targetVaultPath } : {}),
      ...(state.activeConversationId ? { conversationKey: state.activeConversationId } : {}),
    });
    return omitRecordKey(state.sessionIdByProvider, providerId);
  };

  const resolveBlockDiffTarget = (
    state: AgentState,
    turnId: string,
    path: string,
    blockIndex: number,
    vaultRoot: string,
    explicitBlockId?: string
  ) => {
    const fileDiff = state.turnDiffsByTurnId[turnId]?.find((d) =>
      matchesFilePath(d.path, d.relPath, path, vaultRoot)
    );
    const matchedBlock =
      (explicitBlockId ? fileDiff?.diffs.find((b) => b.blockId === explicitBlockId) : undefined) ??
      fileDiff?.diffs[blockIndex];
    const resolvedBlockIndex =
      matchedBlock && fileDiff ? fileDiff.diffs.indexOf(matchedBlock) : blockIndex;
    const resolvedBlockId = matchedBlock?.blockId ?? explicitBlockId;
    return { fileDiff, matchedBlock, resolvedBlockId, resolvedBlockIndex };
  };

  const findTabExpectedSha256 = (
    targetPath: string,
    targetRelPath: string,
    vaultRoot: string
  ): string | undefined => {
    const vaultState = useVaultStore.getState();
    if (vaultState.activePath && matchesFilePath(targetPath, targetRelPath, vaultState.activePath, vaultRoot)) {
      return vaultState.sha256 || undefined;
    }
    for (const [tabPath, tab] of Object.entries(vaultState.tabDocs)) {
      if (tab.loaded && matchesFilePath(targetPath, targetRelPath, tabPath, vaultRoot)) {
        return tab.sha256 || undefined;
      }
    }
    return undefined;
  };

  const hydrateConversationTurnDiffs = (
    vaultPath: string,
    conv: ChatConversation | null
  ): void => {
    if (!vaultPath || !conv || typeof bridge.computeTurnDiffs !== 'function') return;
    const normVaultKey = normalizePosixPath(vaultPath);
    const existingDiffs = get().turnDiffsByTurnId;
    const seenTurnIds = new Set<string>();
    const candidates: Array<{ turnId: string; convId: string }> = [];
    for (const msg of conv.messages) {
      if (
        msg.role === 'assistant' &&
        msg.canRevert === true &&
        !msg.reverted &&
        msg.turnId &&
        !(msg.turnId in existingDiffs) &&
        !seenTurnIds.has(msg.turnId)
      ) {
        seenTurnIds.add(msg.turnId);
        candidates.push({ turnId: msg.turnId, convId: conv.id });
      }
    }
    if (candidates.length === 0) return;

    const isSameLoadedVault = (state: Pick<AgentState, 'loadedVaultPath'>): boolean =>
      Boolean(state.loadedVaultPath) && normalizePosixPath(state.loadedVaultPath!) === normVaultKey;

    void (async () => {
      for (const { turnId, convId } of candidates) {
        const before = get();
        if (!isSameLoadedVault(before)) return;
        if (turnId in before.turnDiffsByTurnId) continue;
        try {
          const computed = await bridge.computeTurnDiffs(turnId);
          const live = get();
          if (!isSameLoadedVault(live)) return;
          if (Array.isArray(computed)) {
            const nonEmpty = computed.filter((fd) => fd.diffs.length > 0);
            if (nonEmpty.length > 0) {
              set((state) => {
                if (!isSameLoadedVault(state) || state.activeConversationId !== convId) {
                  return {};
                }
                return {
                  turnDiffsByTurnId: setTurnDiffsWithCap(state.turnDiffsByTurnId, turnId, nonEmpty),
                };
              });
            }
          }
        } catch (err) {
          if (!isSnapshotNotFoundError(err)) continue;
          set((state) => {
            if (!isSameLoadedVault(state)) return {};
            const flipMsg = (list: AgentMessage[]): AgentMessage[] => {
              let changed = false;
              const next = list.map((m) => {
                if (m.role === 'assistant' && m.turnId === turnId && m.canRevert) {
                  changed = true;
                  return { ...m, canRevert: false };
                }
                return m;
              });
              return changed ? next : list;
            };
            const nextConversations = mapConversationById(state.conversations, convId, (c) => {
              const updated = flipMsg(c.messages);
              return updated === c.messages ? c : { ...c, messages: updated };
            });
            const nextMessages =
              state.activeConversationId === convId ? flipMsg(state.messages) : state.messages;
            if (nextConversations === state.conversations && nextMessages === state.messages) {
              return {};
            }
            return {
              ...(nextConversations !== state.conversations
                ? { conversations: nextConversations }
                : {}),
              ...(nextMessages !== state.messages ? { messages: nextMessages } : {}),
            };
          });
        }
      }
    })();
  };

  return {
  ...IDLE_CONVERSATION_RESET,
  assistantOpen: initialPrefs.assistantOpen,
  defaultAssistantLayout: initialPrefs.defaultAssistantLayout,
  assistantLayout: initialPrefs.assistantLayout,
  assistantSidebarWidth: initialPrefs.assistantSidebarWidth,
  capsuleOpen: false,
  providers: [],
  activeProvider: initialPrefs.activeProvider,
  modelByProvider: initialPrefs.modelByProvider,
  permissionMode: initialPrefs.permissionMode,
  conversations: [],
  loadedVaultPath: null,
  contextChips: [],

  openAssistant: (opts?: { persist?: boolean }) => {
    set((state) => buildOpenSidebarPromotionPatch(state).patch);
    if (opts?.persist !== false) savePrefsFromState(get(), { assistantOpen: true });
    ensureVaultConversationsLoaded();
    ensureProvidersLoaded();
  },
  closeAssistant: (opts?: { persist?: boolean }) => {
    set({ assistantOpen: false });
    if (opts?.persist !== false) savePrefsFromState(get(), { assistantOpen: false });
  },
  toggleAssistant: () => (get().assistantOpen ? get().closeAssistant() : get().openAssistant()),
  setAssistantOpen: (open: boolean, opts?: { persist?: boolean }) =>
    open ? get().openAssistant(opts) : get().closeAssistant(opts),
  setDefaultAssistantLayout: (layout: AssistantLayoutMode) => {
    if (!isValidAssistantLayout(layout)) return;
    set({ defaultAssistantLayout: layout, assistantLayout: layout });
    savePrefsFromState(get());
  },
  setAssistantLayout: (layout: AssistantLayoutMode) => {
    if (!isValidAssistantLayout(layout)) return;
    set({ assistantLayout: layout });
  },
  toggleAssistantLayout: () => {
    const prev = get();
    const nextLayout: AssistantLayoutMode = prev.assistantLayout === 'sidebar' ? 'floating' : 'sidebar';
    set({ assistantLayout: nextLayout, ...(prev.assistantOpen ? { assistantOpen: true } : {}) });
  },
  setAssistantSidebarWidth: (width: number) => {
    set({ assistantSidebarWidth: clampAssistantSidebarWidth(width) });
    savePrefsPreservingOpen(get());
  },
  setCapsuleOpen: (open: boolean) => {
    set(open ? { capsuleOpen: true, assistantOpen: false } : { capsuleOpen: false, capsuleActiveTurnId: null });
    if (open) {
      ensureVaultConversationsLoaded();
      ensureProvidersLoaded();
    }
  },
  promoteCapsuleTurnToSidebar: (turnId: string | null) => {
    let convsUpdated = false;
    set((state) => {
      const res = buildOpenSidebarPromotionPatch(state, turnId);
      convsUpdated = res.convsChanged;
      return res.patch;
    });
    const state = get();
    const targetVaultPath = getTargetVaultPath(state);
    if (convsUpdated && targetVaultPath && state.activeConversationId) {
      persistConversationsToDisk(targetVaultPath, state.activeConversationId, state.conversations, state.activeConversationId);
    }
    ensureVaultConversationsLoaded();
    ensureProvidersLoaded();
  },

  refreshProviders: async (options?: {
    persistPrefs?: boolean;
    preserveSelection?: boolean;
  }) => {
    const seq = ++refreshProvidersSeq;
    let providers: AgentProviderInfo[];
    try {
      providers = await bridge.detectAgents();
    } catch {
      return;
    }
    if (seq !== refreshProvidersSeq || !Array.isArray(providers)) return;
    set((state) => {
      let nextProvider = state.activeProvider;
      const shouldPreserve = options?.preserveSelection ?? hasPersistedExplicitProvider();
      if (!state.isStreaming) {
        const isKnownSelection = parseKnownProviderId(state.activeProvider) !== null;
        if (!(shouldPreserve && isKnownSelection)) {
          const current = providers.find((p) => p.id === state.activeProvider);
          if (!current || !current.available) {
            const firstAvailable = providers.find((p) => p.available);
            if (firstAvailable) nextProvider = firstAvailable.id;
            else if (providers.some((p) => p.id === 'builtin')) nextProvider = 'builtin';
            else if (!current && providers[0]) nextProvider = providers[0].id;
            else nextProvider = 'builtin';
          }
        }
      }
      if (options?.persistPrefs === true && nextProvider !== state.activeProvider) {
        savePrefsFromState(state, { providerId: nextProvider });
      }
      return { providers, activeProvider: nextProvider };
    });
  },

  loadVaultConversations: async (
    vaultPath: string,
    options?: { preserveLocalIfActive?: boolean }
  ) => {
    if (!vaultPath) return;
    const seq = ++loadVaultSeq;
    const normVaultPath = normalizePosixPath(vaultPath);
    const {
      loadedVaultPath: prevLoadedVaultPath,
      activeTurnId,
      sessionIdByProvider,
      conversations: initialConversations,
      messages: initialMessages,
      isStreaming: initialStreaming,
    } = get();
    const normPrevVaultPath = prevLoadedVaultPath ? normalizePosixPath(prevLoadedVaultPath) : null;

    const preserveLocal = Boolean(
      options?.preserveLocalIfActive && (normPrevVaultPath === null || normPrevVaultPath === normVaultPath)
    );
    const hasInitialLocalActivity =
      preserveLocal &&
      (initialConversations.length > 0 || initialMessages.length > 0 || activeTurnId !== null || initialStreaming);

    if (!hasInitialLocalActivity) {
      const switchingVault = normPrevVaultPath !== null && normPrevVaultPath !== normVaultPath;
      await stopAllLiveSessions(activeTurnId, sessionIdByProvider, switchingVault);
      if (seq !== loadVaultSeq) return;

      if (prevLoadedVaultPath) {
        if (switchingVault) {
          bridge.invalidateCachedAgentSessions({ vaultPath: prevLoadedVaultPath });
        }
        if (activeTurnId) {
          const current = get();
          if (current.activeConversationId) {
            const finalizedConvs = mapConversationById(current.conversations, current.activeConversationId, (c) => ({
              ...c,
              updatedAt: Date.now(),
              messages: c.messages.map((m) =>
                m.turnId === activeTurnId && m.role === 'assistant'
                  ? finalizeAssistantMessage(m, 'cancelled', t('已停止', 'Stopped'), true)
                  : m
              ),
            }));
            persistConversationsToDisk(prevLoadedVaultPath, current.activeConversationId, finalizedConvs, current.activeConversationId);
          }
        }
        await flushPendingVaultPersist(prevLoadedVaultPath);
        if (seq !== loadVaultSeq) return;
      }
    }

    void bridge.pruneVaultSnapshots(vaultPath).catch(() => {});

    let storeData;
    try {
      storeData = await bridge.loadVaultChatSessions(vaultPath);
    } catch {
      storeData = { version: 1, vaultPath, activeSessionId: null, sessions: [] };
    }
    if (seq !== loadVaultSeq) return;

    const liveState = get();
    const { providers, modelByProvider, contextChips } = liveState;
    const diskConversations = (storeData.sessions ?? []).map((s) => toChatConversation(s, providers));

    const liveLoadedNorm = liveState.loadedVaultPath ? normalizePosixPath(liveState.loadedVaultPath) : null;
    const hasLiveLocalActivity =
      preserveLocal &&
      (liveLoadedNorm === null || liveLoadedNorm === normVaultPath) &&
      (liveState.conversations.length > 0 ||
        liveState.messages.length > 0 ||
        liveState.activeTurnId !== null ||
        liveState.isStreaming);

    if (hasLiveLocalActivity) {
      const localIds = new Set(liveState.conversations.map((c) => c.id));
      set({
        loadedVaultPath: vaultPath,
        conversations: [...liveState.conversations, ...diskConversations.filter((c) => !localIds.has(c.id))],
      });
      return;
    }

    const conversations = diskConversations;
    const activeConv = storeData.activeSessionId
      ? (conversations.find((c) => c.id === storeData.activeSessionId) ?? conversations[0] ?? null)
      : null;

    const vaultState = useVaultStore.getState();
    const targetActivePath =
      vaultState.vaultPath && normalizePosixPath(vaultState.vaultPath) === normVaultPath
        ? vaultState.activePath
        : null;
    const dropTransient = normPrevVaultPath !== null && normPrevVaultPath !== normVaultPath;
    const nextContextChips = syncActiveDocContextChips(contextChips, targetActivePath, dropTransient);

    if (activeConv) {
      const effectiveActiveProvider = resolveEffectiveActiveProvider(
        liveState.activeProvider,
        providers
      );
      const nextModelByProvider: Partial<Record<AgentProviderId, string | null>> = {
        ...modelByProvider,
        [activeConv.providerId]: sanitizeModelForProvider(
          activeConv.providerId,
          activeConv.model,
          providers
        ),
      };
      set({
        ...IDLE_CONVERSATION_RESET,
        loadedVaultPath: vaultPath,
        conversations,
        activeConversationId: activeConv.id,
        messages: [...activeConv.messages],
        activeProvider: effectiveActiveProvider,
        modelByProvider: nextModelByProvider,
        pendingHandoffReason:
          activeConv.messages.length > 0 && activeConv.providerId !== effectiveActiveProvider
            ? 'provider_switch'
            : null,
        contextChips: nextContextChips,
      });
      hydrateConversationTurnDiffs(vaultPath, activeConv);
    } else {
      set({
        ...IDLE_CONVERSATION_RESET,
        loadedVaultPath: vaultPath,
        conversations,
        contextChips: nextContextChips,
      });
    }
  },

  startNewConversation: async () => {
    const initial = get();
    if (initial.isStreaming) return;
    if (initial.activeTurnId) {
      activeTurnBatchers.get(initial.activeTurnId)?.flush({ syncConversation: true, touchUpdatedAt: true });
    }

    const origin = createVaultOriginGuard();
    await stopAllLiveSessions(initial.activeTurnId, initial.sessionIdByProvider);

    const live = get();
    if (live.isStreaming || !origin.isSameOrigin(live) || live.activeConversationId !== initial.activeConversationId) {
      return;
    }

    const targetVaultPath = getTargetVaultPath(live);
    if (live.activeConversationId) {
      bridge.invalidateCachedAgentSessions({
        conversationKey: live.activeConversationId,
        ...(targetVaultPath ? { vaultPath: targetVaultPath } : {}),
      });
    }

    let persistedConversations: ChatConversation[] = live.conversations;
    let changedSessionId: string | null = null;

    set((state) => {
      const currentModel = state.modelByProvider[state.activeProvider] ?? null;
      const nextConversations =
        state.messages.length > 0
          ? buildConversationSnapshotFromState(
              state.conversations,
              state.activeConversationId,
              state.messages,
              state.activeProvider,
              currentModel
            )
          : state.conversations;
      persistedConversations = nextConversations;
      changedSessionId =
        state.messages.length > 0 ? (state.activeConversationId ?? nextConversations[0]?.id ?? null) : null;
      return {
        ...IDLE_CONVERSATION_RESET,
        conversations: nextConversations,
        contextChips: keepActiveDocChips(state.contextChips),
      };
    });

    if (targetVaultPath) {
      persistConversationsToDisk(targetVaultPath, null, persistedConversations, changedSessionId);
    }
  },

  switchConversation: async (conversationId: string) => {
    const initial = get();
    if (initial.isStreaming || conversationId === initial.activeConversationId) return;
    if (!initial.conversations.some((c) => c.id === conversationId)) return;

    const seq = ++switchConvSeq;
    const origin = createVaultOriginGuard();
    await stopAllLiveSessions(initial.activeTurnId, initial.sessionIdByProvider);

    const live = get();
    if (seq !== switchConvSeq || live.isStreaming || !origin.isSameOrigin(live)) return;
    const target = live.conversations.find((c) => c.id === conversationId);
    if (!target) return;

    const targetVaultPath = getTargetVaultPath(live);
    if (targetVaultPath) {
      persistConversationsToDisk(targetVaultPath, target.id, live.conversations, target.id);
    }

    let activatedConv: ChatConversation | null = null;
    set((state) => {
      const liveTarget = state.conversations.find((c) => c.id === conversationId);
      if (!liveTarget) return {};
      activatedConv = liveTarget;
      const effectiveActiveProvider = resolveEffectiveActiveProvider(
        state.activeProvider,
        state.providers
      );
      const nextModelByProvider: Partial<Record<AgentProviderId, string | null>> = {
        ...state.modelByProvider,
        [liveTarget.providerId]: sanitizeModelForProvider(
          liveTarget.providerId,
          liveTarget.model,
          state.providers
        ),
      };
      return {
        ...IDLE_CONVERSATION_RESET,
        activeConversationId: liveTarget.id,
        messages: [...liveTarget.messages],
        activeProvider: effectiveActiveProvider,
        modelByProvider: nextModelByProvider,
        pendingHandoffReason:
          liveTarget.messages.length > 0 && liveTarget.providerId !== effectiveActiveProvider
            ? 'provider_switch'
            : null,
        contextChips: keepActiveDocChips(state.contextChips),
      };
    });
    if (activatedConv && targetVaultPath) {
      hydrateConversationTurnDiffs(targetVaultPath, activatedConv);
    }
  },

  deleteConversation: async (conversationId: string) => {
    const initial = get();
    if (initial.isStreaming || !initial.conversations.some((c) => c.id === conversationId)) return;

    const origin = createVaultOriginGuard();
    if (initial.activeConversationId === conversationId) {
      await stopAllLiveSessions(initial.activeTurnId, initial.sessionIdByProvider);
    }

    const live = get();
    if (live.isStreaming || !origin.isSameOrigin(live) || !live.conversations.some((c) => c.id === conversationId)) {
      return;
    }

    const targetVaultPath = getTargetVaultPath(live);
    bridge.invalidateCachedAgentSessions({
      conversationKey: conversationId,
      ...(targetVaultPath ? { vaultPath: targetVaultPath } : {}),
    });

    let persistedConversations: ChatConversation[] = live.conversations;
    let persistedActiveId: string | null = live.activeConversationId;

    set((state) => {
      const nextConversations = state.conversations.filter((c) => c.id !== conversationId);
      const isDeletingActive = state.activeConversationId === conversationId;
      persistedConversations = nextConversations;
      persistedActiveId = isDeletingActive ? null : state.activeConversationId;
      return isDeletingActive
        ? { ...IDLE_CONVERSATION_RESET, conversations: nextConversations, contextChips: keepActiveDocChips(state.contextChips) }
        : { conversations: nextConversations };
    });

    if (targetVaultPath) {
      persistConversationsToDisk(targetVaultPath, persistedActiveId, persistedConversations);
    }
  },

  clearAllVaultConversations: async (vaultPath?: string) => {
    const { loadedVaultPath, activeTurnId, sessionIdByProvider } = get();
    const targetVaultPath = vaultPath ?? getTargetVaultPath();
    const affectsLoadedVault =
      !targetVaultPath || !loadedVaultPath || normalizePosixPath(targetVaultPath) === normalizePosixPath(loadedVaultPath);

    if (affectsLoadedVault) {
      loadVaultSeq += 1;
      await stopAllLiveSessions(activeTurnId, sessionIdByProvider, true);
      bridge.invalidateCachedAgentSessions(targetVaultPath ? { vaultPath: targetVaultPath } : undefined);
    }

    let usage!: StorageUsageInfo;
    if (targetVaultPath) {
      const key = normalizePosixPath(targetVaultPath);
      cancelPendingVaultPersist(key);
      vaultPersistGenerations.set(key, (vaultPersistGenerations.get(key) ?? 0) + 1);
      await enqueueVaultPersistTask(targetVaultPath, async () => {
        usage = await bridge.clearChatHistoryStorage(targetVaultPath);
      });
    } else {
      for (const key of Array.from(pendingVaultPersists.keys())) cancelPendingVaultPersist(key);
      for (const [key, gen] of vaultPersistGenerations.entries()) vaultPersistGenerations.set(key, gen + 1);
      await Promise.allSettled(Array.from(vaultPersistChains.values()));
      usage = await bridge.clearChatHistoryStorage(null);
    }

    const liveLoadedVault = get().loadedVaultPath;
    if (!targetVaultPath || !liveLoadedVault || normalizePosixPath(targetVaultPath) === normalizePosixPath(liveLoadedVault)) {
      set({ ...IDLE_CONVERSATION_RESET, conversations: [] });
    }
    return usage;
  },

  clearVaultSnapshotRevertState: (vaultPath?: string | null) => {
    const state = get();
    const targetVaultPath = vaultPath ?? getTargetVaultPath(state);
    const liveLoadedVault = state.loadedVaultPath;
    const affectsLoadedVault =
      !targetVaultPath ||
      !liveLoadedVault ||
      normalizePosixPath(targetVaultPath) === normalizePosixPath(liveLoadedVault);
    if (!affectsLoadedVault) return;

    const clearRevertFlag = (list: AgentMessage[]): AgentMessage[] => {
      let changed = false;
      const next = list.map((msg) => {
        if (msg.role === 'assistant' && msg.canRevert) {
          changed = true;
          return { ...msg, canRevert: false };
        }
        return msg;
      });
      return changed ? next : list;
    };

    const nextMessages = clearRevertFlag(state.messages);
    let convsChanged = false;
    const nextConversations = state.conversations.map((conv) => {
      const updatedMsgs = clearRevertFlag(conv.messages);
      if (updatedMsgs === conv.messages) return conv;
      convsChanged = true;
      return { ...conv, messages: updatedMsgs };
    });

    const hasDiffs = Object.keys(state.turnDiffsByTurnId).length > 0;
    if (!hasDiffs && nextMessages === state.messages && !convsChanged) {
      return;
    }

    set({
      turnDiffsByTurnId: {},
      ...(nextMessages !== state.messages ? { messages: nextMessages } : {}),
      ...(convsChanged ? { conversations: nextConversations } : {}),
    });

    const persistVaultPath = liveLoadedVault || targetVaultPath;
    if (convsChanged && persistVaultPath) {
      persistConversationsToDisk(persistVaultPath, state.activeConversationId, nextConversations);
    }
  },

  setActiveProvider: (id: AgentProviderId) => {
    const pre = get();
    if (pre.isStreaming || id === pre.activeProvider) return;
    if (pre.activeTurnId) activeTurnBatchers.get(pre.activeTurnId)?.flush();
    const state = get();
    const targetVaultPath = getTargetVaultPath(state);
    const nextSessions = stopProviderSession(state.activeProvider, state, targetVaultPath);

    savePrefsFromState(state, { providerId: id });
    const nextProviderModel = state.modelByProvider[id] ?? null;
    const hasMessages = state.messages.length > 0;
    const nextMessages = hasMessages
      ? [
          ...state.messages,
          createSystemNoticeMessage(
            'provider_switch',
            t(
              '已切换至 {provider} · 已携带前文上下文续聊',
              'Switched to {provider} · continuing with prior context',
              { provider: getProviderDisplayLabel(id, state.providers) }
            )
          ),
        ]
      : state.messages;
    const nextConversations = mapConversationById(state.conversations, state.activeConversationId, (conv) => ({
      ...conv,
      providerId: id,
      model: nextProviderModel,
      updatedAt: Date.now(),
      ...(hasMessages ? { messages: nextMessages } : {}),
    }));

    set({
      activeProvider: id,
      sessionIdByProvider: nextSessions,
      conversations: nextConversations,
      ...(hasMessages ? { messages: nextMessages, pendingHandoffReason: 'provider_switch' as const } : {}),
    });

    if (hasMessages && targetVaultPath && state.activeConversationId) {
      persistConversationsToDisk(targetVaultPath, state.activeConversationId, nextConversations, state.activeConversationId);
    }
  },

  setActiveModel: (model: string | null) => {
    const pre = get();
    if (pre.isStreaming) return;
    const sanitized = sanitizeModelForProvider(pre.activeProvider, model, pre.providers);
    if ((pre.modelByProvider[pre.activeProvider] ?? null) === sanitized) return;
    if (pre.activeTurnId) activeTurnBatchers.get(pre.activeTurnId)?.flush();
    const state = get();
    const { activeProvider, providers, messages, activeConversationId } = state;

    const targetVaultPath = getTargetVaultPath(state);
    const nextModelMap: Partial<Record<AgentProviderId, string | null>> = {
      ...state.modelByProvider,
      [activeProvider]: sanitized,
    };
    savePrefsFromState(state, { modelByProvider: nextModelMap });

    // Always stop/invalidate old live session + tauriSessions cache on model change
    // so the next turn launches cleanly with the newly selected model.
    const nextSessions = stopProviderSession(activeProvider, state, targetVaultPath);

    const hasMessages = messages.length > 0;
    const supportsSwitch = hasMessages && supportsInPlaceModelSwitch(activeProvider, providers);
    // Tivano binds external sessions to the launched model (docs/TIVANO_BRIDGE.md); clear it on model change.
    const dropExternalSession = !hasMessages || !supportsSwitch || activeProvider === 'tivano';
    const modelLabel = getModelDisplayLabel(activeProvider, sanitized, providers);
    const nextMessages = hasMessages
      ? [
          ...messages,
          createSystemNoticeMessage(
            'model_switch',
            !dropExternalSession
              ? t(
                  '已切换为 {model}，继续当前对话',
                  'Switched to {model}, continuing current chat',
                  { model: modelLabel }
                )
              : t(
                  '已切换为 {model} · 下轮将携带前文上下文续聊',
                  'Switched to {model} · next turn will continue with prior context',
                  { model: modelLabel }
                )
          ),
        ]
      : messages;

    const nextConversations = mapConversationById(state.conversations, activeConversationId, (conv) => ({
      ...conv,
      model: sanitized,
      updatedAt: Date.now(),
      ...(dropExternalSession ? { externalSessionIds: omitRecordKey(conv.externalSessionIds, activeProvider) } : {}),
      ...(hasMessages ? { messages: nextMessages } : {}),
    }));

    set({
      modelByProvider: nextModelMap,
      sessionIdByProvider: nextSessions,
      conversations: nextConversations,
      ...(hasMessages ? { messages: nextMessages } : {}),
      ...(hasMessages && dropExternalSession ? { pendingHandoffReason: 'provider_switch' as const } : {}),
    });

    if (hasMessages && targetVaultPath && activeConversationId) {
      persistConversationsToDisk(targetVaultPath, activeConversationId, nextConversations, activeConversationId);
    }
  },

  setPermissionMode: (mode: AgentPermissionMode) => {
    const pre = get();
    if (pre.isStreaming || !isValidPermissionMode(mode) || mode === pre.permissionMode) return;
    if (pre.activeTurnId) activeTurnBatchers.get(pre.activeTurnId)?.flush();

    const state = get();
    const { activeProvider, providers, sessionIdByProvider, messages, activeConversationId, conversations } = state;
    const targetVaultPath = getTargetVaultPath(state);
    savePrefsFromState(state, { permissionMode: mode });

    for (const sid of Object.values(sessionIdByProvider)) {
      if (sid) void bridge.stopAgentSession(sid).catch(() => {});
    }
    bridge.invalidateCachedAgentSessions(targetVaultPath ? { vaultPath: targetVaultPath } : undefined);

    const changedConvIds: string[] = [];
    const nextConversations = conversations.map((conv) => {
      let extChanged = false;
      const nextExt = { ...conv.externalSessionIds };
      for (const pid of ALL_PROVIDER_IDS) {
        if (pid in nextExt && !canProviderSwitchPermissionInPlace(pid, providers)) {
          delete nextExt[pid];
          extChanged = true;
        }
      }
      if (!extChanged && conv.permissionMode === mode) return conv;
      changedConvIds.push(conv.id);
      return {
        ...conv,
        externalSessionIds: extChanged ? nextExt : conv.externalSessionIds,
        permissionMode: mode,
        ...(extChanged ? { updatedAt: Date.now() } : {}),
      };
    });

    const needsHandoff = messages.length > 0 && !canProviderSwitchPermissionInPlace(activeProvider, providers);
    set({
      permissionMode: mode,
      sessionIdByProvider: {},
      ...(changedConvIds.length > 0 ? { conversations: nextConversations } : {}),
      ...(needsHandoff ? { pendingHandoffReason: 'provider_switch' as const } : {}),
    });

    if (changedConvIds.length > 0 && targetVaultPath) {
      persistConversationsToDisk(
        targetVaultPath,
        activeConversationId,
        nextConversations,
        changedConvIds.length === 1 ? changedConvIds[0] : undefined
      );
    }
  },

  invalidateProviderRuntimeSession: (providerId: AgentProviderId) => {
    const state = get();
    const targetVaultPath = getTargetVaultPath(state);
    const oldSessionId = state.sessionIdByProvider[providerId];
    if (oldSessionId) {
      void bridge.stopAgentSession(oldSessionId).catch(() => {});
    }
    bridge.invalidateCachedAgentSessions({ providerId });

    const nextSessions = omitRecordKey(state.sessionIdByProvider, providerId);
    const changedConvIds: string[] = [];
    const nextConversations = state.conversations.map((conv) => {
      if (!(providerId in conv.externalSessionIds)) return conv;
      changedConvIds.push(conv.id);
      return {
        ...conv,
        externalSessionIds: omitRecordKey(conv.externalSessionIds, providerId),
        updatedAt: Date.now(),
      };
    });

    const needsHandoff = state.activeProvider === providerId && state.messages.length > 0;
    set({
      sessionIdByProvider: nextSessions,
      ...(changedConvIds.length > 0 ? { conversations: nextConversations } : {}),
      ...(needsHandoff ? { pendingHandoffReason: 'provider_switch' as const } : {}),
    });

    if (changedConvIds.length > 0 && targetVaultPath) {
      persistConversationsToDisk(
        targetVaultPath,
        state.activeConversationId,
        nextConversations,
        changedConvIds.length === 1 ? changedConvIds[0] : undefined
      );
    }
  },

  addContextChip: (chip: ContextChip) =>
    set((state) => {
      const idx = state.contextChips.findIndex((c) => c.id === chip.id);
      if (idx >= 0) {
        const next = [...state.contextChips];
        next[idx] = chip;
        return { contextChips: next };
      }
      return { contextChips: [...state.contextChips, chip] };
    }),

  removeContextChip: (id: string) =>
    set((state) => ({ contextChips: state.contextChips.filter((c) => c.id !== id) })),

  clearTransientChips: () =>
    set((state) => ({ contextChips: keepActiveDocChips(state.contextChips) })),

  sendPrompt: async (
    rawText: string,
    options?: SendPromptOptions
  ): Promise<string | null> => {
    const trimmed = rawText.trim();
    if (!trimmed || get().isStreaming) return null;

    const surface: AgentSurface = options?.surface === 'capsule' ? 'capsule' : 'sidebar';
    const turnId = generateId('turn');
    const hasOverrideChips = options?.overrideChips !== undefined;

    // Capture origin vault path and session identity up front so late async
    // results are dropped if either changes mid-flight.
    const initialAgentState = get();
    const origin = createVaultOriginGuard();
    const originVaultPath = origin.vaultPath;
    const originProvider = initialAgentState.activeProvider;
    const originConversationId = initialAgentState.activeConversationId;
    let expectedSessionId: string | undefined = initialAgentState.sessionIdByProvider[originProvider];

    const isSamePreCommitContext = (): boolean => {
      const live = get();
      return (
        live.activeTurnId === turnId &&
        origin.isSameOrigin(live) &&
        live.activeProvider === originProvider &&
        live.activeConversationId === originConversationId &&
        live.sessionIdByProvider[originProvider] === expectedSessionId
      );
    };

    const buildRetryError = (message: string, recoverable: boolean): AgentErrorState => ({
      message,
      recoverable,
      turnId,
      retryPrompt: trimmed,
      ...(hasOverrideChips ? { retryChips: [...(options?.overrideChips ?? [])] } : {}),
      retrySurface: surface,
    });

    const settlePreHandoffTurn = () => {
      set((state) => {
        const patch: Partial<AgentState> = {};
        if (state.activeTurnId === turnId) {
          patch.activeTurnId = null;
          patch.isStreaming = false;
        }
        if (state.capsuleActiveTurnId === turnId) patch.capsuleActiveTurnId = null;
        return patch;
      });
    };

    // Synchronously lock streaming state and bind/clear capsuleActiveTurnId on mint.
    set({
      activeTurnId: turnId,
      isStreaming: true,
      lastError: null,
      capsuleActiveTurnId: surface === 'capsule' ? turnId : null,
    });

    let turnHandedOff = false;
    try {
      // Flush mounted editor buffers and dirty open tabs to disk before snapshotting/sending.
      try {
        await useVaultStore.getState().flushDirtyBeforeAiTurn();
      } catch (err) {
        if (!isSamePreCommitContext()) return null;
        set({
          lastError: buildRetryError(
            formatAgentError(err) ||
              t(
                '保存未保存的文档更改失败，已取消发送',
                'Failed to save unsaved document changes; send cancelled'
              ),
            true
          ),
        });
        return null;
      }

      if (!isSamePreCommitContext()) return null;

      const { activePath } = useVaultStore.getState();
      const {
        activeProvider,
        providers,
        modelByProvider,
        permissionMode: rawPermissionMode,
        sessionIdByProvider,
        contextChips,
        activeConversationId,
        conversations,
        messages: priorMessages,
        loadedVaultPath,
        pendingHandoffReason,
      } = get();
      const activePermissionMode: AgentPermissionMode = supportsProviderFullAccess(activeProvider, providers)
        ? rawPermissionMode
        : 'vault_only';
      const targetVaultPath = originVaultPath;
      const activeModel = modelByProvider[activeProvider] ?? null;

      const effectiveChips: ContextChip[] = hasOverrideChips
        ? (() => {
            const override = options?.overrideChips ?? [];
            const activeDocChip = contextChips.find((c) => c.kind === 'active_doc');
            const includeActiveDoc =
              activeDocChip !== undefined &&
              !override.some((c) => c.kind === 'active_doc' || c.id === activeDocChip.id);
            return includeActiveDoc ? [activeDocChip, ...override] : [...override];
          })()
        : contextChips;

      const effectiveActivePath = effectiveChips.some((c) => c.kind === 'active_doc') ? activePath : null;

      if (!bridge.isTauriRuntime() || isDemoVaultPath(targetVaultPath)) {
        const snapshotPaths = new Set<string>();
        if (activePath) snapshotPaths.add(activePath);
        for (const chip of effectiveChips) {
          if (chip.path) snapshotPaths.add(chip.path);
        }
        try {
          await bridge.captureTurnSnapshot(turnId, Array.from(snapshotPaths));
        } catch (err) {
          if (isSamePreCommitContext()) {
            set({
              lastError: buildRetryError(
                formatAgentError(err) ||
                  t('创建快照失败，已取消发送', 'Failed to capture snapshot; send cancelled'),
                true
              ),
            });
          }
          return null;
        }
        if (!isSamePreCommitContext()) return null;
      }

      const existingConv = activeConversationId
        ? conversations.find((c) => c.id === activeConversationId)
        : undefined;
      const convId = existingConv?.id ?? activeConversationId ?? generateId('conv');
      const nextAssociatedDocs = mergeAssociatedDocs(
        existingConv?.associatedDocs ?? [],
        effectiveActivePath,
        effectiveChips
      );

      let currentTurnSessionId = sessionIdByProvider[activeProvider];
      const hasStalePermissionSession =
        existingConv !== undefined &&
        existingConv.permissionMode !== undefined &&
        existingConv.permissionMode !== activePermissionMode &&
        !canProviderSwitchPermissionInPlace(activeProvider, providers);
      const resumeSessionId = hasStalePermissionSession
        ? null
        : (existingConv?.externalSessionIds[activeProvider] ?? null);
      const shouldBuildHandoff =
        pendingHandoffReason !== null ||
        (!currentTurnSessionId && priorMessages.length > 0 && !resumeSessionId);
      const handoff = shouldBuildHandoff
        ? buildConversationHandoff(priorMessages, nextAssociatedDocs)
        : null;
      const fallbackHandoff =
        !handoff && priorMessages.length > 0
          ? buildConversationHandoff(priorMessages, nextAssociatedDocs)
          : null;

      const userMessageId = `msg-u-${turnId}`;
      const assistantMessageId = `msg-a-${turnId}`;

      const userMessage: AgentMessage = {
        id: userMessageId,
        role: 'user',
        displayContent: trimmed,
        contextChips: effectiveChips.length > 0 ? [...effectiveChips] : undefined,
        turnId,
        surface,
      };
      const assistantMessage: AgentMessage = {
        id: assistantMessageId,
        role: 'assistant',
        displayContent: '',
        thinking: '',
        toolCalls: [],
        turnId,
        canRevert: false,
        reverted: false,
        turnStatus: 'streaming',
        surface,
      };

      const nextMessages = [...priorMessages, userMessage, assistantMessage];
      const now = Date.now();
      const nextConversations: ChatConversation[] = existingConv
        ? mapConversationById(conversations, convId, (c) => ({
            ...c,
            title: !isPlaceholderConversationTitle(c.title)
              ? c.title
              : deriveConversationTitle(nextMessages),
            updatedAt: now,
            providerId: activeProvider,
            model: activeModel,
            externalSessionIds: hasStalePermissionSession
              ? omitRecordKey(c.externalSessionIds, activeProvider)
              : c.externalSessionIds,
            permissionMode: activePermissionMode,
            associatedDocs: nextAssociatedDocs,
            messages: nextMessages,
          }))
        : [
            {
              id: convId,
              title: deriveConversationTitle([userMessage]),
              createdAt: now,
              updatedAt: now,
              providerId: activeProvider,
              model: activeModel,
              externalSessionIds: {},
              permissionMode: activePermissionMode,
              associatedDocs: nextAssociatedDocs,
              messages: nextMessages,
            },
            ...conversations,
          ];

      set({
        conversations: nextConversations,
        activeConversationId: convId,
        loadedVaultPath: targetVaultPath || loadedVaultPath,
        messages: nextMessages,
        activeTurnId: turnId,
        isStreaming: true,
        pendingHandoffReason: null,
        lastError: null,
      });

      if (targetVaultPath) {
        persistConversationsToDisk(targetVaultPath, convId, nextConversations, convId);
      }
      if (!hasOverrideChips) get().clearTransientChips();

      const touchedPaths = new Set<string>();
      let turnTerminated = false;
      let autoRetryPendingRebind = false;

      const isSameOriginContext = (): boolean => {
        const live = get();
        return (
          origin.isSameOrigin(live) &&
          live.activeConversationId === convId &&
          live.sessionIdByProvider[activeProvider] === expectedSessionId
        );
      };

      const releaseStaleTurnLock = () => {
        set((state) => {
          const nextPermissions = removeTurnPermissions(state.pendingPermissions, turnId);
          const patch: Partial<AgentState> = {};
          if (nextPermissions !== state.pendingPermissions) patch.pendingPermissions = nextPermissions;
          if (state.activeTurnId === turnId) {
            patch.activeTurnId = null;
            patch.isStreaming = false;
          }
          if (state.capsuleActiveTurnId === turnId) patch.capsuleActiveTurnId = null;
          return patch;
        });
      };

      const persistIfSameVault = () => {
        if (!targetVaultPath || !origin.isSameOrigin()) return;
        const state = get();
        persistConversationsToDisk(targetVaultPath, state.activeConversationId, state.conversations, convId);
      };

      const updateAssistantMessage = (
        updater: ((msg: AgentMessage) => AgentMessage) | null,
        opts?: { touchUpdatedAt?: boolean; syncConversation?: boolean }
      ) => {
        const touchUpdatedAt = opts?.touchUpdatedAt ?? false;
        const syncConversation = opts?.syncConversation ?? false;
        origin.setIfSameOrigin((state) => {
          const isCurrentActive = state.activeConversationId === convId;
          const nextActiveMessages = isCurrentActive
            ? updater
              ? replaceMessageById(state.messages, assistantMessageId, updater) ?? state.messages
              : state.messages
            : null;

          if (!syncConversation && isCurrentActive) {
            return nextActiveMessages && nextActiveMessages !== state.messages
              ? { messages: nextActiveMessages }
              : {};
          }

          let convChanged = false;
          const nextConversations = mapConversationById(state.conversations, convId, (conv) => {
            const nextConvMessages = isCurrentActive
              ? (nextActiveMessages ?? state.messages)
              : updater
                ? replaceMessageById(conv.messages, assistantMessageId, updater) ?? conv.messages
                : conv.messages;
            if (!touchUpdatedAt && nextConvMessages === conv.messages) return conv;
            convChanged = true;
            return {
              ...conv,
              ...(touchUpdatedAt ? { updatedAt: Date.now() } : {}),
              messages: nextConvMessages,
            };
          });

          const patch: Partial<AgentState> = {};
          if (convChanged) patch.conversations = nextConversations;
          if (isCurrentActive && nextActiveMessages && nextActiveMessages !== state.messages) {
            patch.messages = nextActiveMessages;
          }
          return patch;
        });
      };

      let pendingTextDelta = '';
      let pendingThinkingDelta = '';
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      let flushRafId: number | null = null;
      let hasFlushedFirstDelta = false;
      let lastDeltaFlushAt = 0;

      const clearScheduledFlush = () => {
        if (flushTimer !== null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (flushRafId !== null) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(flushRafId);
          flushRafId = null;
        }
      };

      const flushPendingDeltas = (opts?: { syncConversation?: boolean; touchUpdatedAt?: boolean }) => {
        clearScheduledFlush();
        const textDelta = pendingTextDelta;
        const thinkingDelta = pendingThinkingDelta;
        pendingTextDelta = '';
        pendingThinkingDelta = '';

        if (textDelta || thinkingDelta) {
          hasFlushedFirstDelta = true;
          lastDeltaFlushAt = Date.now();
          updateAssistantMessage(
            (msg) => ({
              ...msg,
              ...(thinkingDelta ? { thinking: (msg.thinking ?? '') + thinkingDelta } : {}),
              ...(textDelta ? { displayContent: msg.displayContent + textDelta } : {}),
            }),
            opts
          );
        } else if (opts?.syncConversation) {
          updateAssistantMessage(null, opts);
        }
      };

      const runIfActiveContext = (fn: () => void) => {
        if (turnTerminated || !isSameOriginContext()) {
          clearScheduledFlush();
          return;
        }
        fn();
      };

      const scheduleRafFlush = () => {
        if (flushRafId !== null || turnTerminated) return;
        if (typeof requestAnimationFrame === 'function') {
          flushRafId = requestAnimationFrame(() => {
            flushRafId = null;
            runIfActiveContext(flushPendingDeltas);
          });
        } else {
          runIfActiveContext(flushPendingDeltas);
        }
      };

      const scheduleDeltaFlush = () => {
        if (!hasFlushedFirstDelta) {
          flushPendingDeltas();
          return;
        }
        if (flushTimer !== null || flushRafId !== null) return;
        const remaining = DELTA_FLUSH_MIN_INTERVAL_MS - Math.max(0, Date.now() - lastDeltaFlushAt);
        if (remaining > 0) {
          flushTimer = setTimeout(() => {
            flushTimer = null;
            runIfActiveContext(scheduleRafFlush);
          }, remaining);
        } else if (typeof requestAnimationFrame === 'function') {
          scheduleRafFlush();
        } else {
          flushTimer = setTimeout(() => {
            flushTimer = null;
            runIfActiveContext(flushPendingDeltas);
          }, 16);
        }
      };

      activeTurnBatchers.set(turnId, {
        flush: flushPendingDeltas,
        markTerminated: () => {
          turnTerminated = true;
          clearScheduledFlush();
        },
      });

      const request: bridge.SendAgentTurnRequest = {
        turnId,
        providerId: activeProvider,
        vaultPath: targetVaultPath,
        prompt: trimmed,
        sessionId: currentTurnSessionId,
        activePath: effectiveActivePath ?? undefined,
        contextChips: [...effectiveChips],
        model: activeModel,
        conversationId: convId,
        resumeSessionId,
        handoff,
        fallbackHandoff,
        surface,
        permissionMode: activePermissionMode,
      };

      const bindLiveSession = (canonicalId: AgentProviderId, sessionId: string) => {
        let boundForActiveProvider = false;
        origin.setIfSameOrigin((state) => {
          if (
            state.activeConversationId !== convId ||
            state.sessionIdByProvider[activeProvider] !== expectedSessionId ||
            (state.modelByProvider[canonicalId] ?? null) !== activeModel
          ) {
            return {};
          }
          const currentEffectiveMode: AgentPermissionMode = supportsProviderFullAccess(canonicalId, state.providers)
            ? state.permissionMode
            : 'vault_only';
          if (currentEffectiveMode !== activePermissionMode) return {};
          if (canonicalId === activeProvider) boundForActiveProvider = true;
          return {
            sessionIdByProvider: { ...state.sessionIdByProvider, [canonicalId]: sessionId },
          };
        });
        if (boundForActiveProvider) {
          currentTurnSessionId = sessionId;
          expectedSessionId = sessionId;
        }
      };

      const abortStaleTurn = () => {
        if (turnTerminated) return;
        turnTerminated = true;
        clearScheduledFlush();
        activeTurnBatchers.delete(turnId);
        releaseStaleTurnLock();
      };

      const settleTurnState = (opts?: {
        error?: AgentErrorState;
        clearActiveProviderSession?: boolean;
        clearExternalSession?: boolean;
        setPendingHandoff?: 'provider_switch' | 'session_expired';
      }) => {
        activeTurnBatchers.delete(turnId);
        if (failedCancelTurnId === turnId) failedCancelTurnId = null;
        set((state) => {
          const nextPermissions = removeTurnPermissions(state.pendingPermissions, turnId);
          const patch: Partial<AgentState> = {};
          if (nextPermissions !== state.pendingPermissions) patch.pendingPermissions = nextPermissions;
          if (
            opts?.clearActiveProviderSession &&
            state.activeConversationId === convId &&
            activeProvider in state.sessionIdByProvider
          ) {
            patch.sessionIdByProvider = omitRecordKey(state.sessionIdByProvider, activeProvider);
          }
          if (opts?.clearExternalSession) {
            const nextConvs = mapConversationById(state.conversations, convId, (c) =>
              activeProvider in c.externalSessionIds
                ? { ...c, updatedAt: Date.now(), externalSessionIds: omitRecordKey(c.externalSessionIds, activeProvider) }
                : c
            );
            if (nextConvs !== state.conversations) patch.conversations = nextConvs;
          }
          if (opts?.setPendingHandoff && state.activeConversationId === convId) {
            patch.pendingHandoffReason = opts.setPendingHandoff;
          }
          if (state.activeTurnId === turnId) {
            patch.activeTurnId = null;
            patch.isStreaming = false;
            if (opts?.error) patch.lastError = opts.error;
          }
          return patch;
        });
        persistIfSameVault();
      };

      const finalizeTurnFailure = (
        turnStatus: 'cancelled' | 'error',
        toolSummary: string,
        settleOpts?: Parameters<typeof settleTurnState>[0]
      ) => {
        updateAssistantMessage(
          (msg) => finalizeAssistantMessage(msg, turnStatus, toolSummary),
          { touchUpdatedAt: true, syncConversation: true }
        );
        settleTurnState(settleOpts);
      };

      const handleEvent = (ev: UnifiedAgentEvent) => {
        if (turnTerminated) return;
        if (!isSameOriginContext()) {
          abortStaleTurn();
          return;
        }
        if (isTurnScopedEvent(ev) && (!('turnId' in ev) || ev.turnId !== turnId)) return;

        if (ev.type === 'thinking_delta') {
          if (ev.text) {
            pendingThinkingDelta += ev.text;
            scheduleDeltaFlush();
          }
          return;
        }
        if (ev.type === 'text_delta') {
          if (ev.text) {
            pendingTextDelta += ev.text;
            scheduleDeltaFlush();
          }
          return;
        }

        flushPendingDeltas();

        switch (ev.type) {
          case 'session_ready': {
            bindLiveSession(toCanonicalProviderId(ev.providerId), ev.sessionId);
            break;
          }
          case 'external_session_bound': {
            const canonicalId = toCanonicalProviderId(ev.providerId);
            if (!ev.externalSessionId) break;
            if (canonicalId === activeProvider) autoRetryPendingRebind = false;
            origin.setIfSameOrigin((state) => {
              const isCurrentActive = state.activeConversationId === convId;
              return {
                conversations: mapConversationById(state.conversations, convId, (conv) => ({
                  ...conv,
                  updatedAt: Date.now(),
                  externalSessionIds: { ...conv.externalSessionIds, [canonicalId]: ev.externalSessionId },
                  messages: isCurrentActive ? state.messages : conv.messages,
                })),
              };
            });
            persistIfSameVault();
            break;
          }
          case 'external_session_cleared': {
            const canonicalId = toCanonicalProviderId(ev.providerId);
            const autoRecovered = Boolean(
              ev.reason &&
                (ev.reason.includes('retrying') || ev.reason.startsWith('session/load failed'))
            );
            if (autoRecovered && canonicalId === activeProvider) {
              autoRetryPendingRebind = true;
            }
            const noticeMsg = createSystemNoticeMessage(
              'session_expired',
              autoRecovered
                ? t(
                    '原 Agent 会话已过期，已自动携带前文摘要续聊',
                    'Previous agent session expired; automatically continuing with context summary'
                  )
                : t(
                    '原 Agent 会话已过期，下次提问将携带前文摘要续聊',
                    'Previous agent session expired; next message will continue with context summary'
                  )
            );
            const insertNotice = (list: AgentMessage[]) => {
              const idx = list.findIndex((m) => m.id === assistantMessageId);
              return idx >= 0
                ? [...list.slice(0, idx), noticeMsg, ...list.slice(idx)]
                : [...list, noticeMsg];
            };
            let clearedActiveSession = false;
            origin.setIfSameOrigin((state) => {
              const isCurrentActive = state.activeConversationId === convId;
              const nextActiveMessages = isCurrentActive ? insertNotice(state.messages) : state.messages;
              const nextConversations = mapConversationById(state.conversations, convId, (conv) => ({
                ...conv,
                updatedAt: Date.now(),
                externalSessionIds: omitRecordKey(conv.externalSessionIds, canonicalId),
                messages: isCurrentActive ? nextActiveMessages : insertNotice(conv.messages),
              }));
              let nextSessions = state.sessionIdByProvider;
              if (!autoRecovered && isCurrentActive && nextSessions[canonicalId] === ev.sessionId) {
                nextSessions = omitRecordKey(nextSessions, canonicalId);
                if (canonicalId === activeProvider) clearedActiveSession = true;
              }
              return {
                conversations: nextConversations,
                ...(isCurrentActive
                  ? {
                      messages: nextActiveMessages,
                      ...(autoRecovered
                        ? {}
                        : { pendingHandoffReason: 'session_expired' as const, sessionIdByProvider: nextSessions }),
                    }
                  : {}),
              };
            });
            if (clearedActiveSession) {
              expectedSessionId = undefined;
              currentTurnSessionId = undefined;
            }
            persistIfSameVault();
            break;
          }
          case 'tool_call_start': {
            updateAssistantMessage((msg) => ({
              ...msg,
              toolCalls: [
                ...(msg.toolCalls ?? []),
                {
                  callId: ev.callId,
                  toolName: ev.toolName,
                  inputPreview: ev.inputPreview,
                  done: false,
                  ok: true,
                },
              ],
            }));
            break;
          }
          case 'tool_call_end': {
            const summary = typeof ev.summary === 'string' && ev.summary.trim().length > 0 ? ev.summary : undefined;
            updateAssistantMessage((msg) => ({
              ...msg,
              toolCalls: (msg.toolCalls ?? []).map((tc) =>
                tc.callId === ev.callId
                  ? { ...tc, done: true, ok: ev.ok, ...(summary !== undefined ? { summary } : {}) }
                  : tc
              ),
            }));
            break;
          }
          case 'permission_request': {
            const sid = currentTurnSessionId ?? get().sessionIdByProvider[activeProvider] ?? '';
            if (sid) permissionSessionById.set(ev.requestId, sid);
            const item: PermissionRequestItem = {
              turnId: ev.turnId,
              requestId: ev.requestId,
              action: ev.action,
              target: ev.target,
              detail: ev.detail,
              sessionId: sid,
              status: 'pending',
            };
            origin.setIfSameOrigin((state) => {
              const shouldPromoteFromCapsule =
                state.capsuleOpen ||
                state.capsuleActiveTurnId === ev.turnId ||
                state.messages.some((m) => m.turnId === ev.turnId && m.surface === 'capsule');
              return {
                ...(shouldPromoteFromCapsule
                  ? buildOpenSidebarPromotionPatch(state, ev.turnId).patch
                  : { assistantOpen: true }),
                pendingPermissions: [
                  ...state.pendingPermissions.filter((p) => p.requestId !== ev.requestId),
                  item,
                ],
              };
            });
            break;
          }
          case 'file_touched': {
            const touched = ev.path.trim();
            if (touched) {
              origin.setIfSameOrigin((state) => {
                const nextConversations = mapConversationById(state.conversations, convId, (conv) =>
                  conv.associatedDocs.includes(touched)
                    ? conv
                    : { ...conv, associatedDocs: [...conv.associatedDocs, touched] }
                );
                return nextConversations !== state.conversations ? { conversations: nextConversations } : {};
              });
            }
            if (ev.kind !== 'read') {
              touchedPaths.add(ev.path);
              updateAssistantMessage((msg) => ({ ...msg, canRevert: true }));
            }
            break;
          }
          case 'turn_diffs': {
            const activeVault = getTargetVaultPath();
            if (ev.vaultRoot && activeVault && normalizePosixPath(ev.vaultRoot) !== normalizePosixPath(activeVault)) {
              break;
            }
            const normalizedDiffs = Array.isArray(ev.diffs) ? ev.diffs : [];
            origin.setIfSameOrigin((state) => ({
              turnDiffsByTurnId: setTurnDiffsWithCap(state.turnDiffsByTurnId, turnId, normalizedDiffs),
            }));
            if (normalizedDiffs.some((fd) => fd.diffs.length > 0)) {
              updateAssistantMessage((msg) => ({ ...msg, canRevert: true }));
            }
            break;
          }
          case 'turn_complete': {
            turnTerminated = true;
            const turnDiffs = get().turnDiffsByTurnId[turnId] ?? [];
            const modified = touchedPaths.size > 0 || turnDiffs.some((fd) => fd.diffs.length > 0);
            updateAssistantMessage(
              (msg) => {
                const isEmpty = msg.displayContent.trim().length === 0 && !modified;
                const finalizedTools = finalizePendingToolCalls(msg.toolCalls, true);
                return {
                  ...msg,
                  ...(finalizedTools !== msg.toolCalls ? { toolCalls: finalizedTools } : {}),
                  canRevert: modified || msg.canRevert,
                  turnStatus: isEmpty ? 'empty' : 'complete',
                };
              },
              { touchUpdatedAt: true, syncConversation: true }
            );
            settleTurnState();

            if (origin.isSameOrigin() && (touchedPaths.size > 0 || turnDiffs.length > 0)) {
              const refreshSet = new Set<string>(touchedPaths);
              for (const fd of turnDiffs) {
                if (fd.path) refreshSet.add(fd.path);
              }
              if (activePath) refreshSet.add(activePath);
              if (refreshSet.size > 0) {
                void useVaultStore.getState().handleExternalFileChange(Array.from(refreshSet));
              }
            }
            break;
          }
          case 'turn_error': {
            turnTerminated = true;
            const isCancelled = ev.code === 'CANCELLED';
            const isSessionExpiredCode =
              ev.code === 'TIVANO_SESSION_EXPIRED' ||
              ev.code === 'TIVANO_SESSION_NOT_FOUND' ||
              ev.code === 'TIVANO_INVALID_SESSION';
            const needsExpiredHandoff = isSessionExpiredCode || autoRetryPendingRebind;
            finalizeTurnFailure(
              isCancelled ? 'cancelled' : 'error',
              isCancelled ? t('已停止', 'Stopped') : t('执行中断', 'Interrupted'),
              {
                ...(!isCancelled ? { error: buildRetryError(ev.message, ev.recoverable) } : {}),
                ...(needsExpiredHandoff
                  ? {
                      clearActiveProviderSession: true,
                      clearExternalSession: isSessionExpiredCode,
                      setPendingHandoff: 'session_expired' as const,
                    }
                  : {}),
              }
            );
            break;
          }
          default:
            break;
        }
      };

      turnHandedOff = true;
      try {
        const sessionId = await bridge.sendAgentTurn(request, handleEvent);
        if (!isSameOriginContext()) {
          abortStaleTurn();
          return turnId;
        }
        if (sessionId && !turnTerminated) {
          bindLiveSession(activeProvider, sessionId);
        }
      } catch (err) {
        if (turnTerminated) return turnId;
        turnTerminated = true;
        clearScheduledFlush();
        activeTurnBatchers.delete(turnId);
        if (!isSameOriginContext()) {
          releaseStaleTurnLock();
          return turnId;
        }
        const errorMessage = formatAgentError(err);
        flushPendingDeltas();
        bridge.invalidateCachedAgentSessions({
          providerId: activeProvider,
          ...(targetVaultPath ? { vaultPath: targetVaultPath } : {}),
          conversationKey: convId,
        });
        if (currentTurnSessionId) {
          bridge.invalidateCachedAgentSessions({ sessionId: currentTurnSessionId });
        }
        finalizeTurnFailure('error', t('已停止', 'Stopped'), {
          error: buildRetryError(errorMessage, true),
          clearActiveProviderSession: true,
        });
      }

      return turnId;
    } finally {
      if (!turnHandedOff) settlePreHandoffTurn();
    }
  },

  cancelActiveTurn: async () => {
    const pre = get();
    const { activeTurnId } = pre;
    if (!activeTurnId) return;
    const origin = createVaultOriginGuard();
    const originConversationId = pre.activeConversationId;

    activeTurnBatchers.get(activeTurnId)?.flush({ syncConversation: true, touchUpdatedAt: true });
    let cancelError: AgentErrorState | null = null;
    try {
      await bridge.cancelAgentTurn(activeTurnId);
      if (failedCancelTurnId === activeTurnId) failedCancelTurnId = null;
    } catch (err) {
      if (!origin.isSameOrigin()) return;
      activeTurnBatchers.get(activeTurnId)?.flush({ syncConversation: true, touchUpdatedAt: true });
      const detail = formatAgentError(err);
      const errState: AgentErrorState = {
        message: detail
          ? t('取消失败：{detail}', 'Failed to stop: {detail}', { detail })
          : t('取消失败，请重试停止', 'Failed to stop, please try again'),
        recoverable: true,
      };
      // If session is already gone or cancel failed a second time for the same turn,
      // force-release the local lock so the UI never deadlocks permanently.
      const forceRelease = isTerminalSessionError(err) || failedCancelTurnId === activeTurnId;
      if (!forceRelease) {
        failedCancelTurnId = activeTurnId;
        if (get().activeTurnId === activeTurnId) set({ lastError: errState });
        return;
      }
      failedCancelTurnId = null;
      cancelError = errState;
    }

    const controller = activeTurnBatchers.get(activeTurnId);
    controller?.markTerminated();
    if (!origin.isSameOrigin()) {
      activeTurnBatchers.delete(activeTurnId);
      return;
    }
    controller?.flush({ syncConversation: true, touchUpdatedAt: true });
    activeTurnBatchers.delete(activeTurnId);

    const finalizeCancelledMsg = (msg: AgentMessage): AgentMessage =>
      msg.turnId === activeTurnId && msg.role === 'assistant'
        ? finalizeAssistantMessage(msg, 'cancelled', t('已停止', 'Stopped'), true)
        : msg;

    origin.setIfSameOrigin((state) => {
      const nextPermissions = removeTurnPermissions(state.pendingPermissions, activeTurnId);
      const targetConvId = originConversationId ?? state.activeConversationId;
      const nextConversations = mapConversationById(state.conversations, targetConvId, (conv) => ({
        ...conv,
        updatedAt: Date.now(),
        messages: conv.messages.map(finalizeCancelledMsg),
      }));
      const clearCapsule =
        state.capsuleActiveTurnId === activeTurnId && !state.messages.some((m) => m.turnId === activeTurnId);
      return {
        messages: state.messages.map(finalizeCancelledMsg),
        conversations: nextConversations,
        pendingPermissions: nextPermissions,
        ...(clearCapsule ? { capsuleActiveTurnId: null } : {}),
        ...(state.activeTurnId === activeTurnId
          ? { activeTurnId: null, isStreaming: false, lastError: cancelError }
          : {}),
      };
    });

    if (!origin.isSameOrigin()) return;
    const live = get();
    const targetConvId = originConversationId ?? live.activeConversationId;
    const targetVaultPath = getTargetVaultPath(live);
    if (targetVaultPath && targetConvId) {
      persistConversationsToDisk(targetVaultPath, live.activeConversationId, live.conversations, targetConvId);
    }
  },

  revertTurn: async (turnId: string) => {
    const preState = get();
    const origin = createVaultOriginGuard();
    const vaultRoot = origin.vaultPath;
    const originConversationId = preState.activeConversationId;
    const knownDiffPaths = (preState.turnDiffsByTurnId[turnId] ?? []).map((d) => d.path);

    let revertResult: bridge.RevertTurnResult;
    try {
      revertResult = await bridge.revertTurnSnapshot(turnId);
    } catch (err) {
      origin.setRecoverableError(err);
      return;
    }

    if (!origin.isSameOrigin()) return;

    const markReverted = (msg: AgentMessage) =>
      msg.turnId === turnId && msg.role === 'assistant'
        ? { ...msg, reverted: true, canRevert: false }
        : msg;

    origin.setIfSameOrigin((state) => {
      const targetConvId = originConversationId ?? state.activeConversationId;
      return {
        turnDiffsByTurnId: omitRecordKey(state.turnDiffsByTurnId, turnId),
        messages: state.messages.map(markReverted),
        conversations: mapConversationById(state.conversations, targetConvId, (conv) => ({
          ...conv,
          updatedAt: Date.now(),
          messages: conv.messages.map(markReverted),
        })),
      };
    });

    if (!origin.isSameOrigin()) return;
    const live = get();
    const targetConvId = originConversationId ?? live.activeConversationId;
    const targetVaultPath = getTargetVaultPath(live);
    if (targetVaultPath && targetConvId) {
      persistConversationsToDisk(targetVaultPath, live.activeConversationId, live.conversations, targetConvId);
    }

    const normRoot = vaultRoot ? normalizePath(vaultRoot) : '';
    const affectedPaths = new Set<string>();
    for (const p of [...(revertResult?.revertedPaths ?? []), ...knownDiffPaths]) {
      const trimmed = p.trim();
      if (trimmed) affectedPaths.add(toVaultAbsolutePath(trimmed, normRoot));
    }

    try {
      if (!origin.isSameOrigin()) return;
      const { activePath, openTabs } = useVaultStore.getState();
      const affectedList = Array.from(affectedPaths);
      const activeAffected =
        Boolean(activePath) &&
        (affectedList.length === 0 || affectedList.some((ap) => matchesFilePath(ap, '', activePath!, normRoot)));

      if (activePath && activeAffected) {
        await useVaultStore.getState().handleExternalFileChange([{ path: activePath, kind: 'modified' }]);
      }
      if (!origin.isSameOrigin()) return;

      const otherAffectedPaths = new Set<string>();
      for (const tabPath of openTabs) {
        if (tabPath !== activePath && affectedList.some((ap) => matchesFilePath(ap, '', tabPath, normRoot))) {
          otherAffectedPaths.add(tabPath);
        }
      }
      for (const ap of affectedList) {
        if (!activePath || !matchesFilePath(ap, '', activePath, normRoot)) {
          otherAffectedPaths.add(ap);
        }
      }
      if (otherAffectedPaths.size > 0) {
        await useVaultStore.getState().handleExternalFileChange(Array.from(otherAffectedPaths));
      }
    } catch (err) {
      origin.setRecoverableError(err);
    }
  },

  respondPermission: async (requestId: string, approved: boolean) => {
    if (inflightPermissionIds.has(requestId)) return;
    const pre = get();
    const origin = createVaultOriginGuard();
    const pending = pre.pendingPermissions.find((p) => p.requestId === requestId);
    const sessionId =
      permissionSessionById.get(requestId) ??
      pending?.sessionId ??
      pre.sessionIdByProvider[pre.activeProvider] ??
      '';

    if (!sessionId) {
      permissionSessionById.delete(requestId);
      set((state) => ({
        pendingPermissions: state.pendingPermissions.filter((p) => p.requestId !== requestId),
      }));
      return;
    }

    inflightPermissionIds.add(requestId);
    try {
      await bridge.respondAgentPermission(sessionId, requestId, approved);
    } catch (err) {
      const detail = formatAgentError(err);
      const terminal = isTerminalSessionError(err);
      if (terminal) permissionSessionById.delete(requestId);
      origin.setIfSameOrigin((state) => {
        if (!state.pendingPermissions.some((p) => p.requestId === requestId)) return {};
        return {
          ...(terminal
            ? { pendingPermissions: state.pendingPermissions.filter((p) => p.requestId !== requestId) }
            : {}),
          lastError: {
            message: detail
              ? t(
                  '权限响应失败：{detail}',
                  'Failed to respond to permission request: {detail}',
                  { detail }
                )
              : t(
                  '权限响应失败，请重试',
                  'Failed to respond to permission request, please try again'
                ),
            recoverable: true,
            ...(pending?.turnId ? { turnId: pending.turnId } : {}),
          },
        };
      });
      return;
    } finally {
      inflightPermissionIds.delete(requestId);
    }

    permissionSessionById.delete(requestId);
    origin.setIfSameOrigin((state) => {
      const nextPermissions = state.pendingPermissions.filter((p) => p.requestId !== requestId);
      const shouldClearError =
        Boolean(state.lastError) &&
        !state.lastError?.retryPrompt &&
        Boolean(pending?.turnId) &&
        state.lastError?.turnId === pending?.turnId;
      return {
        pendingPermissions: nextPermissions,
        ...(shouldClearError ? { lastError: null } : {}),
      };
    });
  },

  retryLastTurn: async () => {
    const { lastError, isStreaming } = get();
    if (!lastError?.retryPrompt || isStreaming) return;
    const retryPrompt = lastError.retryPrompt;
    const retryOptions: SendPromptOptions | undefined =
      lastError.retryChips !== undefined || lastError.retrySurface !== undefined
        ? {
            ...(lastError.retryChips !== undefined ? { overrideChips: [...lastError.retryChips] } : {}),
            ...(lastError.retrySurface !== undefined ? { surface: lastError.retrySurface } : {}),
          }
        : undefined;
    set({ lastError: null });
    await get().sendPrompt(retryPrompt, retryOptions);
  },

  clearError: () => set({ lastError: null }),

  rejectBlock: async (
    turnId: string,
    path: string,
    blockIndex: number,
    explicitBlockId?: string
  ) => {
    const state = get();
    const origin = createVaultOriginGuard();
    const vaultRoot = origin.vaultPath;
    const { fileDiff, resolvedBlockId, resolvedBlockIndex } = resolveBlockDiffTarget(
      state,
      turnId,
      path,
      blockIndex,
      vaultRoot,
      explicitBlockId
    );
    const targetPath = fileDiff?.path ?? path;
    const targetRelPath = fileDiff?.relPath ?? '';
    const expectedSha256 = findTabExpectedSha256(targetPath, targetRelPath, vaultRoot);
    const effectiveIndex = resolvedBlockIndex >= 0 ? resolvedBlockIndex : blockIndex;

    try {
      await bridge.rejectBlockDiff(turnId, path, effectiveIndex, resolvedBlockId, expectedSha256);
    } catch (err) {
      origin.setRecoverableError(err);
      return;
    }

    if (!origin.isSameOrigin()) return;

    const { activePath } = useVaultStore.getState();
    const refreshArgs =
      activePath && matchesFilePath(targetPath, targetRelPath, activePath, vaultRoot)
        ? [{ path: activePath, kind: 'modified' as const }]
        : [targetPath];
    await useVaultStore.getState().handleExternalFileChange(refreshArgs);
    if (!origin.isSameOrigin()) return;

    let refreshedDiffs: FileBlockDiffs[] | null = null;
    if (typeof bridge.computeTurnDiffs === 'function') {
      try {
        const computed = await bridge.computeTurnDiffs(turnId);
        if (Array.isArray(computed)) refreshedDiffs = computed.filter((fd) => fd.diffs.length > 0);
      } catch {
        // Fall back to local block removal if live diff recomputation fails.
      }
    }
    if (!origin.isSameOrigin()) return;

    origin.setIfSameOrigin((current) => {
      if (refreshedDiffs !== null) {
        return {
          turnDiffsByTurnId:
            refreshedDiffs.length === 0
              ? omitRecordKey(current.turnDiffsByTurnId, turnId)
              : { ...current.turnDiffsByTurnId, [turnId]: refreshedDiffs },
        };
      }
      return {
        turnDiffsByTurnId: removeBlockDiffFromTurn(
          current.turnDiffsByTurnId,
          turnId,
          path,
          effectiveIndex,
          vaultRoot,
          resolvedBlockId
        ),
      };
    });
  },

  acceptBlock: async (
    turnId: string,
    path: string,
    blockIndex: number,
    explicitBlockId?: string
  ) => {
    const state = get();
    const origin = createVaultOriginGuard();
    const vaultRoot = origin.vaultPath;
    const { fileDiff, resolvedBlockId, resolvedBlockIndex } = resolveBlockDiffTarget(
      state,
      turnId,
      path,
      blockIndex,
      vaultRoot,
      explicitBlockId
    );
    const blockId = resolvedBlockId ?? `blk-${blockIndex}`;
    const targetFilePath = fileDiff?.path || path;

    try {
      await bridge.acceptBlockDiff(vaultRoot, turnId, targetFilePath, blockId);
    } catch (err) {
      origin.setRecoverableError(err);
      return;
    }

    origin.setIfSameOrigin((current) => ({
      turnDiffsByTurnId: removeBlockDiffFromTurn(
        current.turnDiffsByTurnId,
        turnId,
        path,
        resolvedBlockIndex >= 0 ? resolvedBlockIndex : blockIndex,
        vaultRoot,
        blockId
      ),
    }));
  },

  acceptAllDiffs: async (turnId: string) => {
    const state = get();
    const origin = createVaultOriginGuard();
    const vaultRoot = origin.vaultPath;
    const fileDiffs = state.turnDiffsByTurnId[turnId] ?? [];
    if (fileDiffs.length > 0) {
      try {
        if (typeof bridge.acceptAllBlockDiffs === 'function') {
          await bridge.acceptAllBlockDiffs(turnId, vaultRoot || null);
        } else {
          await Promise.all(
            fileDiffs.flatMap((fd) =>
              fd.diffs.map((b, idx) =>
                Promise.resolve().then(() =>
                  bridge.acceptBlockDiff(vaultRoot, turnId, fd.path, b.blockId ?? `blk-${idx}`)
                )
              )
            )
          );
        }
      } catch (err) {
        origin.setRecoverableError(err, {
          prefix: t('全部接受失败：', 'Failed to accept all changes: '),
        });
        return;
      }
    }
    origin.setIfSameOrigin((current) => ({
      turnDiffsByTurnId: omitRecordKey(current.turnDiffsByTurnId, turnId),
    }));
  },

  remapDocumentPaths: (fromPath: string, toPath: string) => {
    const normalizedFrom = normalizePosixPath(fromPath.trim());
    const normalizedTo = normalizePosixPath(toPath.trim());
    if (!normalizedFrom || !normalizedTo || normalizedFrom === normalizedTo) return;

    const state = get();
    const targetVaultPath = getTargetVaultPath(state);
    const normalizedVault = targetVaultPath ? normalizePosixPath(targetVaultPath) : '';
    const vaultPrefix = normalizedVault ? `${normalizedVault}/` : '';
    const toRel = (p: string) =>
      normalizedVault && isPathWithinVault(p, normalizedVault) ? toVaultRelativePath(p, normalizedVault) : '';
    const relFrom = toRel(normalizedFrom);
    const relTo = toRel(normalizedTo);

    const remapPrefix = (target: string, from: string, to: string): string | null => {
      if (target === from) return to;
      if (target.startsWith(`${from}/`)) return `${to}${target.slice(from.length)}`;
      return null;
    };
    const remapPath = (target: string): string =>
      remapPrefix(target, normalizedFrom, normalizedTo) ??
      (relFrom && relTo && !target.startsWith('/') ? remapPrefix(target, relFrom, relTo) : null) ??
      target;
    const extractBasename = (p: string): string => {
      const idx = p.lastIndexOf('/');
      return idx >= 0 ? p.slice(idx + 1) : p;
    };

    let conversationsChanged = false;
    const changedConversationIds: string[] = [];
    const nextConversations = state.conversations.map((conv) => {
      let docsChanged = false;
      const seen = new Set<string>();
      const nextDocs: string[] = [];
      for (const doc of conv.associatedDocs) {
        const mapped = remapPath(doc);
        if (mapped !== doc) docsChanged = true;
        if (!seen.has(mapped)) {
          seen.add(mapped);
          nextDocs.push(mapped);
        } else {
          docsChanged = true;
        }
      }
      if (!docsChanged) return conv;
      conversationsChanged = true;
      changedConversationIds.push(conv.id);
      return { ...conv, associatedDocs: nextDocs };
    });

    let chipsChanged = false;
    const seenChipIds = new Set<string>();
    const nextContextChips: ContextChip[] = [];
    for (const chip of state.contextChips) {
      const mappedPath = remapPath(chip.path);
      let nextChip = chip;
      if (mappedPath !== chip.path) {
        chipsChanged = true;
        const nextId = chip.id === `${chip.kind}:${chip.path}` ? `${chip.kind}:${mappedPath}` : chip.id;
        let nextLabel = chip.label;
        if (chip.label === chip.path) nextLabel = mappedPath;
        else if (chip.label === extractBasename(chip.path)) nextLabel = extractBasename(mappedPath);
        nextChip = { ...chip, id: nextId, path: mappedPath, ...(nextLabel !== undefined ? { label: nextLabel } : {}) };
      }
      if (!seenChipIds.has(nextChip.id)) {
        seenChipIds.add(nextChip.id);
        nextContextChips.push(nextChip);
      } else {
        chipsChanged = true;
      }
    }

    let turnDiffsChanged = false;
    const nextTurnDiffsByTurnId: Record<string, FileBlockDiffs[]> = {};
    for (const [turnId, fileDiffs] of Object.entries(state.turnDiffsByTurnId)) {
      let entryChanged = false;
      const mappedDiffs = fileDiffs.map((fd) => {
        const nextPath = remapPath(fd.path);
        const nextRelPath =
          vaultPrefix && nextPath.startsWith(vaultPrefix)
            ? nextPath.slice(vaultPrefix.length)
            : remapPath(fd.relPath);
        if (nextPath !== fd.path || nextRelPath !== fd.relPath) {
          entryChanged = true;
          return { ...fd, path: nextPath, relPath: nextRelPath };
        }
        return fd;
      });
      if (entryChanged) turnDiffsChanged = true;
      nextTurnDiffsByTurnId[turnId] = entryChanged ? mappedDiffs : fileDiffs;
    }

    if (!conversationsChanged && !chipsChanged && !turnDiffsChanged) return;

    set({
      ...(conversationsChanged ? { conversations: nextConversations } : {}),
      ...(chipsChanged ? { contextChips: nextContextChips } : {}),
      ...(turnDiffsChanged ? { turnDiffsByTurnId: nextTurnDiffsByTurnId } : {}),
    });

    if (conversationsChanged && targetVaultPath) {
      persistConversationsToDisk(
        targetVaultPath,
        state.activeConversationId,
        nextConversations,
        changedConversationIds.length === 1 ? changedConversationIds[0] : null
      );
    }
  },
  };
});
