import { create } from 'zustand';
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
import { useVaultStore } from './vaultStore';

export type { AgentPermissionMode } from '../types';

export const AGENT_PREFS_STORAGE_KEY = 'beread.agent.v1';
export const DEFAULT_AGENT_PERMISSION_MODE: AgentPermissionMode = 'full_access';

export type AssistantLayoutMode = 'floating' | 'sidebar';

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

const CLAUDE_MODELS: AgentModelOption[] = [
  { id: null, label: '默认' },
  { id: 'opus', label: 'opus' },
  { id: 'sonnet', label: 'sonnet' },
  { id: 'haiku', label: 'haiku' },
];

const DEFAULT_ONLY_MODELS: AgentModelOption[] = [{ id: null, label: '默认' }];

export function getModelsForProvider(
  providerId: AgentProviderId,
  providers?: AgentProviderInfo[],
  selectedId?: string | null
): AgentModelOption[] {
  if (providerId === 'claude') {
    return CLAUDE_MODELS;
  }
  if (providerId === 'tivano') {
    const probed = providers?.find((p) => p.id === 'tivano');
    const rawModels = probed?.models ?? [];
    const ordered = [
      ...rawModels.filter((m) => m.isDefault),
      ...rawModels.filter((m) => !m.isDefault),
    ];
    const options: AgentModelOption[] = [
      { id: null, label: '默认' },
      ...ordered.map((m) => ({ id: m.id, label: m.label })),
    ];
    // Keep a saved model that Tivano no longer lists visible, so what is shown is what is sent.
    if (selectedId && !options.some((m) => m.id === selectedId)) {
      options.push({ id: selectedId, label: `${selectedId}（不可用）` });
    }
    return options;
  }
  return DEFAULT_ONLY_MODELS;
}

export function formatAgentModelPillLabel(
  provider: AgentProviderInfo | undefined,
  selectedModelId: string | null | undefined
): string {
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
    return provider.label || '默认';
  }

  return normalizedSelected ?? '默认';
}

interface PersistedAgentPrefs {
  providerId?: AgentProviderId;
  modelByProvider?: Partial<Record<AgentProviderId, string | null>>;
  permissionMode?: AgentPermissionMode;
  assistantLayout?: AssistantLayoutMode;
  assistantOpen?: boolean;
  assistantSidebarWidth?: number;
}

function isValidProviderId(val: unknown): val is AgentProviderId {
  return val === 'claude' || val === 'codex' || val === 'opencode' || val === 'tivano';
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
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    return null;
  }
  if (providerId === 'tivano') {
    return rawModel;
  }
  const allowed = getModelsForProvider(providerId, providers);
  const match = allowed.find((m) => m.id === rawModel);
  return match ? match.id : null;
}

function loadAgentPrefs(): {
  activeProvider: AgentProviderId;
  modelByProvider: Partial<Record<AgentProviderId, string | null>>;
  permissionMode: AgentPermissionMode;
  assistantLayout: AssistantLayoutMode;
  assistantOpen: boolean;
  assistantSidebarWidth: number;
} {
  const fallback = {
    activeProvider: 'claude' as AgentProviderId,
    modelByProvider: {} as Partial<Record<AgentProviderId, string | null>>,
    permissionMode: DEFAULT_AGENT_PERMISSION_MODE,
    assistantLayout: 'floating' as AssistantLayoutMode,
    assistantOpen: false,
    assistantSidebarWidth: ASSISTANT_SIDEBAR_WIDTH_DEFAULT,
  };
  if (typeof window === 'undefined' || !window.localStorage) {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as PersistedAgentPrefs;
    const activeProvider = isValidProviderId(parsed?.providerId)
      ? parsed.providerId
      : 'claude';
    const modelByProvider: Partial<Record<AgentProviderId, string | null>> = {};
    if (parsed?.modelByProvider && typeof parsed.modelByProvider === 'object') {
      for (const pid of ['claude', 'codex', 'opencode', 'tivano'] as AgentProviderId[]) {
        if (pid in parsed.modelByProvider) {
          modelByProvider[pid] = sanitizeModelForProvider(
            pid,
            parsed.modelByProvider[pid]
          );
        }
      }
    }
    const permissionMode = isValidPermissionMode(parsed?.permissionMode)
      ? parsed.permissionMode
      : DEFAULT_AGENT_PERMISSION_MODE;
    const assistantLayout = isValidAssistantLayout(parsed?.assistantLayout)
      ? parsed.assistantLayout
      : 'floating';
    const assistantOpen =
      typeof parsed?.assistantOpen === 'boolean' ? parsed.assistantOpen : false;
    const assistantSidebarWidth =
      typeof parsed?.assistantSidebarWidth === 'number' &&
      Number.isFinite(parsed.assistantSidebarWidth)
        ? clampAssistantSidebarWidth(parsed.assistantSidebarWidth)
        : ASSISTANT_SIDEBAR_WIDTH_DEFAULT;
    return {
      activeProvider,
      modelByProvider,
      permissionMode,
      assistantLayout,
      assistantOpen,
      assistantSidebarWidth,
    };
  } catch {
    return fallback;
  }
}

interface SaveAgentPrefsInput {
  providerId: AgentProviderId;
  modelByProvider: Partial<Record<AgentProviderId, string | null>>;
  permissionMode: AgentPermissionMode;
  assistantLayout: AssistantLayoutMode;
  assistantOpen?: boolean;
  assistantSidebarWidth: number;
}

function readPersistedAssistantOpen(): boolean | undefined {
  if (typeof window === 'undefined' || !window.localStorage) return undefined;
  try {
    const raw = window.localStorage.getItem(AGENT_PREFS_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as PersistedAgentPrefs;
    return typeof parsed?.assistantOpen === 'boolean'
      ? parsed.assistantOpen
      : undefined;
  } catch {
    return undefined;
  }
}

function saveAgentPrefs(input: SaveAgentPrefsInput): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const persistedOpen =
      typeof input.assistantOpen === 'boolean'
        ? input.assistantOpen
        : readPersistedAssistantOpen();
    const payload: PersistedAgentPrefs = {
      providerId: input.providerId,
      modelByProvider: input.modelByProvider,
      permissionMode: input.permissionMode,
      assistantLayout: input.assistantLayout,
      ...(typeof persistedOpen === 'boolean'
        ? { assistantOpen: persistedOpen }
        : {}),
      assistantSidebarWidth: clampAssistantSidebarWidth(
        input.assistantSidebarWidth
      ),
    };
    window.localStorage.setItem(AGENT_PREFS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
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
  if (err instanceof Error) {
    return err.message || err.name || '未知错误';
  }
  if (typeof err === 'string') {
    return err || '未知错误';
  }
  if (typeof err === 'object' && err !== null) {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? rec.code.trim() : '';
    const message = typeof rec.message === 'string' ? rec.message.trim() : '';
    if (code && message) return `[${code}] ${message}`;
    if (message) return message;
    if (code) return `[${code}]`;
    return '未知错误';
  }
  if (err === null || err === undefined) return '未知错误';
  return String(err);
}

const DEFAULT_PROVIDER_LABELS: Record<AgentProviderId, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  opencode: 'OpenCode',
  tivano: 'Tivano',
};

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
  return providerId !== 'opencode';
}

export function supportsProviderFullAccess(
  providerId: AgentProviderId,
  providers?: AgentProviderInfo[]
): boolean {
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
  return (
    providers.find((p) => p.id === providerId)?.label ??
    DEFAULT_PROVIDER_LABELS[providerId] ??
    providerId
  );
}

function getModelDisplayLabel(
  providerId: AgentProviderId,
  modelId: string | null,
  providers: AgentProviderInfo[]
): string {
  const options = getModelsForProvider(providerId, providers, modelId);
  const match = options.find((opt) => opt.id === modelId);
  return match?.label ?? modelId ?? '默认';
}

function deriveConversationTitle(
  messages: AgentMessage[],
  fallback = '新对话'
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
  const providerId: AgentProviderId = isValidProviderId(raw.providerId)
    ? raw.providerId
    : 'claude';
  const model = sanitizeModelForProvider(providerId, raw.model, providers);
  const externalSessionIds: Partial<Record<AgentProviderId, string>> = {};
  if (raw.externalSessionIds && typeof raw.externalSessionIds === 'object') {
    for (const [k, v] of Object.entries(raw.externalSessionIds)) {
      if (isValidProviderId(k) && typeof v === 'string' && v.trim()) {
        externalSessionIds[k] = v.trim();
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
const DELTA_FLUSH_INTERVAL_MS = 60;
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

function normalizeVaultQueueKey(vaultPath: string): string {
  return vaultPath.replace(/\/+$/, '') || vaultPath;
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
  const key = normalizeVaultQueueKey(vaultPath);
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
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushAllPendingVaultPersists();
  });
}

async function flushPendingVaultPersist(vaultPath: string | null): Promise<void> {
  if (!vaultPath) return;
  const key = normalizeVaultQueueKey(vaultPath);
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
  const key = normalizeVaultQueueKey(vaultPath);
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
        : '[已执行文档修改]';
    return `${speaker}: ${text}`;
  });
  sections.push(`Recent conversation turns:\n${turnLines.join('\n\n')}`);

  const combined = sections.join('\n\n');
  return truncateHandoffText(combined, 4500);
}

function toCanonicalProviderId(id: string): AgentProviderId {
  if (id === 'codex') return 'codex';
  if (id === 'opencode') return 'opencode';
  if (id === 'tivano') return 'tivano';
  return 'claude';
}

function isDemoVaultPath(vaultPath: string): boolean {
  return (
    !vaultPath ||
    vaultPath === DEMO_VAULT_ROOT ||
    vaultPath.startsWith(`${DEMO_VAULT_ROOT}/`)
  );
}

function normalizePathSeparators(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
}

