export interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  isMarkdown?: boolean;
  isIcloudPlaceholder?: boolean;
  modifiedMs?: number;
  size?: number;
  children?: TreeNode[];
}

export type TreeSortOrder = 'name-asc' | 'name-desc' | 'modified-desc';

export interface PendingScrollTarget {
  path: string;
  line?: number;
  headingSlug?: string;
  highlightQuery?: string;
  seq: number;
}

export interface InPageFindState {
  open: boolean;
  showReplace: boolean;
  seedQuery: string;
  openSeq: number;
}

export interface VaultInfo {
  rootPath: string;
  name: string;
  isIcloudDrive: boolean;
}

export type VaultSyncMode = 'local' | 'git' | 's3';

export interface VaultSyncConfig {
  mode: VaultSyncMode;
  autoCommitMessage?: string;
}

export interface ExternalFileEntry {
  path: string;
  name: string;
  parentDir: string;
  sizeBytes: number;
  modifiedMs?: number | null;
}

export interface LocalPickerSelection {
  directories: string[];
  files: string[];
}

export interface VaultAssetEntry {
  path: string;
  relPath: string;
  name: string;
  sizeBytes: number;
  modifiedMs?: number | null;
  inRootAssets: boolean;
}

export interface VaultSummary {
  path: string;
  rootPath: string;
  name: string;
  exists: boolean;
  isIcloudDrive: boolean;
  gitStatus: GitStatusInfo | null;
}

export interface VaultSessionSnapshot {
  activePath: string | null;
  openTabs: string[];
  pinnedTabs: string[];
  lastOpenedAt: number;
}

export interface DiskChangeEvent {
  kind: 'created' | 'modified' | 'deleted' | 'icloud_placeholder';
  path: string;
  relPath?: string;
  sha256?: string;
  vaultRoot?: string;
}

export interface SearchMatch {
  path: string;
  relPath: string;
  fileName: string;
  line: number;
  snippet: string;
}

export interface GitStatusInfo {
  isRepo: boolean;
  branch: string;
  dirtyCount: number;
  ahead: number;
  behind: number;
}

export interface GitSyncResult {
  committed: boolean;
  pulled: boolean;
  pushed: boolean;
  summary: string;
}

export type S3ProviderPreset =
  | 'cloudflare-r2'
  | 'aliyun-oss'
  | 'tencent-cos'
  | 'aws-s3'
  | 'backblaze-b2'
  | 'custom';

export type S3AddressingStyle = 'auto' | 'path' | 'virtual-hosted';

export type S3EncryptionMode = 'standard' | 'e2ee';

export type S3RemoteEncryptionState = 'none' | 'standard-v1' | 'e2ee-v2';

export interface S3VaultConfigInput {
  provider: S3ProviderPreset;
  endpoint: string;
  region?: string;
  bucket: string;
  prefix?: string;
  addressingStyle?: S3AddressingStyle;
  accessKeyId: string;
  secretAccessKey?: string;
  useExistingSecret?: boolean;
  autoSyncEnabled?: boolean;
  allowExistingRemoteVault?: boolean;
  encryptionMode?: S3EncryptionMode;
  e2eePassphrase?: string;
  e2eeRecoveryKey?: string;
  rememberDeviceKey?: boolean;
}

export interface S3VaultConfigView {
  configured: boolean;
  provider: S3ProviderPreset;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  addressingStyle: S3AddressingStyle;
  accessKeyId: string;
  accessKeyIdPreview: string;
  hasSecretKey: boolean;
  autoSyncEnabled: boolean;
  deviceId: string;
  deviceName: string;
  lastSyncedAtMs: number | null;
  trackedFileCount: number;
  encryptionMode?: S3EncryptionMode;
  e2eeUnlocked?: boolean;
  rememberDeviceKey?: boolean;
  vaultId?: string;
  generatedRecoveryKey?: string | null;
  legacyPlaintextPrefix?: string | null;
}

export interface S3BucketDiscoveryInput {
  provider: S3ProviderPreset;
  endpoint: string;
  region?: string;
  addressingStyle?: S3AddressingStyle;
  accessKeyId: string;
  secretAccessKey?: string;
  vaultPath?: string;
  useExistingSecret?: boolean;
}

export interface S3ConnectionProbeResult {
  ok: boolean;
  resolvedEndpoint: string;
  resolvedRegion: string;
  resolvedAddressingStyle: S3AddressingStyle;
  bucket: string;
  prefix: string;
  latencyMs: number;
  existingVaultId?: string | null;
  existingVaultName: string | null;
  remoteFileCount: number;
  remoteEncryption?: S3RemoteEncryptionState;
  passphraseVerified?: boolean | null;
  message: string;
}