function toVaultRelativePath(path: string, vaultRoot?: string | null): string {
  const normPath = normalizePathSeparators(path);
  if (!normPath) return '';
  const normVault = vaultRoot ? normalizePathSeparators(vaultRoot) : '';
  if (normVault) {
    if (normPath === normVault) return '';
    const prefix = `${normVault}/`;
    if (normPath.startsWith(prefix)) {
      return normPath.slice(prefix.length);
    }
  }
  return normPath.replace(/^\.\//, '').replace(/^\/+/, '');
}

export function matchesFilePath(
  diffFilePath: string,
  diffRelPath: string,
  targetPath: string,
  vaultRoot?: string | null
): boolean {
  const normDiffFile = normalizePathSeparators(diffFilePath);
  const normDiffRel = normalizePathSeparators(diffRelPath)
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
  const normTarget = normalizePathSeparators(targetPath);
  if (!normTarget) return false;

  if (normDiffFile && normDiffFile === normTarget) return true;

  let effectiveVaultRoot = vaultRoot ? normalizePathSeparators(vaultRoot) : '';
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

  if (normTarget.startsWith('/')) {
    if (effectiveVaultRoot) {
      const prefix = `${effectiveVaultRoot}/`;
      if (!normTarget.startsWith(prefix)) {
        return false;
      }
      const targetRel = normTarget.slice(prefix.length);
      const diffRel =
        normDiffRel || toVaultRelativePath(normDiffFile, effectiveVaultRoot);
      return Boolean(diffRel) && diffRel === targetRel;
    }
    return false;
  }

  const cleanTargetRel = normTarget.replace(/^\.\//, '');
  const diffRel =
    normDiffRel ||
    (effectiveVaultRoot
      ? toVaultRelativePath(normDiffFile, effectiveVaultRoot)
      : '');
  return Boolean(diffRel) && diffRel === cleanTargetRel;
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

function buildWirePrompt(
  prompt: string,
  activePath: string | null,
  chips: ContextChip[]
): string {
  const sections: string[] = [];

  if (activePath) {
    sections.push(`Active document: ${activePath}`);
  }

  for (const chip of chips) {
    const lineRange =
      chip.startLine !== undefined && chip.endLine !== undefined
        ? ` (L${chip.startLine}-L${chip.endLine})`
        : '';
    const details = chip.excerpt ? `\n\`\`\`\n${chip.excerpt}\n\`\`\`` : '';
    sections.push(`Context [${chip.kind}] ${chip.path}${lineRange}${details}`);
  }

  if (sections.length === 0) {
    return prompt;
  }

  return `${sections.join('\n')}\n\nUser instruction:\n${prompt}`;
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

function normalizeTurnDiffsInput(rawDiffs: unknown): FileBlockDiffs[] {
  if (!Array.isArray(rawDiffs)) return [];
  return rawDiffs
    .filter((fd): fd is Record<string, unknown> => Boolean(fd && typeof fd === 'object'))
    .map((fd) => {
      const relPath = typeof fd.relPath === 'string' ? fd.relPath : '';
      const path =
        (typeof fd.path === 'string' && fd.path) ||
        (typeof fd.filePath === 'string' && fd.filePath) ||
        relPath;
      const rawBlocks = Array.isArray(fd.diffs)
        ? fd.diffs
        : Array.isArray(fd.blocks)
          ? fd.blocks
          : [];
      return {
        path,
        relPath,
        diffs: rawBlocks.map((b: Record<string, unknown>, idx: number) => ({
          blockId: typeof b.blockId === 'string' ? b.blockId : undefined,
          blockIndex: typeof b.blockIndex === 'number' ? b.blockIndex : idx,
          kind: (b.kind as 'added' | 'removed' | 'modified') ?? 'modified',
          blockType: (b.blockType as 'markdown' | 'html') ?? 'markdown',
          oldStartByte: typeof b.oldStartByte === 'number' ? b.oldStartByte : 0,
          oldEndByte: typeof b.oldEndByte === 'number' ? b.oldEndByte : 0,
          newStartByte: typeof b.newStartByte === 'number' ? b.newStartByte : 0,
          newEndByte: typeof b.newEndByte === 'number' ? b.newEndByte : 0,
          ...(typeof b.newStartLine === 'number'
            ? { newStartLine: b.newStartLine }
            : {}),
          ...(typeof b.newEndLine === 'number' ? { newEndLine: b.newEndLine } : {}),
          oldText: typeof b.oldText === 'string' ? b.oldText : '',
          newText: typeof b.newText === 'string' ? b.newText : '',
        })),
      };
    });
}

const activeTurnBatchers = new Map<string, ActiveTurnBatcher>();
const permissionSessionById = new Map<string, string>();
let loadVaultSeq = 0;

async function stopAllLiveSessions(
  activeTurnId: string | null,
  sessionIdByProvider: Partial<Record<AgentProviderId, string>>
): Promise<void> {
  if (activeTurnId) {
    const controller = activeTurnBatchers.get(activeTurnId);
    controller?.markTerminated();
    controller?.flush({
      syncConversation: true,
      touchUpdatedAt: true,
    });
    try {
      await bridge.cancelAgentTurn(activeTurnId);
    } catch {
      // Ignore cancellation errors when stopping sessions.
    } finally {
      activeTurnBatchers.get(activeTurnId)?.flush({
        syncConversation: true,
        touchUpdatedAt: true,
      });
      activeTurnBatchers.delete(activeTurnId);
    }
  }

  const sessionIds = Object.values(sessionIdByProvider).filter(
    (sid): sid is string => Boolean(sid)
  );
  for (const sid of sessionIds) {
    try {
      await bridge.stopAgentSession(sid);
    } catch {
      // Ignore already-stopped session errors.
    }
  }
  permissionSessionById.clear();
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
        title:
          existing.title && existing.title !== '新对话'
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
        const normalizeRoot = (p: string) => p.replace(/\/+$/, '') || p;
        if (activeVault && normalizeRoot(payload.vaultRoot) !== normalizeRoot(activeVault)) {
          return;
        }
      }
      useAgentStore.setState((state) => ({
        turnDiffsByTurnId: setTurnDiffsWithCap(
          state.turnDiffsByTurnId,
          payload.turnId,
          payload.diffs
        ),
      }));
    })
    .then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlistenFn = fn;
      }
    });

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
  setAssistantLayout: (layout: AssistantLayoutMode) => void;
  toggleAssistantLayout: () => void;
  setAssistantSidebarWidth: (width: number) => void;
  setCapsuleOpen: (open: boolean) => void;
  promoteCapsuleTurnToSidebar: (turnId: string | null) => void;
  refreshProviders: (options?: { persistPrefs?: boolean }) => Promise<void>;
  setActiveProvider: (id: AgentProviderId) => void;
  setActiveModel: (model: string | null) => void;
  setPermissionMode: (mode: AgentPermissionMode) => void;
  loadVaultConversations: (
    vaultPath: string,
    options?: { preserveLocalIfActive?: boolean }
  ) => Promise<void>;
  startNewConversation: () => Promise<void>;
  switchConversation: (conversationId: string) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
  clearAllVaultConversations: (vaultPath?: string) => Promise<StorageUsageInfo>;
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
  resetChat: () => Promise<void>;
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