export interface S3ParsedPasteResult {
  matched: boolean;
  sourceKind: 'sync-key' | 'env-or-snippet' | 'url-only' | 'none';
  provider?: S3ProviderPreset;
  endpoint?: string;
  region?: string;
  bucket?: string;
  prefix?: string;
  addressingStyle?: S3AddressingStyle;
  accessKeyId?: string;
  secretAccessKey?: string;
  autoSyncEnabled?: boolean;
  encryptionMode?: S3EncryptionMode;
  vaultId?: string;
  summary: string;
}

export interface S3VaultStatusInfo {
  configured: boolean;
  provider: S3ProviderPreset | null;
  bucket: string;
  prefix: string;
  autoSyncEnabled: boolean;
  lastSyncedAtMs: number | null;
  trackedFileCount: number;
  encryptionMode?: S3EncryptionMode;
  e2eeUnlocked?: boolean;
}

export interface S3SyncResult {
  uploadedCount: number;
  downloadedCount: number;
  deletedLocalCount: number;
  deletedRemoteCount: number;
  conflictCount: number;
  conflictPaths: string[];
  modifiedLocalPaths: string[];
  modifiedLocalShas?: Record<string, string>;
  deletedLocalPaths: string[];
  lastSyncedAtMs: number;
  summary: string;
}

export interface S3E2eeMigrationResult {
  config: S3VaultConfigView;
  previousPrefix: string;
  newPrefix: string;
  recoveryKey: string;
  syncResult: S3SyncResult;
}

export type S3SyncPhase = 'unconfigured' | 'idle' | 'syncing' | 'synced' | 'error';

export interface S3VaultRuntimeState {
  configured: boolean;
  provider: S3ProviderPreset | null;
  bucket: string;
  prefix: string;
  autoSyncEnabled: boolean;
  encryptionMode?: S3EncryptionMode;
  e2eeUnlocked?: boolean;
  phase: S3SyncPhase;
  lastSyncedAtMs: number | null;
  trackedFileCount: number;
  lastSummary: string | null;
  lastError: string | null;
  migrationFollowedNotice?: boolean;
}

export interface SurgicalPatchRequest {
  filePath: string;
  startByte: number;
  endByte: number;
  expectedOldUtf8: string;
  newUtf8: string;
}

export interface HtmlBlockSlice {
  blockId: string;
  fileStartByte: number;
  fileEndByte: number;
  startLine: number;
  endLine: number;
  rawHtml: string;
  isFencedRender?: boolean;
}

export interface EditableTextBinding {
  nodeId: string;
  blockId: string;
  trimmedStartUtf16: number;
  trimmedEndUtf16: number;
  fileStartByte: number;
  fileEndByte: number;
  rawText: string;
  decodedText: string;
  tagName: string;
  isSingleLine: boolean;
}

export interface EditableCheckboxBinding {
  checkboxId: string;
  blockId: string;
  tagStartByte: number;
  tagEndByte: number;
  rawOpenTag: string;
  checked: boolean;
}

export interface BlockDiffItem {
  blockId?: string;
  blockIndex: number;
  kind: 'added' | 'removed' | 'modified';
  blockType: 'markdown' | 'html';
  oldStartByte: number;
  oldEndByte: number;
  newStartByte: number;
  newEndByte: number;
  newStartLine?: number;
  newEndLine?: number;
  oldText: string;
  newText: string;
}

export interface FileBlockDiffs {
  path: string;
  relPath: string;
  diffs: BlockDiffItem[];
}

export type FileTurnDiff = FileBlockDiffs;

export interface TurnDiffsPayload {
  turnId: string;
  vaultRoot?: string;
  diffs: FileBlockDiffs[];
}

export interface PermissionRequestItem {
  turnId: string;
  sessionId: string;
  requestId: string;
  action: string;
  target: string;
  detail: string;
  status: 'pending' | 'approved' | 'denied';
}

export type DocumentSegment =
  | {
      kind: 'markdown';
      id: string;
      startLine: number;
      endLine: number;
      content: string;
    }
  | {
      kind: 'html';
      id: string;
      slice: HtmlBlockSlice;
    };

export type ColorMode = 'light' | 'dark' | 'system';

export type PageWidth = 'standard' | 'wide' | 'full';

export type ViewMode = 'read' | 'edit' | 'source' | 'split';

export type AgentProviderId =
  | 'builtin'
  | 'claude'
  | 'codex'
  | 'agy'
  | 'pi'
  | 'dsh'
  | 'tivano'
  | 'custom_acp';

export type BuiltinVendor =
  | 'openrouter'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'deepseek'
  | 'ollama'
  | 'custom_openai';

export type BuiltinAuthMethod = 'none' | 'api_key' | 'openrouter_pkce';

export interface BuiltinVendorStatusView {
  baseUrl: string;
  defaultModel: string;
  hasApiKey: boolean;
  maskedApiKey: string | null;
  authMethod: BuiltinAuthMethod;
}

export interface BuiltinAiConfigView {
  vendor: BuiltinVendor;
  baseUrl: string;
  defaultModel: string;
  hasApiKey: boolean;
  maskedApiKey: string | null;
  authMethod: BuiltinAuthMethod;
  vendors: Record<BuiltinVendor, BuiltinVendorStatusView>;
}

export interface SaveBuiltinAiConfigInput {
  vendor: BuiltinVendor;
  baseUrl?: string | null;
  defaultModel?: string | null;
  apiKey?: string | null;
}

export interface CustomAcpConfigView {
  command: string;
  args: string[];
  displayLabel: string;
}

export interface AiProvidersConfigView {
  builtin: BuiltinAiConfigView;
  customAcp: CustomAcpConfigView;
}

export type AgentPermissionMode = 'vault_only' | 'full_access';

export interface AgentProviderModel {
  id: string;
  label: string;
  providerName?: string;
  isDefault: boolean;
}

export interface AgentProviderCapabilities {
  protocol?: 'acp_stdio' | 'json_rpc_stdio' | 'cli_stream_json' | 'builtin_http';
  supportsResume?: boolean;
  supportsPermissionGate?: boolean;
  supportsModelSwitch?: boolean;
  supportsThinkingStream?: boolean;
  supportsFullAccess?: boolean;
  supportsSystemPrompt?: boolean;
}

export interface AgentProviderInfo {
  id: AgentProviderId;
  label: string;
  available: boolean;
  binaryPath?: string;
  version?: string;
  capabilities?: AgentProviderCapabilities;
  models?: AgentProviderModel[];
}

export interface PersistedChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId: AgentProviderId;
  model: string | null;
  externalSessionIds: Partial<Record<AgentProviderId, string>>;
  permissionMode?: AgentPermissionMode;
  associatedDocs: string[];
  messages: unknown[];
}

export interface VaultChatStoreData {
  version: number;
  vaultPath: string;
  activeSessionId: string | null;
  sessions: PersistedChatSession[];
}

export interface ContextChip {
  id: string;
  kind: 'active_doc' | 'file' | 'html_block' | 'selection';
  label?: string;
  path: string;
  startLine?: number;
  endLine?: number;
  excerpt?: string;
  rawHtmlByteLen?: number;
  focusedNodeText?: string | null;
  cursorLine?: number | null;
}

export interface AgentTurnRequest {
  turnId: string;
  providerId: AgentProviderId;
  vaultPath: string;
  prompt: string;
  contextChips: ContextChip[];
  sessionId?: string;
  activePath?: string;
  permissionMode?: AgentPermissionMode;
}

export type UnifiedAgentEvent =
  | {
      type: 'session_ready';
      sessionId: string;
      providerId: string;
      model?: string;
    }
  | {
      type: 'external_session_bound';
      sessionId: string;
      providerId: string;
      externalSessionId: string;
    }
  | {
      type: 'external_session_cleared';
      sessionId: string;
      providerId: string;
      reason?: string;
    }
  | {
      type: 'text_delta';
      turnId: string;
      text: string;
    }
  | {
      type: 'thinking_delta';
      turnId: string;
      text: string;
    }
  | {
      type: 'tool_call_start';
      turnId: string;
      callId: string;
      toolName: string;
      inputPreview: string;
    }
  | {
      type: 'tool_call_end';
      turnId: string;
      callId: string;
      ok: boolean;
      summary?: string | null;
    }
  | {
      type: 'permission_request';
      turnId: string;
      requestId: string;
      action: string;
      target: string;
      detail: string;
    }
  | {
      type: 'file_touched';
      turnId: string;
      path: string;
      kind: 'read' | 'write' | 'create' | 'delete';
    }
  | {
      type: 'turn_diffs';
      turnId: string;
      vaultRoot: string;
      diffs: FileTurnDiff[];
    }
  | {
      type: 'turn_complete';
      turnId: string;
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        costUsd?: number;
      };
    }
  | {
      type: 'turn_error';
      turnId: string;
      code: string;
      message: string;
      recoverable: boolean;
    };