export const useAgentStore = create<AgentState>((set, get) => ({
  assistantOpen: initialPrefs.assistantOpen,
  assistantLayout: initialPrefs.assistantLayout,
  assistantSidebarWidth: initialPrefs.assistantSidebarWidth,
  capsuleOpen: false,
  capsuleActiveTurnId: null,
  providers: [],
  activeProvider: initialPrefs.activeProvider,
  modelByProvider: initialPrefs.modelByProvider,
  permissionMode: initialPrefs.permissionMode,
  sessionIdByProvider: {},
  activeConversationId: null,
  conversations: [],
  loadedVaultPath: null,
  pendingHandoffReason: null,
  messages: [],
  activeTurnId: null,
  isStreaming: false,
  contextChips: [],
  turnDiffsByTurnId: {},
  pendingPermissions: [],
  lastError: null,

  openAssistant: (opts?: { persist?: boolean }) => {
    set((state) => {
      const targetTurnId = state.capsuleActiveTurnId;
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
        assistantOpen: true,
        capsuleOpen: false,
        capsuleActiveTurnId: null,
        ...(nextMessages !== state.messages ? { messages: nextMessages } : {}),
        ...(convsChanged ? { conversations: nextConversations } : {}),
        ...(nextLastError !== state.lastError ? { lastError: nextLastError } : {}),
      };
    });
    if (opts?.persist !== false) {
      const state = get();
      saveAgentPrefs({
        providerId: state.activeProvider,
        modelByProvider: state.modelByProvider,
        permissionMode: state.permissionMode,
        assistantLayout: state.assistantLayout,
        assistantOpen: true,
        assistantSidebarWidth: state.assistantSidebarWidth,
      });
    }
    const vaultPath = useVaultStore.getState().vaultPath;
    if (vaultPath && get().loadedVaultPath !== vaultPath) {
      void get().loadVaultConversations(vaultPath, {
        preserveLocalIfActive: true,
      });
    }
  },
  closeAssistant: (opts?: { persist?: boolean }) => {
    set({ assistantOpen: false });
    if (opts?.persist !== false) {
      const state = get();
      saveAgentPrefs({
        providerId: state.activeProvider,
        modelByProvider: state.modelByProvider,
        permissionMode: state.permissionMode,
        assistantLayout: state.assistantLayout,
        assistantOpen: false,
        assistantSidebarWidth: state.assistantSidebarWidth,
      });
    }
  },
  toggleAssistant: () => {
    const willOpen = !get().assistantOpen;
    if (!willOpen) {
      get().closeAssistant();
      return;
    }
    get().openAssistant();
  },
  setAssistantOpen: (open: boolean, opts?: { persist?: boolean }) => {
    if (!open) {
      get().closeAssistant(opts);
      return;
    }
    get().openAssistant(opts);
  },
  setAssistantLayout: (layout: AssistantLayoutMode) => {
    if (!isValidAssistantLayout(layout)) return;
    set({ assistantLayout: layout });
    const state = get();
    saveAgentPrefs({
      providerId: state.activeProvider,
      modelByProvider: state.modelByProvider,
      permissionMode: state.permissionMode,
      assistantLayout: layout,
      assistantOpen: readPersistedAssistantOpen() ?? state.assistantOpen,
      assistantSidebarWidth: state.assistantSidebarWidth,
    });
  },
  toggleAssistantLayout: () => {
    const prev = get();
    const nextLayout: AssistantLayoutMode =
      prev.assistantLayout === 'sidebar' ? 'floating' : 'sidebar';
    set({
      assistantLayout: nextLayout,
      ...(prev.assistantOpen ? { assistantOpen: true } : {}),
    });
    const state = get();
    saveAgentPrefs({
      providerId: state.activeProvider,
      modelByProvider: state.modelByProvider,
      permissionMode: state.permissionMode,
      assistantLayout: nextLayout,
      assistantOpen: prev.assistantOpen
        ? true
        : (readPersistedAssistantOpen() ?? false),
      assistantSidebarWidth: state.assistantSidebarWidth,
    });
  },
  setAssistantSidebarWidth: (width: number) => {
    const clamped = clampAssistantSidebarWidth(width);
    set({ assistantSidebarWidth: clamped });
    const state = get();
    saveAgentPrefs({
      providerId: state.activeProvider,
      modelByProvider: state.modelByProvider,
      permissionMode: state.permissionMode,
      assistantLayout: state.assistantLayout,
      assistantOpen: readPersistedAssistantOpen() ?? state.assistantOpen,
      assistantSidebarWidth: clamped,
    });
  },
  setCapsuleOpen: (open: boolean) => {
    set(
      open
        ? { capsuleOpen: true, assistantOpen: false }
        : { capsuleOpen: false, capsuleActiveTurnId: null }
    );
    if (open) {
      const vaultPath = useVaultStore.getState().vaultPath;
      if (vaultPath && get().loadedVaultPath !== vaultPath) {
        void get().loadVaultConversations(vaultPath, {
          preserveLocalIfActive: true,
        });
      }
    }
  },
  promoteCapsuleTurnToSidebar: (turnId: string | null) => {
    let convsUpdated = false;
    set((state) => {
      const targetTurnId = turnId ?? state.capsuleActiveTurnId;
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
      const nextConversations = targetTurnId
        ? state.conversations.map((conv) => {
            const promoted = promoteMessages(conv.messages);
            if (promoted !== conv.messages) {
              convsUpdated = true;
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
        assistantOpen: true,
        capsuleOpen: false,
        capsuleActiveTurnId: null,
        ...(nextMessages !== state.messages ? { messages: nextMessages } : {}),
        ...(convsUpdated ? { conversations: nextConversations } : {}),
        ...(nextLastError !== state.lastError ? { lastError: nextLastError } : {}),
      };
    });
    const state = get();
    const targetVaultPath = state.loadedVaultPath ?? useVaultStore.getState().vaultPath;
    if (convsUpdated && targetVaultPath && state.activeConversationId) {
      persistConversationsToDisk(
        targetVaultPath,
        state.activeConversationId,
        state.conversations,
        state.activeConversationId
      );
    }
    const vaultPath = useVaultStore.getState().vaultPath;
    if (vaultPath && get().loadedVaultPath !== vaultPath) {
      void get().loadVaultConversations(vaultPath, {
        preserveLocalIfActive: true,
      });
    }
  },

  refreshProviders: async (options?: { persistPrefs?: boolean }) => {
    const providers = await bridge.detectAgents();
    set((state) => {
      const current = providers.find((p) => p.id === state.activeProvider);
      let nextProvider = state.activeProvider;
      if (!current || !current.available) {
        const firstAvailable = providers.find((p) => p.available);
        if (firstAvailable) {
          nextProvider = firstAvailable.id;
        } else if (!current && providers[0]) {
          nextProvider = providers[0].id;
        }
      }
      if (options?.persistPrefs === true && nextProvider !== state.activeProvider) {
        saveAgentPrefs({
          providerId: nextProvider,
          modelByProvider: state.modelByProvider,
          permissionMode: state.permissionMode,
          assistantLayout: state.assistantLayout,
          assistantSidebarWidth: state.assistantSidebarWidth,
        });
      }
      return {
        providers,
        activeProvider: nextProvider,
      };
    });
  },

  loadVaultConversations: async (
    vaultPath: string,
    options?: { preserveLocalIfActive?: boolean }
  ) => {
    if (!vaultPath) return;
    const seq = ++loadVaultSeq;
    const {
      loadedVaultPath: prevLoadedVaultPath,
      activeTurnId,
      sessionIdByProvider,
      conversations: initialConversations,
      messages: initialMessages,
      isStreaming: initialStreaming,
    } = get();

    const preserveLocal = Boolean(
      options?.preserveLocalIfActive &&
        (prevLoadedVaultPath === null || prevLoadedVaultPath === vaultPath)
    );
    const hasInitialLocalActivity =
      preserveLocal &&
      (initialConversations.length > 0 ||
        initialMessages.length > 0 ||
        activeTurnId !== null ||
        initialStreaming);

    if (!hasInitialLocalActivity) {
      await stopAllLiveSessions(activeTurnId, sessionIdByProvider);
      if (seq !== loadVaultSeq) return;

      if (prevLoadedVaultPath) {
        if (activeTurnId) {
          const current = get();
          if (current.activeConversationId) {
            persistConversationsToDisk(
              prevLoadedVaultPath,
              current.activeConversationId,
              current.conversations,
              current.activeConversationId
            );
          }
        }
        await flushPendingVaultPersist(prevLoadedVaultPath);
        if (seq !== loadVaultSeq) return;
      }
    }

    void bridge.pruneVaultSnapshots(vaultPath).catch(() => {
      // Snapshot pruning is non-blocking maintenance.
    });

    let storeData;
    try {
      storeData = await bridge.loadVaultChatSessions(vaultPath);
    } catch {
      storeData = {
        version: 1,
        vaultPath,
        activeSessionId: null,
        sessions: [],
      };
    }
    if (seq !== loadVaultSeq) return;

    const liveState = get();
    const { providers, modelByProvider, permissionMode, contextChips } = liveState;
    const diskConversations = (storeData.sessions ?? []).map((s) =>
      toChatConversation(s, providers)
    );

    const hasLiveLocalActivity =
      preserveLocal &&
      (liveState.loadedVaultPath === null ||
        liveState.loadedVaultPath === vaultPath) &&
      (liveState.conversations.length > 0 ||
        liveState.messages.length > 0 ||
        liveState.activeTurnId !== null ||
        liveState.isStreaming);

    if (hasLiveLocalActivity) {
      const localIds = new Set(liveState.conversations.map((c) => c.id));
      const mergedConversations = [
        ...liveState.conversations,
        ...diskConversations.filter((c) => !localIds.has(c.id)),
      ];
      set({
        loadedVaultPath: vaultPath,
        conversations: mergedConversations,
      });
      return;
    }

    const conversations = diskConversations;
    const activeConv = storeData.activeSessionId
      ? (conversations.find((c) => c.id === storeData.activeSessionId) ??
        conversations[0] ??
        null)
      : null;

    const vaultState = useVaultStore.getState();
    const targetActivePath =
      vaultState.vaultPath === vaultPath ? vaultState.activePath : null;
    const dropTransient =
      prevLoadedVaultPath !== null && prevLoadedVaultPath !== vaultPath;
    const nextContextChips = syncActiveDocContextChips(
      contextChips,
      targetActivePath,
      dropTransient
    );

    if (activeConv) {
      const convProviderInfo = providers.find(
        (p) => p.id === activeConv.providerId
      );
      const isConvProviderAvailable =
        providers.length === 0 || Boolean(convProviderInfo?.available);
      const resolvedProvider: AgentProviderId = isConvProviderAvailable
        ? activeConv.providerId
        : (() => {
            const currentInfo = providers.find(
              (p) => p.id === liveState.activeProvider
            );
            if (currentInfo?.available) return liveState.activeProvider;
            const firstAvailable = providers.find((p) => p.available);
            return firstAvailable?.id ?? liveState.activeProvider;
          })();
      const nextModelByProvider: Partial<Record<AgentProviderId, string | null>> = {
        ...modelByProvider,
        [activeConv.providerId]: activeConv.model,
      };
      if (isConvProviderAvailable) {
        saveAgentPrefs({
          providerId: resolvedProvider,
          modelByProvider: nextModelByProvider,
          permissionMode,
          assistantLayout: liveState.assistantLayout,
          assistantSidebarWidth: liveState.assistantSidebarWidth,
        });
      }
      set({
        loadedVaultPath: vaultPath,
        conversations,
        activeConversationId: activeConv.id,
        messages: [...activeConv.messages],
        activeProvider: resolvedProvider,
        modelByProvider: nextModelByProvider,
        sessionIdByProvider: {},
        activeTurnId: null,
        capsuleActiveTurnId: null,
        isStreaming: false,
        pendingHandoffReason:
          resolvedProvider !== activeConv.providerId &&
          activeConv.messages.length > 0
            ? 'provider_switch'
            : null,
        turnDiffsByTurnId: {},
        pendingPermissions: [],
        lastError: null,
        contextChips: nextContextChips,
      });
    } else {
      set({
        loadedVaultPath: vaultPath,
        conversations,
        activeConversationId: null,
        messages: [],
        sessionIdByProvider: {},
        activeTurnId: null,
        capsuleActiveTurnId: null,
        isStreaming: false,
        pendingHandoffReason: null,
        turnDiffsByTurnId: {},
        pendingPermissions: [],
        lastError: null,
        contextChips: nextContextChips,
      });
    }
  },

  startNewConversation: async () => {
    if (get().isStreaming) return;
    const initialTurnId = get().activeTurnId;
    if (initialTurnId) {
      activeTurnBatchers.get(initialTurnId)?.flush({
        syncConversation: true,
        touchUpdatedAt: true,
      });
    }

    const {
      activeTurnId,
      sessionIdByProvider,
      activeConversationId: initialConvId,
      loadedVaultPath: initialVaultPath,
    } = get();
    const originVaultPath = initialVaultPath ?? useVaultStore.getState().vaultPath;

    await stopAllLiveSessions(activeTurnId, sessionIdByProvider);

    const live = get();
    if (live.isStreaming) return;
    if (
      originVaultPath &&
      live.loadedVaultPath &&
      normalizeVaultQueueKey(live.loadedVaultPath) !==
        normalizeVaultQueueKey(originVaultPath)
    ) {
      return;
    }
    if (live.activeConversationId !== initialConvId) {
      return;
    }

    const targetVaultPath = live.loadedVaultPath ?? useVaultStore.getState().vaultPath;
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
        state.messages.length > 0
          ? (state.activeConversationId ?? nextConversations[0]?.id ?? null)
          : null;
      return {
        conversations: nextConversations,
        activeConversationId: null,
        sessionIdByProvider: {},
        messages: [],
        activeTurnId: null,
        capsuleActiveTurnId: null,
        isStreaming: false,
        pendingHandoffReason: null,
        turnDiffsByTurnId: {},
        pendingPermissions: [],
        lastError: null,
        contextChips: state.contextChips.filter((c) => c.kind === 'active_doc'),
      };
    });

    if (targetVaultPath) {
      persistConversationsToDisk(
        targetVaultPath,
        null,
        persistedConversations,
        changedSessionId
      );
    }
  },

  switchConversation: async (conversationId: string) => {
    const initial = get();
    if (initial.isStreaming) return;
    if (conversationId === initial.activeConversationId) return;
    if (!initial.conversations.some((c) => c.id === conversationId)) return;

    const originVaultPath =
      initial.loadedVaultPath ?? useVaultStore.getState().vaultPath;

    await stopAllLiveSessions(initial.activeTurnId, initial.sessionIdByProvider);

    const live = get();
    if (live.isStreaming) return;
    if (
      originVaultPath &&
      live.loadedVaultPath &&
      normalizeVaultQueueKey(live.loadedVaultPath) !==
        normalizeVaultQueueKey(originVaultPath)
    ) {
      return;
    }
    const target = live.conversations.find((c) => c.id === conversationId);
    if (!target) return;

    const nextModelByProvider: Partial<Record<AgentProviderId, string | null>> = {
      ...live.modelByProvider,
      [target.providerId]: target.model ?? null,
    };
    saveAgentPrefs({
      providerId: target.providerId,
      modelByProvider: nextModelByProvider,
      permissionMode: live.permissionMode,
      assistantLayout: live.assistantLayout,
      assistantSidebarWidth: live.assistantSidebarWidth,
    });

    const targetVaultPath = live.loadedVaultPath ?? useVaultStore.getState().vaultPath;
    if (targetVaultPath) {
      persistConversationsToDisk(
        targetVaultPath,
        target.id,
        live.conversations,
        target.id
      );
    }

    set((state) => {
      const liveTarget = state.conversations.find((c) => c.id === conversationId);
      if (!liveTarget) return {};
      return {
        activeConversationId: liveTarget.id,
        messages: [...liveTarget.messages],
        activeProvider: liveTarget.providerId,
        modelByProvider: {
          ...state.modelByProvider,
          [liveTarget.providerId]: liveTarget.model ?? null,
        },
        sessionIdByProvider: {},
        activeTurnId: null,
        capsuleActiveTurnId: null,
        isStreaming: false,
        pendingHandoffReason: null,
        turnDiffsByTurnId: {},
        pendingPermissions: [],
        lastError: null,
        contextChips: state.contextChips.filter((c) => c.kind === 'active_doc'),
      };
    });
  },

  deleteConversation: async (conversationId: string) => {
    if (get().isStreaming) return;
    const initial = get();
    if (!initial.conversations.some((c) => c.id === conversationId)) return;

    const originVaultPath =
      initial.loadedVaultPath ?? useVaultStore.getState().vaultPath;
    const wasDeletingActive = initial.activeConversationId === conversationId;
    if (wasDeletingActive) {
      await stopAllLiveSessions(initial.activeTurnId, initial.sessionIdByProvider);
    }

    const live = get();
    if (live.isStreaming) return;
    if (
      originVaultPath &&
      live.loadedVaultPath &&
      normalizeVaultQueueKey(live.loadedVaultPath) !==
        normalizeVaultQueueKey(originVaultPath)
    ) {
      return;
    }
    if (!live.conversations.some((c) => c.id === conversationId)) return;

    const targetVaultPath = live.loadedVaultPath ?? useVaultStore.getState().vaultPath;

    bridge.invalidateCachedAgentSessions({
      conversationKey: conversationId,
      ...(targetVaultPath ? { vaultPath: targetVaultPath } : {}),
    });

    let persistedConversations: ChatConversation[] = live.conversations;
    let persistedActiveId: string | null = live.activeConversationId;

    set((state) => {
      const nextConversations = state.conversations.filter(
        (c) => c.id !== conversationId
      );
      const isDeletingActive = state.activeConversationId === conversationId;
      persistedConversations = nextConversations;
      persistedActiveId = isDeletingActive ? null : state.activeConversationId;

      if (isDeletingActive) {
        return {
          conversations: nextConversations,
          activeConversationId: null,
          sessionIdByProvider: {},
          messages: [],
          activeTurnId: null,
          capsuleActiveTurnId: null,
          isStreaming: false,
          pendingHandoffReason: null,
          turnDiffsByTurnId: {},
          pendingPermissions: [],
          lastError: null,
          contextChips: state.contextChips.filter((c) => c.kind === 'active_doc'),
        };
      }
      return {
        conversations: nextConversations,
      };
    });

    if (targetVaultPath) {
      persistConversationsToDisk(
        targetVaultPath,
        persistedActiveId,
        persistedConversations
      );
    }
  },

  clearAllVaultConversations: async (vaultPath?: string) => {
    const { loadedVaultPath, activeTurnId, sessionIdByProvider } = get();
    const targetVaultPath =
      vaultPath ?? loadedVaultPath ?? useVaultStore.getState().vaultPath;
    const affectsLoadedVault =
      !targetVaultPath ||
      !loadedVaultPath ||
      normalizeVaultQueueKey(targetVaultPath) ===
        normalizeVaultQueueKey(loadedVaultPath);

    if (affectsLoadedVault) {
      await stopAllLiveSessions(activeTurnId, sessionIdByProvider);
      bridge.invalidateCachedAgentSessions(
        targetVaultPath ? { vaultPath: targetVaultPath } : undefined
      );
    }

    let usage!: StorageUsageInfo;
    if (targetVaultPath) {
      const key = normalizeVaultQueueKey(targetVaultPath);
      cancelPendingVaultPersist(key);
      vaultPersistGenerations.set(key, (vaultPersistGenerations.get(key) ?? 0) + 1);
      await enqueueVaultPersistTask(targetVaultPath, async () => {
        usage = await bridge.clearChatHistoryStorage(targetVaultPath);
      });
    } else {
      for (const key of Array.from(pendingVaultPersists.keys())) {
        cancelPendingVaultPersist(key);
      }
      for (const [key, gen] of vaultPersistGenerations.entries()) {
        vaultPersistGenerations.set(key, gen + 1);
      }
      await Promise.allSettled(Array.from(vaultPersistChains.values()));
      usage = await bridge.clearChatHistoryStorage(null);
    }

    const liveLoadedVault = get().loadedVaultPath;
    if (
      !targetVaultPath ||
      !liveLoadedVault ||
      normalizeVaultQueueKey(targetVaultPath) ===
        normalizeVaultQueueKey(liveLoadedVault)
    ) {
      set({
        conversations: [],
        activeConversationId: null,
        sessionIdByProvider: {},
        messages: [],
        activeTurnId: null,
        capsuleActiveTurnId: null,
        isStreaming: false,
        pendingHandoffReason: null,
        turnDiffsByTurnId: {},
        pendingPermissions: [],
        lastError: null,
      });
    }

    return usage;
  },

  setActiveProvider: (id: AgentProviderId) => {
    if (get().isStreaming) return;
    const prevProvider = get().activeProvider;
    if (id === prevProvider) return;
    const activeTurnId = get().activeTurnId;
    if (activeTurnId) {
      activeTurnBatchers.get(activeTurnId)?.flush();
    }
    const {
      providers,
      modelByProvider,
      permissionMode,
      sessionIdByProvider,
      messages,
      activeConversationId,
      conversations,
      loadedVaultPath,
    } = get();

    const targetVaultPath = loadedVaultPath ?? useVaultStore.getState().vaultPath;
    const oldSessionId = sessionIdByProvider[prevProvider];
    const nextSessions = { ...sessionIdByProvider };
    delete nextSessions[prevProvider];
    if (oldSessionId) {
      void bridge.stopAgentSession(oldSessionId).catch(() => {
        // Ignore already-stopped session errors when switching providers.
      });
    }
    bridge.invalidateCachedAgentSessions({
      providerId: prevProvider,
      ...(targetVaultPath ? { vaultPath: targetVaultPath } : {}),
      ...(activeConversationId ? { conversationKey: activeConversationId } : {}),
    });

    saveAgentPrefs({
      providerId: id,
      modelByProvider,
      permissionMode,
      assistantLayout: get().assistantLayout,
      assistantSidebarWidth: get().assistantSidebarWidth,
    });
    const nextProviderModel = modelByProvider[id] ?? null;

    if (messages.length === 0) {
      const nextConversations = activeConversationId
        ? conversations.map((conv) =>
            conv.id === activeConversationId
              ? {
                  ...conv,
                  providerId: id,
                  model: nextProviderModel,
                  updatedAt: Date.now(),
                }
              : conv
          )
        : conversations;
      set({
        activeProvider: id,
        sessionIdByProvider: nextSessions,
        conversations: nextConversations,
      });
      return;
    }

    const providerLabel = getProviderDisplayLabel(id, providers);
    const noticeMsg = createSystemNoticeMessage(
      'provider_switch',
      `已切换至 ${providerLabel} · 已携带前文上下文续聊`
    );
    const nextMessages = [...messages, noticeMsg];
    const nextConversations = activeConversationId
      ? conversations.map((conv) =>
          conv.id === activeConversationId
            ? {
                ...conv,
                providerId: id,
                model: nextProviderModel,
                updatedAt: Date.now(),
                messages: nextMessages,
              }
            : conv
        )
      : conversations;

    set({
      activeProvider: id,
      sessionIdByProvider: nextSessions,
      messages: nextMessages,
      conversations: nextConversations,
      pendingHandoffReason: 'provider_switch',
    });

    if (targetVaultPath && activeConversationId) {
      persistConversationsToDisk(
        targetVaultPath,
        activeConversationId,
        nextConversations,
        activeConversationId
      );
    }
  },

  setActiveModel: (model: string | null) => {
    const pre = get();
    if (pre.isStreaming) return;
    const sanitized = sanitizeModelForProvider(
      pre.activeProvider,
      model,
      pre.providers
    );
    const prevModel = pre.modelByProvider[pre.activeProvider] ?? null;
    if (prevModel === sanitized) return;
    if (pre.activeTurnId) {
      activeTurnBatchers.get(pre.activeTurnId)?.flush();
    }
    const {
      activeProvider,
      providers,
      modelByProvider,
      permissionMode,
      sessionIdByProvider,
      messages,
      activeConversationId,
      conversations,
      loadedVaultPath,
    } = get();

    const targetVaultPath = loadedVaultPath ?? useVaultStore.getState().vaultPath;
    const nextModelMap: Partial<Record<AgentProviderId, string | null>> = {
      ...modelByProvider,
      [activeProvider]: sanitized,
    };
    saveAgentPrefs({
      providerId: activeProvider,
      modelByProvider: nextModelMap,
      permissionMode,
      assistantLayout: get().assistantLayout,
      assistantSidebarWidth: get().assistantSidebarWidth,
    });

    // Always stop/invalidate old live session + tauriSessions cache on model change
    // so the next turn launches cleanly with the newly selected model.
    const oldSessionId = sessionIdByProvider[activeProvider];
    const nextSessions = { ...sessionIdByProvider };
    delete nextSessions[activeProvider];
    if (oldSessionId) {
      void bridge.stopAgentSession(oldSessionId).catch(() => {
        // Ignore already-stopped session errors when switching models.
      });
    }
    bridge.invalidateCachedAgentSessions({
      providerId: activeProvider,
      ...(targetVaultPath ? { vaultPath: targetVaultPath } : {}),
      ...(activeConversationId ? { conversationKey: activeConversationId } : {}),
    });

    if (messages.length === 0) {
      const nextConversations = activeConversationId
        ? conversations.map((conv) => {
            if (conv.id !== activeConversationId) return conv;
            const nextExt = { ...conv.externalSessionIds };
            delete nextExt[activeProvider];
            return {
              ...conv,
              model: sanitized,
              externalSessionIds: nextExt,
              updatedAt: Date.now(),
            };
          })
        : conversations;
      set({
        modelByProvider: nextModelMap,
        sessionIdByProvider: nextSessions,
        conversations: nextConversations,
      });
      return;
    }

    const modelLabel = getModelDisplayLabel(activeProvider, sanitized, providers);
    const supportsSwitch = supportsInPlaceModelSwitch(activeProvider, providers);

    if (supportsSwitch) {
      const noticeMsg = createSystemNoticeMessage(
        'model_switch',
        `已切换为 ${modelLabel}，继续当前对话`
      );
      const nextMessages = [...messages, noticeMsg];
      const nextConversations = activeConversationId
        ? conversations.map((conv) =>
            conv.id === activeConversationId
              ? {
                  ...conv,
                  model: sanitized,
                  updatedAt: Date.now(),
                  messages: nextMessages,
                }
              : conv
          )
        : conversations;

      set({
        modelByProvider: nextModelMap,
        sessionIdByProvider: nextSessions,
        messages: nextMessages,
        conversations: nextConversations,
      });

      if (targetVaultPath && activeConversationId) {
        persistConversationsToDisk(
          targetVaultPath,
          activeConversationId,
          nextConversations,
          activeConversationId
        );
      }
      return;
    }

    const noticeMsg = createSystemNoticeMessage(
      'model_switch',
      `已切换为 ${modelLabel} · 下轮将携带前文上下文续聊`
    );
    const nextMessages = [...messages, noticeMsg];
    const nextConversations = activeConversationId
      ? conversations.map((conv) => {
          if (conv.id !== activeConversationId) return conv;
          const nextExt = { ...conv.externalSessionIds };
          delete nextExt[activeProvider];
          return {
            ...conv,
            model: sanitized,
            updatedAt: Date.now(),
            externalSessionIds: nextExt,
            messages: nextMessages,
          };
        })
      : conversations;

    set({
      modelByProvider: nextModelMap,
      sessionIdByProvider: nextSessions,
      messages: nextMessages,
      conversations: nextConversations,
      pendingHandoffReason: 'provider_switch',
    });

    if (targetVaultPath && activeConversationId) {
      persistConversationsToDisk(
        targetVaultPath,
        activeConversationId,
        nextConversations,
        activeConversationId
      );
    }
  },

  setPermissionMode: (mode: AgentPermissionMode) => {
    const pre = get();
    if (pre.isStreaming) return;
    if (!isValidPermissionMode(mode) || mode === pre.permissionMode) return;
    if (pre.activeTurnId) {
      activeTurnBatchers.get(pre.activeTurnId)?.flush();
    }

    const {
      activeProvider,
      providers,
      modelByProvider,
      sessionIdByProvider,
      messages,
      activeConversationId,
      conversations,
      loadedVaultPath,
    } = get();

    const targetVaultPath = loadedVaultPath ?? useVaultStore.getState().vaultPath;
    saveAgentPrefs({
      providerId: activeProvider,
      modelByProvider,
      permissionMode: mode,
      assistantLayout: get().assistantLayout,
      assistantSidebarWidth: get().assistantSidebarWidth,
    });

    const liveSessionIds = Object.values(sessionIdByProvider).filter(
      (sid): sid is string => Boolean(sid)
    );
    for (const sid of liveSessionIds) {
      void bridge.stopAgentSession(sid).catch(() => {
        // Ignore already-stopped session errors when switching permission mode.
      });
    }
    bridge.invalidateCachedAgentSessions(
      targetVaultPath ? { vaultPath: targetVaultPath } : undefined
    );

    const changedConvIds: string[] = [];
    const nextConversations = conversations.map((conv) => {
      let extChanged = false;
      const nextExt = { ...conv.externalSessionIds };
      for (const pid of ['claude', 'codex', 'opencode', 'tivano'] as AgentProviderId[]) {
        if (pid in nextExt && !canProviderSwitchPermissionInPlace(pid, providers)) {
          delete nextExt[pid];
          extChanged = true;
        }
      }
      const modeChanged = conv.permissionMode !== mode;
      if (!extChanged && !modeChanged) {
        return conv;
      }
      changedConvIds.push(conv.id);
      return {
        ...conv,
        externalSessionIds: extChanged ? nextExt : conv.externalSessionIds,
        permissionMode: mode,
        ...(extChanged ? { updatedAt: Date.now() } : {}),
      };
    });

    const needsHandoff =
      messages.length > 0 && !canProviderSwitchPermissionInPlace(activeProvider, providers);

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

  addContextChip: (chip: ContextChip) =>
    set((state) => {
      const existingIdx = state.contextChips.findIndex((c) => c.id === chip.id);
      if (existingIdx >= 0) {
        const next = [...state.contextChips];
        next[existingIdx] = chip;
        return { contextChips: next };
      }
      return { contextChips: [...state.contextChips, chip] };
    }),

  removeContextChip: (id: string) =>
    set((state) => ({
      contextChips: state.contextChips.filter((c) => c.id !== id),
    })),

  clearTransientChips: () =>
    set((state) => ({
      contextChips: state.contextChips.filter((c) => c.kind === 'active_doc'),
    })),

  sendPrompt: async (
    rawText: string,
    options?: SendPromptOptions
  ): Promise<string | null> => {
    const trimmed = rawText.trim();
    if (!trimmed || get().isStreaming) return null;

    const surface: AgentSurface =
      options?.surface === 'capsule' ? 'capsule' : 'sidebar';
    const turnId = generateId('turn');

    // Synchronously lock streaming state and bind/clear capsuleActiveTurnId on mint.
    set({
      activeTurnId: turnId,
      isStreaming: true,
      lastError: null,
      capsuleActiveTurnId: surface === 'capsule' ? turnId : null,
    });

    // Flush mounted editor buffers and dirty open tabs to disk before snapshotting/sending.
    try {
      await useVaultStore.getState().flushDirtyBeforeAiTurn();
    } catch (err) {
      if (get().activeTurnId !== turnId) {
        return null;
      }
      const errorMessage = formatAgentError(err);
      set((state) => ({
        isStreaming: state.activeTurnId === turnId ? false : state.isStreaming,
        activeTurnId: state.activeTurnId === turnId ? null : state.activeTurnId,
        capsuleActiveTurnId:
          state.capsuleActiveTurnId === turnId ? null : state.capsuleActiveTurnId,
        lastError: {
          message: errorMessage || '保存未保存的文档更改失败，已取消发送',
          recoverable: true,
          turnId,
          retryPrompt: trimmed,
          ...(options?.overrideChips !== undefined
            ? { retryChips: [...options.overrideChips] }
            : {}),
          retrySurface: surface,
        },
      }));
      return null;
    }

    if (get().activeTurnId !== turnId) {
      return null;
    }

    const vaultState = useVaultStore.getState();
    const { vaultPath, activePath } = vaultState;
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
    const activePermissionMode: AgentPermissionMode = supportsProviderFullAccess(
      activeProvider,
      providers
    )
      ? rawPermissionMode
      : 'vault_only';
    const targetVaultPath = loadedVaultPath || vaultPath;
    const activeModel = modelByProvider[activeProvider] ?? null;

    const hasOverrideChips = options?.overrideChips !== undefined;
    const effectiveChips: ContextChip[] = hasOverrideChips
      ? (() => {
          const override = options.overrideChips ?? [];
          const activeDocChip = contextChips.find((c) => c.kind === 'active_doc');
          const includeActiveDoc =
            activeDocChip !== undefined &&
            !override.some((c) => c.kind === 'active_doc' || c.id === activeDocChip.id);
          return includeActiveDoc ? [activeDocChip, ...override] : [...override];
        })()
      : contextChips;

    const hasActiveDocChip = effectiveChips.some((c) => c.kind === 'active_doc');
    const effectiveActivePath = hasActiveDocChip ? activePath : null;

    if (!bridge.isTauriRuntime() || isDemoVaultPath(vaultPath)) {
      const snapshotPaths = new Set<string>();
      if (activePath) snapshotPaths.add(activePath);
      for (const chip of effectiveChips) {
        if (chip.path) snapshotPaths.add(chip.path);
      }
      await bridge.captureTurnSnapshot(turnId, Array.from(snapshotPaths));
      if (get().activeTurnId !== turnId) {
        return null;
      }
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

    const wirePrompt = buildWirePrompt(trimmed, effectiveActivePath, effectiveChips);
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
      ? conversations.map((c) => {
          if (c.id !== convId) return c;
          const nextExt = hasStalePermissionSession
            ? (() => {
                const copy = { ...c.externalSessionIds };
                delete copy[activeProvider];
                return copy;
              })()
            : c.externalSessionIds;
          return {
            ...c,
            title:
              c.title && c.title !== '新对话'
                ? c.title
                : deriveConversationTitle(nextMessages),
            updatedAt: now,
            providerId: activeProvider,
            model: activeModel,
            externalSessionIds: nextExt,
            permissionMode: activePermissionMode,
            associatedDocs: nextAssociatedDocs,
            messages: nextMessages,
          };
        })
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

    if (!hasOverrideChips) {
      get().clearTransientChips();
    }

    const touchedPaths = new Set<string>();
    let turnTerminated = false;

    const clearTurnPermissions = (state: AgentState): PermissionRequestItem[] => {
      const removed = state.pendingPermissions.filter((p) => p.turnId === turnId);
      if (removed.length === 0) return state.pendingPermissions;
      for (const item of removed) {
        permissionSessionById.delete(item.requestId);
      }
      return state.pendingPermissions.filter((p) => p.turnId !== turnId);
    };

    const persistIfSameVault = () => {
      if (!targetVaultPath) return;
      const state = get();
      if (state.loadedVaultPath && state.loadedVaultPath !== targetVaultPath) {
        return;
      }
      persistConversationsToDisk(
        targetVaultPath,
        state.activeConversationId,
        state.conversations,
        convId
      );
    };

    const updateAssistantMessage = (
      updater: ((msg: AgentMessage) => AgentMessage) | null,
      opts?: { touchUpdatedAt?: boolean; syncConversation?: boolean }
    ) => {
      const touchUpdatedAt = opts?.touchUpdatedAt ?? false;
      const syncConversation = opts?.syncConversation ?? false;
      set((state) => {
        if (state.loadedVaultPath && targetVaultPath && state.loadedVaultPath !== targetVaultPath) {
          return {};
        }
        const isCurrentActive = state.activeConversationId === convId;
        const nextActiveMessages = isCurrentActive
          ? updater
            ? replaceMessageById(state.messages, assistantMessageId, updater) ??
              state.messages
            : state.messages
          : null;

        const shouldUpdateConversations = syncConversation || !isCurrentActive;
        if (!shouldUpdateConversations) {
          if (!nextActiveMessages || nextActiveMessages === state.messages) {
            return {};
          }
          return { messages: nextActiveMessages };
        }

        let convChanged = false;
        const nextConversations = state.conversations.map((conv) => {
          if (conv.id !== convId) return conv;
          const nextConvMessages = isCurrentActive
            ? (nextActiveMessages ?? state.messages)
            : updater
              ? replaceMessageById(conv.messages, assistantMessageId, updater) ??
                conv.messages
              : conv.messages;
          if (!touchUpdatedAt && nextConvMessages === conv.messages) {
            return conv;
          }
          convChanged = true;
          return {
            ...conv,
            ...(touchUpdatedAt ? { updatedAt: Date.now() } : {}),
            messages: nextConvMessages,
          };
        });

        const patch: Partial<AgentState> = {};
        if (convChanged) {
          patch.conversations = nextConversations;
        }
        if (
          isCurrentActive &&
          nextActiveMessages &&
          nextActiveMessages !== state.messages
        ) {
          patch.messages = nextActiveMessages;
        }
        return patch;
      });
    };

    let pendingTextDelta = '';
    let pendingThinkingDelta = '';
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const clearScheduledFlush = () => {
      if (flushTimer === null) return;
      clearTimeout(flushTimer);
      flushTimer = null;
    };

    const flushPendingDeltas = (opts?: {
      syncConversation?: boolean;
      touchUpdatedAt?: boolean;
    }) => {
      clearScheduledFlush();
      const textDelta = pendingTextDelta;
      const thinkingDelta = pendingThinkingDelta;
      pendingTextDelta = '';
      pendingThinkingDelta = '';

      if (textDelta || thinkingDelta) {
        updateAssistantMessage(
          (msg) => ({
            ...msg,
            ...(thinkingDelta
              ? { thinking: (msg.thinking ?? '') + thinkingDelta }
              : {}),
            ...(textDelta
              ? { displayContent: msg.displayContent + textDelta }
              : {}),
          }),
          opts
        );
      } else if (opts?.syncConversation) {
        updateAssistantMessage(null, opts);
      }
    };

    const scheduleDeltaFlush = () => {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushPendingDeltas();
      }, DELTA_FLUSH_INTERVAL_MS);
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
      vaultPath,
      prompt: wirePrompt,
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

    const handleEvent = (ev: UnifiedAgentEvent) => {
      if (turnTerminated) {
        return;
      }
      if (isTurnScopedEvent(ev)) {
        if (!('turnId' in ev) || ev.turnId !== turnId) {
          return;
        }
      }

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
          const canonicalId = toCanonicalProviderId(ev.providerId);
          currentTurnSessionId = ev.sessionId;
          set((state) => {
            if (state.activeConversationId !== convId) {
              return {};
            }
            if ((state.modelByProvider[canonicalId] ?? null) !== activeModel) {
              return {};
            }
            const currentEffectiveMode: AgentPermissionMode =
              supportsProviderFullAccess(canonicalId, state.providers)
                ? state.permissionMode
                : 'vault_only';
            if (currentEffectiveMode !== activePermissionMode) {
              return {};
            }
            return {
              sessionIdByProvider: {
                ...state.sessionIdByProvider,
                [canonicalId]: ev.sessionId,
              },
            };
          });
          break;
        }
        case 'external_session_bound': {
          const canonicalId = toCanonicalProviderId(ev.providerId);
          if (!ev.externalSessionId) break;
          set((state) => {
            if (state.loadedVaultPath && targetVaultPath && state.loadedVaultPath !== targetVaultPath) {
              return {};
            }
            const isCurrentActive = state.activeConversationId === convId;
            return {
              conversations: state.conversations.map((conv) =>
                conv.id === convId
                  ? {
                      ...conv,
                      updatedAt: Date.now(),
                      externalSessionIds: {
                        ...conv.externalSessionIds,
                        [canonicalId]: ev.externalSessionId,
                      },
                      messages: isCurrentActive ? state.messages : conv.messages,
                    }
                  : conv
              ),
            };
          });
          persistIfSameVault();
          break;
        }
        case 'external_session_cleared': {
          const canonicalId = toCanonicalProviderId(ev.providerId);
          const autoRecovered = Boolean(
            ev.reason &&
              (ev.reason.includes('retrying') ||
                ev.reason.startsWith('session/load failed'))
          );
          const noticeMsg = createSystemNoticeMessage(
            'session_expired',
            autoRecovered
              ? '原 Agent 会话已过期，已自动携带前文摘要续聊'
              : '原 Agent 会话已过期，下次提问将携带前文摘要续聊'
          );
          const insertNotice = (list: AgentMessage[]) => {
            const idx = list.findIndex((m) => m.id === assistantMessageId);
            if (idx >= 0) {
              return [...list.slice(0, idx), noticeMsg, ...list.slice(idx)];
            }
            return [...list, noticeMsg];
          };
          set((state) => {
            if (state.loadedVaultPath && targetVaultPath && state.loadedVaultPath !== targetVaultPath) {
              return {};
            }
            const isCurrentActive = state.activeConversationId === convId;
            const nextActiveMessages = isCurrentActive
              ? insertNotice(state.messages)
              : state.messages;
            const nextConversations = state.conversations.map((conv) => {
              if (conv.id !== convId) return conv;
              const nextExt = { ...conv.externalSessionIds };
              delete nextExt[canonicalId];
              return {
                ...conv,
                updatedAt: Date.now(),
                externalSessionIds: nextExt,
                messages: isCurrentActive
                  ? nextActiveMessages
                  : insertNotice(conv.messages),
              };
            });
            const nextSessions = { ...state.sessionIdByProvider };
            if (!autoRecovered && isCurrentActive && nextSessions[canonicalId] === ev.sessionId) {
              delete nextSessions[canonicalId];
            }
            return {
              conversations: nextConversations,
              ...(isCurrentActive
                ? {
                    messages: nextActiveMessages,
                    ...(autoRecovered
                      ? {}
                      : {
                          pendingHandoffReason: 'session_expired' as const,
                          sessionIdByProvider: nextSessions,
                        }),
                  }
                : {}),
            };
          });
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
          const summary =
            typeof ev.summary === 'string' && ev.summary.trim().length > 0
              ? ev.summary
              : undefined;
          updateAssistantMessage((msg) => ({
            ...msg,
            toolCalls: (msg.toolCalls ?? []).map((tc) =>
              tc.callId === ev.callId
                ? {
                    ...tc,
                    done: true,
                    ok: ev.ok,
                    ...(summary !== undefined ? { summary } : {}),
                  }
                : tc
            ),
          }));
          break;
        }
        case 'permission_request': {
          const sid =
            currentTurnSessionId ??
            get().sessionIdByProvider[activeProvider] ??
            '';
          if (sid) {
            permissionSessionById.set(ev.requestId, sid);
          }
          const item: PermissionRequestItem = {
            turnId: ev.turnId,
            requestId: ev.requestId,
            action: ev.action,
            target: ev.target,
            detail: ev.detail,
            sessionId: sid,
            status: 'pending',
          };
          updateAssistantMessage((msg) =>
            msg.surface === 'capsule' ? { ...msg, surface: 'sidebar' } : msg
          );
          set((state) => ({
            assistantOpen: true,
            capsuleOpen: false,
            capsuleActiveTurnId: null,
            pendingPermissions: [
              ...state.pendingPermissions.filter(
                (p) => p.requestId !== ev.requestId
              ),
              item,
            ],
          }));
          break;
        }
        case 'file_touched': {
          const touched = ev.path.trim();
          if (touched) {
            set((state) => {
              if (
                state.loadedVaultPath &&
                targetVaultPath &&
                state.loadedVaultPath !== targetVaultPath
              ) {
                return {};
              }
              let changed = false;
              const nextConversations = state.conversations.map((conv) => {
                if (conv.id !== convId) return conv;
                if (conv.associatedDocs.includes(touched)) return conv;
                changed = true;
                return {
                  ...conv,
                  associatedDocs: [...conv.associatedDocs, touched],
                };
              });
              return changed ? { conversations: nextConversations } : {};
            });
          }
          if (ev.kind !== 'read') {
            touchedPaths.add(ev.path);
            updateAssistantMessage((msg) => ({
              ...msg,
              canRevert: true,
            }));
          }
          break;
        }
        case 'turn_diffs': {
          const activeVault = targetVaultPath || useVaultStore.getState().vaultPath;
          const normalizeRoot = (p: string) => p.replace(/\/+$/, '') || p;
          if (
            ev.vaultRoot &&
            activeVault &&
            normalizeRoot(ev.vaultRoot) !== normalizeRoot(activeVault)
          ) {
            break;
          }
          const normalizedDiffs = normalizeTurnDiffsInput(ev.diffs);
          set((state) => ({
            turnDiffsByTurnId: setTurnDiffsWithCap(
              state.turnDiffsByTurnId,
              turnId,
              normalizedDiffs
            ),
          }));
          if (normalizedDiffs.some((fd) => fd.diffs.length > 0)) {
            updateAssistantMessage((msg) => ({
              ...msg,
              canRevert: true,
            }));
          }
          break;
        }
        case 'turn_complete': {
          turnTerminated = true;
          const turnDiffs = get().turnDiffsByTurnId[turnId] ?? [];
          const hasDiffs = turnDiffs.some((fd) => fd.diffs.length > 0);
          const modified = touchedPaths.size > 0 || hasDiffs;
          updateAssistantMessage(
            (msg) => {
              const hasContent = msg.displayContent.trim().length > 0;
              const isEmpty = !hasContent && !modified;
              const hasPendingTools = Boolean(msg.toolCalls?.some((tc) => !tc.done));
              const finalizedTools = hasPendingTools
                ? (msg.toolCalls ?? []).map((tc) =>
                    tc.done ? tc : { ...tc, done: true, ok: true }
                  )
                : msg.toolCalls;
              return {
                ...msg,
                ...(hasPendingTools ? { toolCalls: finalizedTools } : {}),
                canRevert: modified || msg.canRevert,
                turnStatus: isEmpty ? 'empty' : 'complete',
              };
            },
            { touchUpdatedAt: true, syncConversation: true }
          );
          activeTurnBatchers.delete(turnId);
          set((state) => {
            const nextPermissions = clearTurnPermissions(state);
            const patch: Partial<AgentState> = {};
            if (nextPermissions !== state.pendingPermissions) {
              patch.pendingPermissions = nextPermissions;
            }
            if (state.activeTurnId === turnId) {
              patch.activeTurnId = null;
              patch.isStreaming = false;
            }
            return patch;
          });
          persistIfSameVault();

          if (touchedPaths.size > 0 || turnDiffs.length > 0) {
            const refreshSet = new Set<string>(touchedPaths);
            for (const fd of turnDiffs) {
              if (fd.path) refreshSet.add(fd.path);
            }
            if (activePath) {
              refreshSet.add(activePath);
            }
            const refreshPaths = Array.from(refreshSet);
            if (refreshPaths.length > 0) {
              void useVaultStore
                .getState()
                .handleExternalFileChange(refreshPaths);
            }
          }
          break;
        }
        case 'turn_error': {
          turnTerminated = true;
          const isCancelled = ev.code === 'CANCELLED';
          if (isCancelled) {
            updateAssistantMessage(
              (msg) => ({
                ...msg,
                turnStatus: 'cancelled',
                toolCalls: (msg.toolCalls ?? []).map((tc) =>
                  tc.done
                    ? tc
                    : {
                        ...tc,
                        done: true,
                        ok: false,
                        summary: tc.summary ?? '已停止',
                      }
                ),
              }),
              { touchUpdatedAt: true, syncConversation: true }
            );
          } else {
            updateAssistantMessage(
              (msg) => {
                const hasPendingTools = Boolean(
                  msg.toolCalls?.some((tc) => !tc.done)
                );
                const finalizedTools = hasPendingTools
                  ? (msg.toolCalls ?? []).map((tc) =>
                      tc.done
                        ? tc
                        : {
                            ...tc,
                            done: true,
                            ok: false,
                            summary: tc.summary ?? '执行中断',
                          }
                    )
                  : msg.toolCalls;
                return {
                  ...msg,
                  turnStatus: 'error',
                  ...(hasPendingTools ? { toolCalls: finalizedTools } : {}),
                };
              },
              { touchUpdatedAt: true, syncConversation: true }
            );
          }
          activeTurnBatchers.delete(turnId);
          set((state) => {
            const nextPermissions = clearTurnPermissions(state);
            const patch: Partial<AgentState> = {};
            if (nextPermissions !== state.pendingPermissions) {
              patch.pendingPermissions = nextPermissions;
            }
            if (state.activeTurnId === turnId) {
              patch.activeTurnId = null;
              patch.isStreaming = false;
              if (!isCancelled) {
                patch.lastError = {
                  message: ev.message,
                  recoverable: ev.recoverable,
                  turnId,
                  retryPrompt: trimmed,
                  ...(hasOverrideChips
                    ? { retryChips: [...(options?.overrideChips ?? [])] }
                    : {}),
                  retrySurface: surface,
                };
              }
            }
            return patch;
          });
          persistIfSameVault();
          break;
        }
        default:
          break;
      }
    };

    try {
      const sessionId = await bridge.sendAgentTurn(request, handleEvent);
      if (sessionId && !turnTerminated) {
        currentTurnSessionId = sessionId;
        set((state) => {
          if (state.activeConversationId !== convId) {
            return {};
          }
          if ((state.modelByProvider[activeProvider] ?? null) !== activeModel) {
            return {};
          }
          const currentEffectiveMode: AgentPermissionMode =
            supportsProviderFullAccess(activeProvider, state.providers)
              ? state.permissionMode
              : 'vault_only';
          if (currentEffectiveMode !== activePermissionMode) {
            return {};
          }
          return {
            sessionIdByProvider: {
              ...state.sessionIdByProvider,
              [activeProvider]: sessionId,
            },
          };
        });
      }
    } catch (err) {
      if (turnTerminated) return turnId;
      const errorMessage = formatAgentError(err);
      turnTerminated = true;
      flushPendingDeltas();
      bridge.invalidateCachedAgentSessions({
        providerId: activeProvider,
        ...(targetVaultPath ? { vaultPath: targetVaultPath } : {}),
        conversationKey: convId,
      });
      if (currentTurnSessionId) {
        bridge.invalidateCachedAgentSessions({
          sessionId: currentTurnSessionId,
        });
      }
      updateAssistantMessage(
        (msg) => ({
          ...msg,
          turnStatus: 'error',
          toolCalls: (msg.toolCalls ?? []).map((tc) =>
            tc.done
              ? tc
              : {
                  ...tc,
                  done: true,
                  ok: false,
                  summary: tc.summary ?? '已停止',
                }
          ),
        }),
        { touchUpdatedAt: true, syncConversation: true }
      );
      activeTurnBatchers.delete(turnId);
      set((state) => {
        const nextPermissions = clearTurnPermissions(state);
        const patch: Partial<AgentState> = {};
        if (nextPermissions !== state.pendingPermissions) {
          patch.pendingPermissions = nextPermissions;
        }
        if (
          state.activeConversationId === convId &&
          activeProvider in state.sessionIdByProvider
        ) {
          const nextSessions = { ...state.sessionIdByProvider };
          delete nextSessions[activeProvider];
          patch.sessionIdByProvider = nextSessions;
        }
        if (state.activeTurnId === turnId) {
          patch.activeTurnId = null;
          patch.isStreaming = false;
          patch.lastError = {
            message: errorMessage,
            recoverable: true,
            turnId,
            retryPrompt: trimmed,
            ...(hasOverrideChips
              ? { retryChips: [...(options?.overrideChips ?? [])] }
              : {}),
            retrySurface: surface,
          };
        }
        return patch;
      });
      persistIfSameVault();
    }

    return turnId;
  },

  cancelActiveTurn: async () => {
    const { activeTurnId } = get();
    if (!activeTurnId) return;

    activeTurnBatchers.get(activeTurnId)?.flush({
      syncConversation: true,
      touchUpdatedAt: true,
    });
    try {
      await bridge.cancelAgentTurn(activeTurnId);
    } catch (err) {
      activeTurnBatchers.get(activeTurnId)?.flush({
        syncConversation: true,
        touchUpdatedAt: true,
      });
      if (get().activeTurnId === activeTurnId) {
        const detail = formatAgentError(err);
        set({
          lastError: {
            message: detail ? `取消失败：${detail}` : '取消失败，请重试停止',
            recoverable: true,
          },
        });
      }
      return;
    }

    const controller = activeTurnBatchers.get(activeTurnId);
    controller?.markTerminated();
    controller?.flush({
      syncConversation: true,
      touchUpdatedAt: true,
    });
    activeTurnBatchers.delete(activeTurnId);

    set((state) => {
      const removedPerms = state.pendingPermissions.filter(
        (p) => p.turnId === activeTurnId
      );
      for (const p of removedPerms) {
        permissionSessionById.delete(p.requestId);
      }
      const nextPermissions =
        removedPerms.length > 0
          ? state.pendingPermissions.filter((p) => p.turnId !== activeTurnId)
          : state.pendingPermissions;

      const finalizeCancelledMsg = (msg: AgentMessage): AgentMessage => {
        if (msg.turnId !== activeTurnId || msg.role !== 'assistant') return msg;
        return {
          ...msg,
          turnStatus: 'cancelled',
          toolCalls: (msg.toolCalls ?? []).map((tc) =>
            tc.done
              ? tc
              : {
                  ...tc,
                  done: true,
                  ok: false,
                  summary: tc.summary ?? '已停止',
                }
          ),
        };
      };

      const nextMessages = state.messages.map(finalizeCancelledMsg);
      const nextConversations = state.activeConversationId
        ? state.conversations.map((conv) =>
            conv.id === state.activeConversationId
              ? {
                  ...conv,
                  updatedAt: Date.now(),
                  messages: conv.messages.map(finalizeCancelledMsg),
                }
              : conv
          )
        : state.conversations;

      return {
        messages: nextMessages,
        conversations: nextConversations,
        pendingPermissions: nextPermissions,
        ...(state.activeTurnId === activeTurnId
          ? { activeTurnId: null, isStreaming: false, lastError: null }
          : {}),
      };
    });

    const { loadedVaultPath, activeConversationId, conversations } = get();
    const targetVaultPath = loadedVaultPath ?? useVaultStore.getState().vaultPath;
    if (targetVaultPath && activeConversationId) {
      persistConversationsToDisk(
        targetVaultPath,
        activeConversationId,
        conversations,
        activeConversationId
      );
    }
  },

  revertTurn: async (turnId: string) => {
    const preState = get();
    const vaultRoot =
      preState.loadedVaultPath || useVaultStore.getState().vaultPath;
    const knownDiffPaths = (preState.turnDiffsByTurnId[turnId] ?? []).map(
      (d) => d.path
    );

    let revertResult: bridge.RevertTurnResult;
    try {
      revertResult = await bridge.revertTurnSnapshot(turnId);
    } catch (err) {
      set({
        lastError: {
          message: formatAgentError(err),
          recoverable: true,
        },
      });
      return;
    }

    set((state) => {
      const nextDiffs = { ...state.turnDiffsByTurnId };
      delete nextDiffs[turnId];
      const markReverted = (msg: AgentMessage) =>
        msg.turnId === turnId && msg.role === 'assistant'
          ? { ...msg, reverted: true, canRevert: false }
          : msg;
      const nextConversations = state.activeConversationId
        ? state.conversations.map((conv) =>
            conv.id === state.activeConversationId
              ? {
                  ...conv,
                  updatedAt: Date.now(),
                  messages: conv.messages.map(markReverted),
                }
              : conv
          )
        : state.conversations;
      return {
        turnDiffsByTurnId: nextDiffs,
        messages: state.messages.map(markReverted),
        conversations: nextConversations,
      };
    });

    const { loadedVaultPath, activeConversationId, conversations } = get();
    const targetVaultPath = loadedVaultPath ?? useVaultStore.getState().vaultPath;
    if (targetVaultPath && activeConversationId) {
      persistConversationsToDisk(
        targetVaultPath,
        activeConversationId,
        conversations,
        activeConversationId
      );
    }

    const normRoot = vaultRoot ? normalizePathSeparators(vaultRoot) : '';
    const affectedPaths = new Set<string>();
    for (const p of [...(revertResult?.revertedPaths ?? []), ...knownDiffPaths]) {
      const trimmed = p.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('/') || !normRoot) {
        affectedPaths.add(trimmed);
      } else {
        affectedPaths.add(
          `${normRoot}/${trimmed.replace(/^\.\//, '').replace(/^\/+/, '')}`
        );
      }
    }

    try {
      const vaultState = useVaultStore.getState();
      const { activePath, openTabs } = vaultState;
      const affectedList = Array.from(affectedPaths);

      const activeAffected =
        Boolean(activePath) &&
        (affectedList.length === 0 ||
          affectedList.some((ap) =>
            matchesFilePath(
              ap,
              toVaultRelativePath(ap, normRoot),
              activePath!,
              normRoot
            )
          ));

      if (activePath && activeAffected) {
        await useVaultStore
          .getState()
          .handleExternalFileChange([{ path: activePath, kind: 'modified' }]);
      }

      const otherAffectedPaths = new Set<string>();
      for (const tabPath of openTabs) {
        if (tabPath === activePath) continue;
        if (
          affectedList.some((ap) =>
            matchesFilePath(
              ap,
              toVaultRelativePath(ap, normRoot),
              tabPath,
              normRoot
            )
          )
        ) {
          otherAffectedPaths.add(tabPath);
        }
      }
      for (const ap of affectedList) {
        if (
          activePath &&
          matchesFilePath(ap, toVaultRelativePath(ap, normRoot), activePath, normRoot)
        ) {
          continue;
        }
        otherAffectedPaths.add(ap);
      }

      if (otherAffectedPaths.size > 0) {
        await useVaultStore
          .getState()
          .handleExternalFileChange(Array.from(otherAffectedPaths));
      }
    } catch (err) {
      set({
        lastError: {
          message: formatAgentError(err),
          recoverable: true,
        },
      });
    }
  },

  respondPermission: async (requestId: string, approved: boolean) => {
    const pending = get().pendingPermissions.find(
      (p) => p.requestId === requestId
    );
    const sessionId =
      permissionSessionById.get(requestId) ??
      (pending as { sessionId?: string } | undefined)?.sessionId ??
      get().sessionIdByProvider[get().activeProvider] ??
      '';

    try {
      if (sessionId) {
        await bridge.respondAgentPermission(sessionId, requestId, approved);
      }
    } finally {
      permissionSessionById.delete(requestId);
      set((state) => ({
        pendingPermissions: state.pendingPermissions.filter(
          (p) => p.requestId !== requestId
        ),
      }));
    }
  },

  retryLastTurn: async () => {
    const { lastError, isStreaming } = get();
    if (!lastError?.retryPrompt || isStreaming) return;
    const retryPrompt = lastError.retryPrompt;
    const retryOptions: SendPromptOptions | undefined =
      lastError.retryChips !== undefined || lastError.retrySurface !== undefined
        ? {
            ...(lastError.retryChips !== undefined
              ? { overrideChips: [...lastError.retryChips] }
              : {}),
            ...(lastError.retrySurface !== undefined
              ? { surface: lastError.retrySurface }
              : {}),
          }
        : undefined;
    set({ lastError: null });
    await get().sendPrompt(retryPrompt, retryOptions);
  },

  clearError: () => set({ lastError: null }),

  resetChat: async () => {
    await get().startNewConversation();
  },

  rejectBlock: async (
    turnId: string,
    path: string,
    blockIndex: number,
    explicitBlockId?: string
  ) => {
    const state = get();
    const vaultRoot = state.loadedVaultPath || useVaultStore.getState().vaultPath;
    const fileDiff = state.turnDiffsByTurnId[turnId]?.find((d) =>
      matchesFilePath(d.path, d.relPath, path, vaultRoot)
    );
    const matchedBlock =
      (explicitBlockId
        ? fileDiff?.diffs.find((b) => b.blockId === explicitBlockId)
        : undefined) ?? fileDiff?.diffs[blockIndex];
    const resolvedBlockId = matchedBlock?.blockId ?? explicitBlockId;
    const resolvedBlockIndex =
      matchedBlock && fileDiff
        ? fileDiff.diffs.indexOf(matchedBlock)
        : blockIndex;

    const vaultState = useVaultStore.getState();
    let expectedSha256: string | undefined;
    if (
      vaultState.activePath &&
      matchesFilePath(
        fileDiff?.path ?? path,
        fileDiff?.relPath ?? '',
        vaultState.activePath,
        vaultRoot
      )
    ) {
      expectedSha256 = vaultState.sha256 || undefined;
    } else {
      for (const [tabPath, tab] of Object.entries(vaultState.tabDocs)) {
        if (
          tab.loaded &&
          matchesFilePath(
            fileDiff?.path ?? path,
            fileDiff?.relPath ?? '',
            tabPath,
            vaultRoot
          )
        ) {
          expectedSha256 = tab.sha256 || undefined;
          break;
        }
      }
    }

    try {
      await bridge.rejectBlockDiff(
        turnId,
        path,
        resolvedBlockIndex >= 0 ? resolvedBlockIndex : blockIndex,
        resolvedBlockId,
        expectedSha256
      );
    } catch (err) {
      set({
        lastError: {
          message: formatAgentError(err),
          recoverable: true,
        },
      });
      return;
    }

    const { activePath } = useVaultStore.getState();
    if (
      activePath &&
      matchesFilePath(
        fileDiff?.path ?? path,
        fileDiff?.relPath ?? '',
        activePath,
        vaultRoot
      )
    ) {
      await useVaultStore
        .getState()
        .handleExternalFileChange([{ path: activePath, kind: 'modified' }]);
    } else {
      await useVaultStore
        .getState()
        .handleExternalFileChange([fileDiff?.path ?? path]);
    }

    let refreshedDiffs: FileBlockDiffs[] | null = null;
    if (typeof bridge.computeTurnDiffs === 'function') {
      try {
        const computed = await bridge.computeTurnDiffs(turnId);
        if (Array.isArray(computed)) {
          refreshedDiffs = computed.filter((fd) => fd.diffs.length > 0);
        }
      } catch {
        // Fall back to local block removal if live diff recomputation fails.
      }
    }

    set((current) => {
      if (refreshedDiffs !== null) {
        const nextMap = { ...current.turnDiffsByTurnId };
        if (refreshedDiffs.length === 0) {
          delete nextMap[turnId];
        } else {
          nextMap[turnId] = refreshedDiffs;
        }
        return { turnDiffsByTurnId: nextMap };
      }
      return {
        turnDiffsByTurnId: removeBlockDiffFromTurn(
          current.turnDiffsByTurnId,
          turnId,
          path,
          resolvedBlockIndex >= 0 ? resolvedBlockIndex : blockIndex,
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
    const vaultRoot = state.loadedVaultPath || useVaultStore.getState().vaultPath;
    const fileDiff = state.turnDiffsByTurnId[turnId]?.find((d) =>
      matchesFilePath(d.path, d.relPath, path, vaultRoot)
    );
    const matchedBlock =
      (explicitBlockId
        ? fileDiff?.diffs.find((b) => b.blockId === explicitBlockId)
        : undefined) ?? fileDiff?.diffs[blockIndex];
    const resolvedBlockIndex =
      matchedBlock && fileDiff
        ? fileDiff.diffs.indexOf(matchedBlock)
        : blockIndex;
    const blockId =
      matchedBlock?.blockId ?? explicitBlockId ?? `blk-${blockIndex}`;
    const targetFilePath = fileDiff?.path || path;

    try {
      await bridge.acceptBlockDiff(vaultRoot, turnId, targetFilePath, blockId);
    } catch (err) {
      set({
        lastError: {
          message: formatAgentError(err),
          recoverable: true,
        },
      });
      return;
    }

    set((current) => ({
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
    const vaultRoot = state.loadedVaultPath || useVaultStore.getState().vaultPath;
    const fileDiffs = state.turnDiffsByTurnId[turnId] ?? [];
    if (fileDiffs.length > 0) {
      try {
        if (typeof bridge.acceptAllBlockDiffs === 'function') {
          await bridge.acceptAllBlockDiffs(turnId, vaultRoot || null);
        } else {
          const calls: Promise<void>[] = [];
          for (const fd of fileDiffs) {
            fd.diffs.forEach((b, idx) => {
              const blockId = b.blockId ?? `blk-${idx}`;
              calls.push(
                Promise.resolve().then(() =>
                  bridge.acceptBlockDiff(vaultRoot, turnId, fd.path, blockId)
                )
              );
            });
          }
          await Promise.all(calls);
        }
      } catch (err) {
        const msg = formatAgentError(err);
        set({
          lastError: {
            message: `全部接受失败：${msg}`,
            recoverable: true,
          },
        });
        return;
      }
    }
    set((current) => {
      const nextDiffs = { ...current.turnDiffsByTurnId };
      delete nextDiffs[turnId];
      return { turnDiffsByTurnId: nextDiffs };
    });
  },

  remapDocumentPaths: (fromPath: string, toPath: string) => {
    const normalizedFrom = fromPath.trim().replace(/\/+$/, '');
    const normalizedTo = toPath.trim().replace(/\/+$/, '');
    if (!normalizedFrom || !normalizedTo || normalizedFrom === normalizedTo) {
      return;
    }

    const state = get();
    const targetVaultPath =
      state.loadedVaultPath ?? useVaultStore.getState().vaultPath;
    const normalizedVault = targetVaultPath
      ? targetVaultPath.replace(/\/+$/, '')
      : '';
    const vaultPrefix = normalizedVault ? `${normalizedVault}/` : '';
    const relFrom =
      vaultPrefix && normalizedFrom.startsWith(vaultPrefix)
        ? normalizedFrom.slice(vaultPrefix.length)
        : '';
    const relTo =
      vaultPrefix && normalizedTo.startsWith(vaultPrefix)
        ? normalizedTo.slice(vaultPrefix.length)
        : '';

    const remapPath = (target: string): string => {
      if (target === normalizedFrom) return normalizedTo;
      if (target.startsWith(`${normalizedFrom}/`)) {
        return `${normalizedTo}${target.slice(normalizedFrom.length)}`;
      }
      if (relFrom && relTo && !target.startsWith('/')) {
        if (target === relFrom) return relTo;
        if (target.startsWith(`${relFrom}/`)) {
          return `${relTo}${target.slice(relFrom.length)}`;
        }
      }
      return target;
    };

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
        if (mapped !== doc) {
          docsChanged = true;
        }
        if (!seen.has(mapped)) {
          seen.add(mapped);
          nextDocs.push(mapped);
        } else {
          docsChanged = true;
        }
      }
      if (!docsChanged) {
        return conv;
      }
      conversationsChanged = true;
      changedConversationIds.push(conv.id);
      return {
        ...conv,
        associatedDocs: nextDocs,
      };
    });

    let chipsChanged = false;
    const seenChipIds = new Set<string>();
    const nextContextChips: ContextChip[] = [];
    for (const chip of state.contextChips) {
      const mappedPath = remapPath(chip.path);
      let nextChip = chip;
      if (mappedPath !== chip.path) {
        chipsChanged = true;
        const nextId =
          chip.id === `${chip.kind}:${chip.path}`
            ? `${chip.kind}:${mappedPath}`
            : chip.id;
        let nextLabel = chip.label;
        if (chip.label) {
          if (chip.label === chip.path) {
            nextLabel = mappedPath;
          } else if (chip.label === extractBasename(chip.path)) {
            nextLabel = extractBasename(mappedPath);
          }
        }
        nextChip = {
          ...chip,
          id: nextId,
          path: mappedPath,
          ...(nextLabel !== undefined ? { label: nextLabel } : {}),
        };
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
          return {
            ...fd,
            path: nextPath,
            relPath: nextRelPath,
          };
        }
        return fd;
      });
      if (entryChanged) {
        turnDiffsChanged = true;
        nextTurnDiffsByTurnId[turnId] = mappedDiffs;
      } else {
        nextTurnDiffsByTurnId[turnId] = fileDiffs;
      }
    }

    if (!conversationsChanged && !chipsChanged && !turnDiffsChanged) {
      return;
    }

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
}));