export interface UndoTransaction {
  id: string;
  filePath: string;
  startByte: number;
  oldUtf8: string;
  newUtf8: string;
  beforeHash?: string;
  afterHash?: string;
  timestamp: number;
  label: string;
}

export interface TabDocumentState {
  path: string;
  content: string;
  savedContent: string;
  lastDiskContent: string;
  sha256: string;
  isDirty: boolean;
  externalConflict: { diskContent: string } | null;
  undoStack: UndoTransaction[];
  redoStack: UndoTransaction[];
  pageWidth?: PageWidth;
  viewMode?: ViewMode;
  loaded: boolean;
}

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export interface LogInfo {
  logDir: string;
  currentLogPath: string;
  level: LogLevel;
  totalBytes: number;
  cleanableBytes: number;
  fileCount: number;
  cleanableCount: number;
}

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  target: string;
  message: string;
  raw: string;
}

export type AppEdition = 'dev' | 'preview' | 'release';

export type UpdateChannel = 'stable' | 'preview' | 'beta';

export type UpdateCheckStatus =
  | 'neverChecked'
  | 'checking'
  | 'upToDate'
  | 'updateAvailable'
  | 'failed';

export type UpdateInstallPhase =
  | 'idle'
  | 'preparing'
  | 'downloading'
  | 'verifying'
  | 'staging'
  | 'ready'
  | 'handoff'
  | 'celebrating'
  | 'failed';

export interface AvailableUpdateInfo {
  version: string;
  build: number;
  tagName: string;
  name: string;
  body: string;
  publishedAt: string | null;
  releaseUrl: string;
  assetName: string;
  downloadUrl: string;
  assetSize: number | null;
  sha256: string | null;
  prerelease: boolean;
  source: string;
}

export interface UpdateInstallProgressInfo {
  phase: UpdateInstallPhase;
  targetVersion: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  fraction: number;
  message: string | null;
}

export interface WhatsNewEntry {
  version: string;
  date: string | null;
  body: string;
}

export interface WhatsNewInfo {
  fromVersion: string | null;
  toVersion: string;
  entries: WhatsNewEntry[];
  dismissed: boolean;
}

export interface StorageUsageInfo {
  dirPath: string;
  totalBytes: number;
  cleanableBytes: number;
  fileCount: number;
  cleanableCount: number;
}

export interface AppUpdateSnapshot {
  currentVersion: string;
  currentBuild: number;
  edition: AppEdition;
  runningChannel: UpdateChannel;
  updateChannel: UpdateChannel;
  allowsAppUpdates: boolean;
  autoUpdateEnabled: boolean;
  checkStatus: UpdateCheckStatus;
  lastCheckedAt: string | null;
  lastError: string | null;
  availableUpdate: AvailableUpdateInfo | null;
  stagedVersion: string | null;
  installProgress: UpdateInstallProgressInfo;
  whatsNew: WhatsNewInfo | null;
  changelogEntries: WhatsNewEntry[];
  openVersionPageOnLaunch: boolean;
}

export type ShortcutCategoryId =
  | 'reading_view'
  | 'document_tabs'
  | 'nav_search'
  | 'ai_workspace';

export type CustomizableShortcutId =
  | 'viewModeRead'
  | 'viewModeEdit'
  | 'viewModeSource'
  | 'toggleReadSource'
  | 'toggleSplitMode'
  | 'toggleFocusMode'
  | 'toggleLeftSidebar'
  | 'saveDocument'
  | 'undo'
  | 'redo'
  | 'copyRichText'
  | 'exportPdf'
  | 'newTab'
  | 'closeTab'
  | 'prevTab'
  | 'nextTab'
  | 'prevTabCycle'
  | 'nextTabCycle'
  | 'switchTabByIndex'
  | 'quickSwitcher'
  | 'findInPage'
  | 'findAndReplace'
  | 'searchVault'
  | 'navBack'
  | 'navForward'
  | 'navBackAlt'
  | 'navForwardAlt'
  | 'toggleAiAssistant'
  | 'sendSelectionToAi'
  | 'toggleVaultSwitcher'
  | 'openFolderPicker'
  | 'pinnedVaultJump'
  | 'toggleSettings';

export type ShortcutBinding = string | null;

export type ShortcutOverrides = Partial<
  Record<CustomizableShortcutId, ShortcutBinding>
>;
