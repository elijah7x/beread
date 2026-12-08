import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import '../styles/assistantPanel.css';
import { renderMarkdownProse } from '../editor/markdownRenderer';
import {
  formatAgentModelPillLabel,
  getModelsForProvider,
  matchesFilePath,
  supportsProviderFullAccess,
  useAgentStore,
  type AgentMessage,
  type AgentToolCall,
  type AssistantLayoutMode,
} from '../stores/agentStore';
import { useVaultStore } from '../stores/vaultStore';
import { isTauriRuntime } from '../services/bridge';
import {
  decodeFileUrlToPosixPath,
  isMarkdownFilePath,
  isSafeLocalFileUrl,
  resolveDecodedMarkdownPath,
  resolveWikilinkTarget,
  slugifyHeading,
} from '../utils/markdownLink';
import { normalizePosixPath } from '../utils/vaultPath';
import {
  clearAiTypingActivity,
  notifyAiTypingActivity,
} from '../utils/aiTypingActivity';
import {
  ArrowUpSendIcon,
  CheckmarkIcon,
  ChevronDownIcon,
  ChevronRightSmallIcon,
  CloseIcon,
  PlusSmallIcon,
  SparklesAiIcon,
  StopSquareIcon,
  TrashIcon,
} from './ChromeIcons';
import { OverlayScrollbar } from './OverlayScrollbar';
import type {
  AgentPermissionMode,
  AgentProviderId,
  AgentProviderInfo,
  BlockDiffItem,
  FileBlockDiffs,
  TreeNode,
} from '../types';

const PROVIDER_CLI_BINARIES: Record<AgentProviderId, string> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  tivano: 'tivano',
};

// Matches .beread-assistant-panel close transition (200ms in src/styles/assistantPanel.css) + 20ms frame buffer
const PANEL_CLOSE_TRANSITION_MS = 220;
const NEAR_BOTTOM_THRESHOLD_PX = 80;
const STREAM_AUTO_SCROLL_INTERVAL_MS = 100;

const DIFF_KIND_LABELS: Record<BlockDiffItem['kind'], string> = {
  added: '新增',
  modified: '修改',
  removed: '删除',
};

const FALLBACK_PROVIDERS: {
  id: AgentProviderId;
  label: string;
  available: boolean;
}[] = [
  { id: 'claude', label: 'Claude Code', available: false },
  { id: 'codex', label: 'Codex CLI', available: false },
  { id: 'opencode', label: 'OpenCode', available: false },
  { id: 'tivano', label: 'Tivano', available: false },
];

const PERMISSION_MODE_OPTIONS: ReadonlyArray<{
  id: AgentPermissionMode;
  label: string;
  subtitle: string;
}> = [
  {
    id: 'full_access',
    label: '完全访问',
    subtitle: '允许外部目录与终端命令',
  },
  {
    id: 'vault_only',
    label: '仅当前库',
    subtitle: '仅读写当前库，禁用终端',
  },
];

function buildProviderList(
  providers: AgentProviderInfo[]
): { id: AgentProviderId; label: string; available: boolean }[] {
  if (providers.length === 0) return FALLBACK_PROVIDERS;
  return providers.map((p) => ({
    id: p.id,
    label: p.label,
    available: p.available,
  }));
}

function truncatePreview(text: string, maxLen = 140): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1)}…`;
}

function deriveSessionTitle(
  messages: Array<{ role: 'user' | 'assistant' | 'system'; displayContent: string }>
): string {
  const firstUser = messages.find((m) => m.role === 'user');
  if (!firstUser) return '新对话';
  const line = firstUser.displayContent.replace(/\s+/g, ' ').trim();
  if (!line) return '新对话';
  return line.length > 16 ? `${line.slice(0, 16)}…` : line;
}

function formatCompactRelativeTime(timestamp: number | string): string {
  const ms =
    typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp));
  if (!Number.isFinite(ms)) return '';
  const diffMs = Math.max(0, Date.now() - ms);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} 小时前`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays} 天前`;
  const date = new Date(ms);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

type LegacyFileBlockDiffs = FileBlockDiffs & {
  filePath?: string;
  blocks?: BlockDiffItem[];
};

function flattenMarkdownFiles(nodes: TreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      if (node.isDir && node.children) {
        walk(node.children);
      } else if (
        !node.isDir &&
        (node.isMarkdown || /\.(md|markdown|mdx)$/i.test(node.name))
      ) {
        paths.push(node.path);
      }
    }
  };
  walk(nodes);
  return paths;
}

function toVaultRelPath(fullPath: string, vaultRoot: string): string {
  const normalizedRoot = vaultRoot.replace(/\/+$/, '');
  if (normalizedRoot && fullPath.startsWith(`${normalizedRoot}/`)) {
    return fullPath.slice(normalizedRoot.length + 1);
  }
  return fullPath.replace(/^\/+/, '');
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeAbsolutePosixPath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/');
  const parts: string[] = [];
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return `/${parts.join('/')}`;
}

function parseLinkHashTarget(
  rawHash: string,
  alreadyDecoded = false
): {
  line?: number;
  headingSlug?: string;
} {
  const stripped = rawHash.replace(/^#/, '');
  const cleaned = (
    alreadyDecoded ? stripped : safeDecodeUri(stripped)
  ).trim();
  if (!cleaned) return {};
  const lineMatch = cleaned.match(/^L(\d+)(?:-L?(\d+))?$/i);
  if (lineMatch) {
    const lineNum = Number(lineMatch[1]);
    if (Number.isFinite(lineNum) && lineNum >= 1) {
      return { line: lineNum };
    }
  }
  const slug = slugifyHeading(cleaned);
  return slug ? { headingSlug: slug } : {};
}

function resolveAiRelativePath(
  decodedPath: string,
  tree: TreeNode[],
  activePath: string | null,
  vaultPath: string
): string | null {
  const cleaned = decodedPath.trim().replace(/\\/g, '/');
  if (!cleaned) return null;
  const normVault = normalizePosixPath(vaultPath);
  const isExplicitRelativeOrRoot =
    cleaned.startsWith('./') ||
    cleaned.startsWith('../') ||
    cleaned.startsWith('/');

  if (!isExplicitRelativeOrRoot && normVault) {
    const wikiResolved = resolveWikilinkTarget(
      cleaned,
      '',
      tree,
      activePath ?? '',
      vaultPath
    );
    if (wikiResolved.exists && wikiResolved.path) {
      return wikiResolved.path;
    }
  }

  const fromActive = resolveDecodedMarkdownPath(
    cleaned,
    activePath ?? (normVault ? `${normVault}/index.md` : ''),
    vaultPath
  );
  if (fromActive) {
    return fromActive;
  }

  if (normVault) {
    const relTrimmed = cleaned.replace(/^\.\//, '').replace(/^\/+/, '');
    if (relTrimmed) {
      return normalizeAbsolutePosixPath(`${normVault}/${relTrimmed}`);
    }
  }
  return null;
}

type ToolCategory =
  | 'read'
  | 'edit'
  | 'write'
  | 'delete'
  | 'command'
  | 'search'
  | 'fetch'
  | 'other';

interface ToolDisplayMeta {
  verb: string;
  activeVerb: string;
  category: ToolCategory;
}

function classifyToolName(rawToolName: string): ToolDisplayMeta {
  const stripped = rawToolName
    .trim()
    .replace(/^mcp__[^_]+__/i, '')
    .replace(/^default_api:/i, '');
  const lower = stripped.toLowerCase();

  if (
    /^(read|read_file|readfile|view|view_file|cat|get_file|open_file|read_document|inspect)/.test(
      lower
    )
  ) {
    return { verb: '读取', activeVerb: '正在读取', category: 'read' };
  }
  if (
    /^(edit|edit_file|patch|apply_patch|replace|replace_file|multi_replace|str_replace|surgical_patch|update_file)/.test(
      lower
    )
  ) {
    return { verb: '修改', activeVerb: '正在修改', category: 'edit' };
  }
  if (
    /^(write|write_file|writefile|create_file|create|save_file|write_to_file)/.test(
      lower
    )
  ) {
    return { verb: '写入', activeVerb: '正在写入', category: 'write' };
  }
  if (/^(delete|delete_file|remove_file|rm|unlink)/.test(lower)) {
    return { verb: '删除', activeVerb: '正在删除', category: 'delete' };
  }
  if (
    /^(command|bash|shell|sh|zsh|run_command|exec|execute|terminal|cmd)/.test(
      lower
    )
  ) {
    return { verb: '命令', activeVerb: '正在执行', category: 'command' };
  }
  if (
    /^(grep|search|ripgrep|rg|find|glob|list|ls|list_dir|find_by_name|grep_search|search_vault|web_search|search_web)/.test(
      lower
    )
  ) {
    return { verb: '搜索', activeVerb: '正在搜索', category: 'search' };
  }
  if (/^(fetch|web_fetch|read_url|http)/.test(lower)) {
    return { verb: '获取', activeVerb: '正在获取', category: 'fetch' };
  }
  return {
    verb: stripped || '工具',
    activeVerb: stripped ? `正在调用 ${stripped}` : '正在调用工具',
    category: 'other',
  };
}

function collapseDisplayPath(rawPath: string, vaultPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const normVault = vaultPath ? normalizePosixPath(vaultPath) : '';
  if (normVault && trimmed.startsWith(`${normVault}/`)) {
    return trimmed.slice(normVault.length + 1);
  }
  return trimmed.replace(/^\/(?:Users|home)\/[^/]+\//, '~/');
}

function unescapeJsonFragment(raw: string): string {
  return raw
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, ' ')
    .replace(/\\t/g, ' ');
}

function extractRawInputField(
  inputPreview: string,
  category: ToolCategory
): { value: string; isPath: boolean } {
  const trimmed = inputPreview.trim();
  if (!trimmed) return { value: '', isPath: false };

  const pathKeys = [
    'path',
    'file_path',
    'filePath',
    'target_file',
    'targetFile',
    'TargetFile',
    'AbsolutePath',
    'Path',
    'filename',
    'file',
    'dir',
    'directory',
    'SearchPath',
  ];
  const commandKeys = ['command', 'cmd', 'CommandLine', 'script'];
  const queryKeys = ['query', 'pattern', 'Query', 'Pattern', 'regex', 'url', 'Url'];

  const prioritizedKeys =
    category === 'command'
      ? [...commandKeys, ...pathKeys, ...queryKeys]
      : category === 'search' || category === 'fetch'
        ? [...queryKeys, ...pathKeys, ...commandKeys]
        : [...pathKeys, ...commandKeys, ...queryKeys];

  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        for (const key of prioritizedKeys) {
          const val = rec[key];
          if (typeof val === 'string' && val.trim().length > 0) {
            return {
              value: val.trim(),
              isPath: pathKeys.includes(key),
            };
          }
        }
        for (const val of Object.values(rec)) {
          if (typeof val === 'string' && val.trim().length > 0) {
            return { value: val.trim(), isPath: val.trim().startsWith('/') };
          }
        }
      }
    } catch {
      // Handle truncated JSON previews cleanly via key regex fallback.
      for (const key of prioritizedKeys) {
        const re = new RegExp(
          `"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(?:"|$)`
        );
        const match = trimmed.match(re);
        if (match && match[1].trim().length > 0) {
          const decoded = unescapeJsonFragment(match[1]).trim();
          return {
            value: decoded,
            isPath: pathKeys.includes(key),
          };
        }
      }
    }
  }

  return {
    value: trimmed,
    isPath:
      category === 'read' ||
      category === 'edit' ||
      category === 'write' ||
      category === 'delete' ||
      trimmed.startsWith('/'),
  };
}

function formatToolStepDisplay(
  tc: AgentToolCall,
  vaultPath: string
): {
  verb: string;
  activeVerb: string;
  category: ToolCategory;
  detail: string;
  shortTarget: string;
} {
  const meta = classifyToolName(tc.toolName);
  const extracted = extractRawInputField(tc.inputPreview, meta.category);
  const rawValue = extracted.value;

  let detail = rawValue;
  if (rawValue) {
    if (extracted.isPath) {
      const sepIdx = rawValue.indexOf(' — ');
      if (sepIdx > 0) {
        const pathPart = collapseDisplayPath(rawValue.slice(0, sepIdx), vaultPath);
        detail = `${pathPart}${rawValue.slice(sepIdx)}`;
      } else {
        detail = collapseDisplayPath(rawValue, vaultPath);
      }
    } else {
      detail = rawValue.replace(/\s+/g, ' ').trim();
      if (vaultPath) {
        const normVault = normalizePosixPath(vaultPath);
        if (normVault && detail.includes(`${normVault}/`)) {
          detail = detail.split(`${normVault}/`).join('');
        }
      }
      detail = detail.replace(/\/(?:Users|home)\/[^/\s"']+\//g, '~/');
    }
  }

  let shortTarget = '';
  if (detail) {
    if (extracted.isPath) {
      const pathOnly = detail.split(' — ')[0].trim();
      const base = pathOnly.replace(/\/+$/, '').split('/').pop() ?? pathOnly;
      shortTarget = base.length > 32 ? `${base.slice(0, 31)}…` : base;
    } else {
      shortTarget = detail.length > 28 ? `${detail.slice(0, 27)}…` : detail;
    }
  }

  return {
    verb: meta.verb,
    activeVerb: meta.activeVerb,
    category: meta.category,
    detail,
    shortTarget,
  };
}

function summarizeToolCalls(
  toolCalls: AgentToolCall[],
  vaultPath: string
): {
  state: 'running' | 'error' | 'done';
  label: string;
  countBadge: string | null;
} {
  const total = toolCalls.length;
  const running = toolCalls.filter((tc) => !tc.done);
  if (running.length > 0) {
    const active = running[running.length - 1];
    const formatted = formatToolStepDisplay(active, vaultPath);
    const label = formatted.shortTarget
      ? `${formatted.activeVerb} ${formatted.shortTarget}…`
      : `${formatted.activeVerb}…`;
    return {
      state: 'running',
      label,
      countBadge: `${total} 步`,
    };
  }

  const failedCount = toolCalls.filter((tc) => tc.done && !tc.ok).length;
  if (failedCount > 0) {
    return {
      state: 'error',
      label: `已执行 ${total} 步工具（${failedCount} 项失败）`,
      countBadge: null,
    };
  }

  const counts: Record<ToolCategory, number> = {
    read: 0,
    edit: 0,
    write: 0,
    delete: 0,
    command: 0,
    search: 0,
    fetch: 0,
    other: 0,
  };
  for (const tc of toolCalls) {
    const { category } = classifyToolName(tc.toolName);
    counts[category] += 1;
  }

  const parts: string[] = [];
  if (counts.read > 0) parts.push(`读取 ${counts.read} 个文件`);
  if (counts.edit > 0) parts.push(`修改 ${counts.edit} 个文件`);
  if (counts.write > 0) parts.push(`写入 ${counts.write} 个文件`);
  if (counts.delete > 0) parts.push(`删除 ${counts.delete} 个文件`);
  if (counts.command > 0) parts.push(`执行 ${counts.command} 条命令`);
  if (counts.search > 0) parts.push(`搜索 ${counts.search} 次`);
  if (counts.fetch > 0) parts.push(`获取 ${counts.fetch} 项内容`);

  const label =
    counts.other === 0 && parts.length >= 1 && parts.length <= 2
      ? parts.join(' · ')
      : `已调用 ${total} 个工具`;

  return {
    state: 'done',
    label,
    countBadge: null,
  };
}

const ExpandToSidebarIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.45}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M2 5.4V4.25A2.25 2.25 0 0 1 4.25 2H5.4" opacity={0.28} />
    <path d="M14 10.6V11.75A2.25 2.25 0 0 1 11.75 14H10.6" opacity={0.28} />
    <path d="M9.6 3.5H12.5V6.4" />
    <path d="M9.1 6.9L12.5 3.5" />
    <path d="M6.4 12.5H3.5V9.6" />
    <path d="M6.9 9.1L3.5 12.5" />
  </svg>
);

const ShrinkToFloatingIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.45}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="5" y="5" width="6" height="6" rx="1.6" opacity={0.28} />
    <path d="M12.75 3.25L9.2 6.8" />
    <path d="M12 6.8H9.2V4" />
    <path d="M3.25 12.75L6.8 9.2" />
    <path d="M4 9.2H6.8V12" />
  </svg>
);

const EMPTY_TREE: TreeNode[] = [];

export function splitStreamingMarkdownBlocks(source: string): {
  committedBlocks: string[];
  committedEndOffset: number;
  trailing: string;
} {
  const committedBlocks: string[] = [];
  let committedEndOffset = 0;
  let blockStart = -1;
  let blockEnd = 0;
  let openFence: { char: '`' | '~'; length: number } | null = null;

  let pos = 0;
  const len = source.length;
  while (pos < len) {
    const nlIdx = source.indexOf('\n', pos);
    const hasNewline = nlIdx !== -1;
    const lineEnd = hasNewline ? nlIdx : len;
    const lineRaw = source.slice(pos, lineEnd);
    const line = lineRaw.endsWith('\r') ? lineRaw.slice(0, -1) : lineRaw;
    const nextPos = hasNewline ? nlIdx + 1 : len;

    if (openFence) {
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === openFence.char &&
        closeMatch[1].length >= openFence.length
      ) {
        openFence = null;
      }
      if (blockStart === -1) blockStart = pos;
      blockEnd = lineEnd;
      pos = nextPos;
      continue;
    }

    const isBlank = /^[ \t]*$/.test(line);
    if (isBlank) {
      if (hasNewline) {
        if (blockStart !== -1) {
          const blockText = source.slice(blockStart, blockEnd);
          if (blockText.trim().length > 0) {
            committedBlocks.push(blockText);
          }
          blockStart = -1;
          blockEnd = 0;
          committedEndOffset = nextPos;
        } else {
          committedEndOffset = nextPos;
        }
      }
      pos = nextPos;
      continue;
    }

    const backtickOpen = line.match(/^[ ]{0,3}(`{3,})[^`]*$/);
    if (backtickOpen) {
      openFence = { char: '`', length: backtickOpen[1].length };
    } else {
      const tildeOpen = line.match(/^[ ]{0,3}(~{3,})/);
      if (tildeOpen) {
        openFence = { char: '~', length: tildeOpen[1].length };
      }
    }

    if (blockStart === -1) {
      blockStart = pos;
    }
    blockEnd = lineEnd;
    pos = nextPos;
  }

  const trailing =
    committedEndOffset < len ? source.slice(committedEndOffset) : '';
  return { committedBlocks, committedEndOffset, trailing };
}

interface StreamingMarkdownCache {
  committedPrefix: string;
  committedHtml: string;
  lastSource: string;
  lastHtml: string;
}

interface AssistantMessageItemProps {
  msg: AgentMessage;
  isStreaming: boolean;
  isThinkingExpanded: boolean;
  isToolsExpanded: boolean;
  hasErrorBanner?: boolean;
  vaultPath: string;
  isNoteResolved: (target: string) => boolean;
  onToggleThinking: (msgId: string) => void;
  onToggleTools: (msgId: string) => void;
}

const AssistantMessageItem = React.memo<AssistantMessageItemProps>(
  ({
    msg,
    isStreaming,
    isThinkingExpanded,
    isToolsExpanded,
    hasErrorBanner,
    vaultPath,
    isNoteResolved,
    onToggleThinking,
    onToggleTools,
  }) => {
    const turnId = msg.role === 'assistant' ? msg.turnId : undefined;
    const rawTurnDiffs = useAgentStore((s) =>
      turnId ? s.turnDiffsByTurnId[turnId] : undefined
    );
    const streamingCacheRef = useRef<StreamingMarkdownCache | null>(null);

    const renderedHtml = useMemo(() => {
      if (msg.role !== 'assistant' || !msg.displayContent) {
        streamingCacheRef.current = null;
        return '';
      }

      if (!isStreaming) {
        streamingCacheRef.current = null;
        return renderMarkdownProse(msg.displayContent, {
          enableAiFileLinks: true,
          isNoteResolved,
        });
      }

      const source = msg.displayContent;
      const prev = streamingCacheRef.current;
      if (prev && prev.lastSource === source) {
        return prev.lastHtml;
      }

      const canReusePrefix =
        prev !== null &&
        prev.committedPrefix.length > 0 &&
        source.startsWith(prev.committedPrefix);

      const basePrefixLen = canReusePrefix ? prev.committedPrefix.length : 0;
      let committedHtml = canReusePrefix ? prev.committedHtml : '';
      const tail = basePrefixLen > 0 ? source.slice(basePrefixLen) : source;
      const { committedBlocks, committedEndOffset, trailing } =
        splitStreamingMarkdownBlocks(tail);

      for (const block of committedBlocks) {
        committedHtml += renderMarkdownProse(block, {
          deferCodeHighlight: true,
          enableAiFileLinks: true,
          isNoteResolved,
        });
      }

      const nextCommittedLen = basePrefixLen + committedEndOffset;
      const nextCommittedPrefix =
        nextCommittedLen > 0 ? source.slice(0, nextCommittedLen) : '';
      const trailingHtml =
        trailing.trim().length > 0
          ? renderMarkdownProse(trailing, {
              deferCodeHighlight: true,
              enableAiFileLinks: true,
              isNoteResolved,
            })
          : '';
      const fullHtml = committedHtml + trailingHtml;

      streamingCacheRef.current = {
        committedPrefix: nextCommittedPrefix,
        committedHtml,
        lastSource: source,
        lastHtml: fullHtml,
      };
      return fullHtml;
    }, [msg.role, msg.displayContent, isStreaming, isNoteResolved]);

    const toolSummary = useMemo(() => {
      if (!msg.toolCalls || msg.toolCalls.length === 0) return null;
      return summarizeToolCalls(msg.toolCalls, vaultPath);
    }, [msg.toolCalls, vaultPath]);

    const fileDiffs = useMemo(() => {
      if (!rawTurnDiffs || rawTurnDiffs.length === 0) return [];
      return rawTurnDiffs
        .map((fd) => {
          const legacy = fd as LegacyFileBlockDiffs;
          return {
            path: fd.path || legacy.filePath || fd.relPath,
            relPath: fd.relPath || fd.path || legacy.filePath || '',
            diffs: fd.diffs ?? legacy.blocks ?? [],
          };
        })
        .filter((fd) => fd.diffs.length > 0);
    }, [rawTurnDiffs]);

    if (msg.role === 'system') {
      return (
        <div
          className="beread-assistant-msg beread-assistant-msg-notice"
          data-notice-kind={msg.noticeKind}
          role="status"
        >
          <span className="beread-assistant-msg-notice-pill">
            {msg.displayContent}
          </span>
        </div>
      );
    }

    if (msg.role === 'user') {
      return (
        <div className="beread-assistant-msg beread-assistant-msg-user-wrap">
          {msg.contextChips && msg.contextChips.length > 0 && (
            <div className="beread-msg-ctx-row">
              {msg.contextChips.map((chip) => {
                const fileName = chip.path.split('/').pop() ?? chip.path;
                let tagText: string;
                if (chip.kind === 'active_doc') {
                  tagText = `当前: ${fileName}`;
                } else if (chip.kind === 'html_block') {
                  tagText =
                    chip.startLine && chip.endLine
                      ? `${fileName} HTML L${chip.startLine}-${chip.endLine}`
                      : `${fileName} HTML`;
                } else if (chip.kind === 'selection') {
                  tagText =
                    chip.startLine && chip.endLine
                      ? `${fileName} L${chip.startLine}-${chip.endLine}`
                      : `${fileName} 选区`;
                } else {
                  tagText = `@ ${fileName}`;
                }
                return (
                  <span
                    key={chip.id}
                    className={`beread-msg-ctx-tag${chip.kind === 'active_doc' ? ' is-active-doc' : ''}`}
                    title={chip.path}
                  >
                    {tagText}
                  </span>
                );
              })}
            </div>
          )}
          <div className="beread-assistant-msg-user">{msg.displayContent}</div>
        </div>
      );
    }

    const hasDiffs = Boolean(turnId) && fileDiffs.length > 0;
    const showFooter =
      Boolean(turnId) && !isStreaming && (Boolean(msg.canRevert) || hasDiffs);

    return (
      <div
        className={`beread-assistant-msg beread-assistant-msg-ai${isStreaming ? ' is-streaming' : ''}`}
      >
        {msg.thinking && (
          <div className="beread-activity-group">
            <button
              type="button"
              className={`beread-assistant-thinking-toggle${isThinkingExpanded ? ' is-expanded' : ''}`}
              aria-expanded={isThinkingExpanded}
              onClick={() => onToggleThinking(msg.id)}
            >
              <ChevronRightSmallIcon
                size={12}
                className="beread-thinking-chevron"
              />
              <span>思考过程</span>
            </button>
            {isThinkingExpanded && (
              <div className="beread-assistant-thinking-body">{msg.thinking}</div>
            )}
          </div>
        )}

        {msg.toolCalls && msg.toolCalls.length > 0 && toolSummary && (
          <div
            className={`beread-tool-group${isToolsExpanded ? ' is-expanded' : ''}${toolSummary.state === 'running' ? ' is-running' : toolSummary.state === 'error' ? ' is-err' : ''}`}
          >
            <button
              type="button"
              className={`beread-tool-group-toggle${isToolsExpanded ? ' is-expanded' : ''}`}
              aria-expanded={isToolsExpanded}
              onClick={() => onToggleTools(msg.id)}
            >
              <ChevronRightSmallIcon
                size={12}
                className="beread-tool-group-chevron"
              />
              {toolSummary.state === 'running' ? (
                <span className="beread-step-spinner" aria-hidden="true" />
              ) : toolSummary.state === 'error' ? (
                <span className="beread-tool-group-err-mark" aria-hidden="true">
                  <CloseIcon size={10} />
                </span>
              ) : null}
              <span className="beread-tool-group-label">{toolSummary.label}</span>
              {toolSummary.countBadge && (
                <span className="beread-tool-group-count">
                  {toolSummary.countBadge}
                </span>
              )}
            </button>

            {isToolsExpanded && (
              <div className="beread-tool-steps">
                {msg.toolCalls.map((tc) => {
                  const isErr = tc.done && !tc.ok;
                  const errSummary = isErr ? tc.summary?.trim() : '';
                  const formatted = formatToolStepDisplay(tc, vaultPath);
                  return (
                    <div
                      key={tc.callId}
                      className={`beread-tool-step${!tc.done ? ' is-running' : tc.ok ? '' : ' is-err'}`}
                      title={
                        errSummary
                          ? `${formatted.detail ? `${formatted.detail}\n` : ''}${errSummary}`
                          : formatted.detail || tc.inputPreview
                      }
                    >
                      <div className="beread-tool-step-main">
                        <span
                          className="beread-tool-step-mark"
                          aria-label={
                            !tc.done ? '进行中' : tc.ok ? '已完成' : '失败'
                          }
                        >
                          {!tc.done ? (
                            <span
                              className="beread-step-spinner"
                              aria-hidden="true"
                            />
                          ) : tc.ok ? (
                            <CheckmarkIcon size={11} />
                          ) : (
                            <CloseIcon size={10} />
                          )}
                        </span>
                        <span className="beread-tool-step-name">
                          {formatted.verb}
                        </span>
                        {formatted.detail && (
                          <span className="beread-tool-step-preview">
                            {formatted.detail}
                          </span>
                        )}
                      </div>
                      {errSummary && (
                        <div className="beread-tool-step-summary" role="note">
                          {errSummary}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {msg.displayContent ? (
          <div
            className="beread-assistant-body"
            dangerouslySetInnerHTML={{
              __html: renderedHtml,
            }}
          />
        ) : isStreaming ? (
          <div className="beread-thinking-inline">
            <span>正在思考与修订</span>
            <span className="beread-thinking-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </div>
        ) : msg.turnStatus === 'cancelled' ? (
          <div className="beread-assistant-status-note" role="status">
            已停止生成
          </div>
        ) : msg.turnStatus === 'error' && !hasErrorBanner ? (
          <div className="beread-assistant-status-note is-error" role="status">
            本轮执行失败
          </div>
        ) : msg.turnStatus === 'empty' && !hasDiffs ? (
          <div className="beread-assistant-status-note" role="status">
            本轮未产生回复或文档修改
          </div>
        ) : null}

        {showFooter && turnId && (
          <div className="beread-assistant-turn-footer">
            {hasDiffs && (
              <div
                className="beread-assistant-diff-list"
                aria-label="块级修改审阅"
              >
                {fileDiffs.map((fd) => (
                  <div key={fd.path} className="beread-assistant-diff-file">
                    <div
                      className="beread-assistant-diff-file-head"
                      title={fd.path}
                    >
                      {fd.relPath || fd.path.split('/').pop()}
                    </div>
                    {fd.diffs.map((block, idx) => {
                      const oldPreview = block.oldText
                        ? truncatePreview(block.oldText)
                        : '';
                      const newPreview = block.newText
                        ? truncatePreview(block.newText)
                        : '';
                      const blockTypeLabel =
                        block.blockType === 'html' ? 'html' : 'md';

                      return (
                        <div
                          key={block.blockId ?? `${fd.path}-${idx}`}
                          className="beread-assistant-diff-block"
                        >
                          <div className="beread-assistant-diff-meta">
                            <div className="beread-assistant-diff-badges">
                              <span
                                className={`beread-assistant-diff-kind is-${block.kind}`}
                              >
                                {DIFF_KIND_LABELS[block.kind] ?? block.kind}
                              </span>
                              <span className="beread-assistant-diff-type">
                                {blockTypeLabel}
                              </span>
                            </div>
                            <div className="beread-assistant-diff-actions">
                              <button
                                type="button"
                                className="beread-assistant-diff-btn is-accept"
                                onClick={() => {
                                  void useAgentStore
                                    .getState()
                                    .acceptBlock(
                                      turnId,
                                      fd.path,
                                      idx,
                                      block.blockId
                                    );
                                }}
                              >
                                接受
                              </button>
                              <button
                                type="button"
                                className="beread-assistant-diff-btn is-reject"
                                onClick={() => {
                                  void useAgentStore
                                    .getState()
                                    .rejectBlock(
                                      turnId,
                                      fd.path,
                                      idx,
                                      block.blockId
                                    );
                                }}
                              >
                                撤回
                              </button>
                            </div>
                          </div>

                          {(oldPreview || newPreview) && (
                            <div className="beread-assistant-diff-preview">
                              {block.kind !== 'added' && oldPreview && (
                                <div
                                  className="beread-assistant-diff-line is-old"
                                  title={block.oldText}
                                >
                                  - {oldPreview}
                                </div>
                              )}
                              {block.kind !== 'removed' && newPreview && (
                                <div
                                  className="beread-assistant-diff-line is-new"
                                  title={block.newText}
                                >
                                  + {newPreview}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}

            <div className="beread-assistant-turn-actions">
              {hasDiffs && (
                <button
                  type="button"
                  className="beread-assistant-turn-btn is-accept"
                  onClick={() => useAgentStore.getState().acceptAllDiffs(turnId)}
                >
                  全部接受
                </button>
              )}
              {msg.canRevert && (
                <button
                  type="button"
                  className="beread-assistant-turn-btn is-revert"
                  onClick={() => {
                    void useAgentStore.getState().revertTurn(turnId);
                  }}
                >
                  撤销整轮
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }
);
AssistantMessageItem.displayName = 'AssistantMessageItem';

interface AssistantMessageListHandle {
  notifyUserSend: () => void;
}

interface AssistantMessageListProps {
  assistantOpen: boolean;
  showMessageList: boolean;
  hasErrorBanner: boolean;
}

const AssistantMessageList = React.memo(
  forwardRef<AssistantMessageListHandle, AssistantMessageListProps>(
    ({ assistantOpen, showMessageList, hasErrorBanner }, ref) => {
      const messages = useAgentStore((s) => s.messages);
      const activeTurnId = useAgentStore((s) => s.activeTurnId);
      const isStreaming = useAgentStore((s) => s.isStreaming);
      const activeConversationId = useAgentStore((s) => s.activeConversationId);
      const vaultPath = useVaultStore((s) => s.vaultPath);
      const vaultTree = useVaultStore((s) => (showMessageList ? s.tree : EMPTY_TREE));

      const [expandedThinking, setExpandedThinking] = useState<
        Record<string, boolean>
      >({});
      const [expandedTools, setExpandedTools] = useState<
        Record<string, boolean>
      >({});

      const messagesContainerRef = useRef<HTMLDivElement>(null);
      const messagesEndRef = useRef<HTMLDivElement>(null);
      const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
      const scrollRafRef = useRef<number | null>(null);
      const isNearBottomRef = useRef(true);
      const lastScrollTopRef = useRef(0);
      const pendingSmoothScrollRef = useRef(false);
      const smoothScrollGuardUntilRef = useRef(0);
      const prevAssistantOpenRef = useRef(false);
      const prevConversationIdRef = useRef(activeConversationId);
      const prevAutoScrollStreamingRef = useRef(isStreaming);
      const prevMessageCountRef = useRef(messages.length);
      const prevLastMsgSnapshotRef = useRef<{
        id: string;
        displayContent: string;
        toolCalls: AgentMessage['toolCalls'];
        hasThinking: boolean;
      } | null>(null);
      const expandedThinkingRef = useRef(expandedThinking);
      expandedThinkingRef.current = expandedThinking;

      const clearScrollSchedules = useCallback(() => {
        if (scrollTimerRef.current !== null) {
          clearTimeout(scrollTimerRef.current);
          scrollTimerRef.current = null;
        }
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
      }, []);

      const scheduleScrollToBottom = useCallback(() => {
        if (scrollRafRef.current !== null) return;
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = null;
          const el = messagesContainerRef.current;
          if (!el || !isNearBottomRef.current) return;
          const scrollHeight = el.scrollHeight;
          const maxScrollTop = Math.max(0, scrollHeight - el.clientHeight);
          el.scrollTop = scrollHeight;
          lastScrollTopRef.current = maxScrollTop;
        });
      }, []);

      useImperativeHandle(
        ref,
        () => ({
          notifyUserSend: () => {
            pendingSmoothScrollRef.current = true;
            isNearBottomRef.current = true;
          },
        }),
        []
      );

      const handleMessagesScroll = useCallback(() => {
        const el = messagesContainerRef.current;
        if (!el) return;
        const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceToBottom < NEAR_BOTTOM_THRESHOLD_PX) {
          isNearBottomRef.current = true;
        } else if (el.scrollTop < lastScrollTopRef.current) {
          isNearBottomRef.current = false;
          clearScrollSchedules();
        } else if (performance.now() > smoothScrollGuardUntilRef.current) {
          isNearBottomRef.current = false;
          clearScrollSchedules();
        }
        lastScrollTopRef.current = el.scrollTop;
      }, [clearScrollSchedules]);

      const handleToggleThinking = useCallback((msgId: string) => {
        setExpandedThinking((prev) => ({
          ...prev,
          [msgId]: !prev[msgId],
        }));
      }, []);

      const handleToggleTools = useCallback((msgId: string) => {
        setExpandedTools((prev) => ({
          ...prev,
          [msgId]: !prev[msgId],
        }));
      }, []);

      const isNoteResolved = useCallback(
        (rawTarget: string): boolean => {
          const trimmed = rawTarget.trim();
          if (!trimmed) return true;
          const activePath = useVaultStore.getState().activePath ?? '';
          return resolveWikilinkTarget(
            trimmed,
            '',
            vaultTree,
            activePath,
            vaultPath
          ).exists;
        },
        [vaultTree, vaultPath]
      );

      const openAssistantLinkElement = useCallback(
        (linkEl: HTMLAnchorElement, newTab: boolean): boolean => {
          const vaultState = useVaultStore.getState();
          const normVault = vaultState.vaultPath
            ? normalizePosixPath(vaultState.vaultPath)
            : '';

          if (linkEl.hasAttribute('data-beread-file-link')) {
            // `data-beread-file-link` and `data-beread-file-hash` are already URI-decoded
            // once during Markdown rendering; never decode them a second time on click.
            const decodedPath = (
              linkEl.getAttribute('data-beread-file-link') ?? ''
            ).trim();
            const decodedHash = (
              linkEl.getAttribute('data-beread-file-hash') ?? ''
            ).trim();
            if (!decodedPath) return false;

            const linkKind =
              linkEl.getAttribute('data-beread-file-kind') ??
              (decodedPath.startsWith('/') ? 'file-url' : 'md-link');

            const { line, headingSlug } = parseLinkHashTarget(
              decodedHash,
              true
            );
            const targetOpts = {
              ...(line !== undefined ? { line } : {}),
              ...(headingSlug ? { headingSlug } : {}),
              newTab,
            };

            if (linkKind === 'file-url') {
              const absPath = normalizeAbsolutePosixPath(decodedPath);
              const isInVault =
                Boolean(normVault) &&
                (normVault === '/'
                  ? absPath.startsWith('/') && absPath.length > 1
                  : absPath.startsWith(`${normVault}/`));
              if (isInVault) {
                void vaultState.openFileAtTarget(absPath, targetOpts);
              } else {
                const fileName = absPath.split('/').pop() ?? absPath;
                void vaultState.revealInFinder(absPath).catch(() => {
                  vaultState.notifyStatus(`无法在 Finder 中定位：${fileName}`);
                });
                vaultState.notifyStatus(
                  `该文件位于当前库之外，已在 Finder 中定位：${fileName}`
                );
              }
              return true;
            }

            const resolvedAbs = resolveAiRelativePath(
              decodedPath,
              vaultState.tree,
              vaultState.activePath,
              vaultState.vaultPath
            );
            if (resolvedAbs) {
              void vaultState.openFileAtTarget(resolvedAbs, targetOpts);
              return true;
            }
            return false;
          }

          if (linkEl.hasAttribute('data-beread-md-link')) {
            const rawHref =
              linkEl.getAttribute('data-beread-md-link') ??
              linkEl.getAttribute('href') ??
              '';
            const trimmedHref = rawHref.trim();
            if (!trimmedHref) return false;

            const hashIdx = trimmedHref.indexOf('#');
            const rawPathPart =
              hashIdx === -1 ? trimmedHref : trimmedHref.slice(0, hashIdx);
            const rawHashPart =
              hashIdx === -1 ? '' : trimmedHref.slice(hashIdx + 1);
            const decodedPath = safeDecodeUri(rawPathPart.split('?')[0]).trim();
            if (!decodedPath) return false;

            const { line, headingSlug } = parseLinkHashTarget(rawHashPart);
            const targetOpts = {
              ...(line !== undefined ? { line } : {}),
              ...(headingSlug ? { headingSlug } : {}),
              newTab,
            };

            const resolvedAbs = resolveAiRelativePath(
              decodedPath,
              vaultState.tree,
              vaultState.activePath,
              vaultState.vaultPath
            );
            if (resolvedAbs) {
              void vaultState.openFileAtTarget(resolvedAbs, targetOpts);
              return true;
            }
            return false;
          }

          if (
            linkEl.classList.contains('beread-wikilink') &&
            linkEl.hasAttribute('data-wikilink-target')
          ) {
            const target = linkEl.getAttribute('data-wikilink-target') ?? '';
            const heading = linkEl.getAttribute('data-wikilink-heading') ?? '';
            const resolved = resolveWikilinkTarget(
              target,
              heading,
              vaultState.tree,
              vaultState.activePath ?? '',
              vaultState.vaultPath
            );
            if (resolved.exists && resolved.path) {
              const hashTarget = parseLinkHashTarget(heading);
              const headingSlug =
                hashTarget.line === undefined
                  ? hashTarget.headingSlug || resolved.headingSlug || undefined
                  : undefined;
              const targetOpts = {
                ...(hashTarget.line !== undefined ? { line: hashTarget.line } : {}),
                ...(headingSlug ? { headingSlug } : {}),
                newTab,
              };
              void vaultState.openFileAtTarget(resolved.path, targetOpts);
            } else {
              vaultState.notifyStatus(
                `未在当前库中找到笔记：${target || resolved.suggestedCreateRelPath}`
              );
            }
            return true;
          }

          const rawHref = (linkEl.getAttribute('href') ?? '').trim();
          if (/^(?:https?:\/\/|mailto:)/i.test(rawHref)) {
            if (isTauriRuntime()) {
              void import('@tauri-apps/plugin-opener')
                .then(({ openUrl }) => openUrl(rawHref))
                .catch(() => {
                  if (typeof window !== 'undefined') {
                    window.open(rawHref, '_blank', 'noopener,noreferrer');
                  }
                });
            } else if (typeof window !== 'undefined') {
              window.open(rawHref, '_blank', 'noopener,noreferrer');
            }
            return true;
          }

          if (isSafeLocalFileUrl(rawHref)) {
            const absPath = decodeFileUrlToPosixPath(rawHref);
            if (!absPath) return false;
            if (isMarkdownFilePath(absPath)) {
              const hashIdx = rawHref.indexOf('#');
              const rawHash = hashIdx !== -1 ? rawHref.slice(hashIdx + 1) : '';
              const { line, headingSlug } = parseLinkHashTarget(rawHash);
              if (line !== undefined || headingSlug) {
                void vaultState.openFileAtTarget(absPath, {
                  ...(line !== undefined ? { line } : {}),
                  ...(headingSlug ? { headingSlug } : {}),
                  newTab,
                });
              } else if (newTab) {
                void vaultState.selectFile(absPath, { newTab: true });
              } else {
                void vaultState.selectFile(absPath);
              }
            } else {
              const fileName = absPath.split('/').pop() ?? absPath;
              void vaultState.revealInFinder(absPath).catch(() => {
                vaultState.notifyStatus(`无法在 Finder 中定位：${fileName}`);
              });
            }
            return true;
          }

          return false;
        },
        []
      );

      const findHandledAssistantLink = (
        eventTarget: EventTarget | null
      ): HTMLAnchorElement | null => {
        const el =
          eventTarget instanceof Element
            ? eventTarget
            : eventTarget instanceof Node
              ? eventTarget.parentElement
              : null;
        if (!el || !el.closest('.beread-assistant-body')) return null;
        const link = el.closest('a');
        if (!(link instanceof HTMLAnchorElement)) return null;
        if (
          link.hasAttribute('data-beread-file-link') ||
          link.hasAttribute('data-beread-md-link') ||
          (link.classList.contains('beread-wikilink') &&
            link.hasAttribute('data-wikilink-target'))
        ) {
          return link;
        }
        const rawHref = (link.getAttribute('href') ?? '').trim();
        if (
          /^(?:https?:\/\/|mailto:)/i.test(rawHref) ||
          isSafeLocalFileUrl(rawHref)
        ) {
          return link;
        }
        return null;
      };

      const handleMessagesClick = useCallback(
        (e: React.MouseEvent<HTMLDivElement>) => {
          const linkEl = findHandledAssistantLink(e.target);
          if (!linkEl) return;
          e.preventDefault();
          openAssistantLinkElement(linkEl, e.metaKey || e.ctrlKey);
        },
        [openAssistantLinkElement]
      );

      const handleMessagesMouseDown = useCallback(
        (e: React.MouseEvent<HTMLDivElement>) => {
          if (e.button !== 1) return;
          const linkEl = findHandledAssistantLink(e.target);
          if (!linkEl) return;
          e.preventDefault();
        },
        []
      );

      const handleMessagesAuxClick = useCallback(
        (e: React.MouseEvent<HTMLDivElement>) => {
          if (e.button !== 1) return;
          const linkEl = findHandledAssistantLink(e.target);
          if (!linkEl) return;
          e.preventDefault();
          openAssistantLinkElement(linkEl, true);
        },
        [openAssistantLinkElement]
      );

      // Auto-scroll: smooth once on user send; immediate rAF on open/switch/append/turn-end;
      // 100ms timer-coalesced rAF during active streaming when near bottom.
      useEffect(() => {
        const justOpened = assistantOpen && !prevAssistantOpenRef.current;
        prevAssistantOpenRef.current = assistantOpen;

        const conversationChanged =
          activeConversationId !== prevConversationIdRef.current;
        prevConversationIdRef.current = activeConversationId;

        const wasStreaming = prevAutoScrollStreamingRef.current;
        prevAutoScrollStreamingRef.current = isStreaming;
        const turnJustFinished = wasStreaming && !isStreaming;

        const prevCount = prevMessageCountRef.current;
        prevMessageCountRef.current = messages.length;
        const messageAppended = messages.length > prevCount;

        const lastMsg =
          messages.length > 0 ? messages[messages.length - 1] : null;
        const prevSnap = prevLastMsgSnapshotRef.current;
        prevLastMsgSnapshotRef.current = lastMsg
          ? {
              id: lastMsg.id,
              displayContent: lastMsg.displayContent,
              toolCalls: lastMsg.toolCalls,
              hasThinking: Boolean(lastMsg.thinking),
            }
          : null;

        if (!assistantOpen) {
          clearScrollSchedules();
          return;
        }

        if (justOpened || conversationChanged) {
          isNearBottomRef.current = true;
        }

        if (pendingSmoothScrollRef.current) {
          pendingSmoothScrollRef.current = false;
          isNearBottomRef.current = true;
          smoothScrollGuardUntilRef.current = performance.now() + 450;
          clearScrollSchedules();
          messagesEndRef.current?.scrollIntoView({
            behavior: 'smooth',
            block: 'end',
          });
          return;
        }

        if (!isNearBottomRef.current) {
          clearScrollSchedules();
          return;
        }

        const shouldScrollImmediately =
          justOpened ||
          conversationChanged ||
          messageAppended ||
          turnJustFinished;

        if (shouldScrollImmediately) {
          clearScrollSchedules();
          scheduleScrollToBottom();
          return;
        }

        // Skip scroll work when only collapsed thinking text changed during streaming
        if (
          isStreaming &&
          lastMsg &&
          prevSnap &&
          lastMsg.role === 'assistant' &&
          lastMsg.id === prevSnap.id &&
          !expandedThinkingRef.current[lastMsg.id] &&
          lastMsg.displayContent === prevSnap.displayContent &&
          lastMsg.toolCalls === prevSnap.toolCalls &&
          Boolean(lastMsg.thinking) === prevSnap.hasThinking
        ) {
          return;
        }

        if (isStreaming) {
          if (scrollTimerRef.current !== null) return;
          scrollTimerRef.current = setTimeout(() => {
            scrollTimerRef.current = null;
            if (!isNearBottomRef.current) return;
            scheduleScrollToBottom();
          }, STREAM_AUTO_SCROLL_INTERVAL_MS);
          return;
        }

        clearScrollSchedules();
        scheduleScrollToBottom();
      }, [
        messages,
        isStreaming,
        assistantOpen,
        activeConversationId,
        clearScrollSchedules,
        scheduleScrollToBottom,
      ]);

      useEffect(() => {
        return () => {
          clearScrollSchedules();
        };
      }, [clearScrollSchedules]);

      const lastAssistantMessageId = useMemo(() => {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === 'assistant') {
            return messages[i].id;
          }
        }
        return null;
      }, [messages]);

      return (
        <>
          <div
            ref={messagesContainerRef}
            className="beread-assistant-messages"
            onScroll={handleMessagesScroll}
            onClick={handleMessagesClick}
            onMouseDown={handleMessagesMouseDown}
            onAuxClick={handleMessagesAuxClick}
          >
            {showMessageList && (
              <>
                {messages.length === 0 ? (
                  <div className="beread-assistant-empty">
                    <div className="beread-assistant-empty-badge" aria-hidden="true">
                      <SparklesAiIcon size={32} />
                    </div>
                    <p className="beread-assistant-empty-title">
                      与 AI 一起打磨这篇笔记
                    </p>
                    <p className="beread-assistant-empty-sub">
                      输入要求修改段落或解释概念，可点击 HTML 块上的「问 AI」，或输入{' '}
                      <code>@</code> 提及库中其他 Markdown 文件。
                    </p>
                  </div>
                ) : (
                  messages.map((msg) => (
                    <AssistantMessageItem
                      key={msg.id}
                      msg={msg}
                      isStreaming={isStreaming && msg.turnId === activeTurnId}
                      isThinkingExpanded={Boolean(expandedThinking[msg.id])}
                      isToolsExpanded={Boolean(expandedTools[msg.id])}
                      hasErrorBanner={
                        hasErrorBanner && msg.id === lastAssistantMessageId
                      }
                      vaultPath={vaultPath}
                      isNoteResolved={isNoteResolved}
                      onToggleThinking={handleToggleThinking}
                      onToggleTools={handleToggleTools}
                    />
                  ))
                )}
                <div ref={messagesEndRef} />
              </>
            )}
          </div>
          <OverlayScrollbar
            scrollRef={messagesContainerRef}
            topInset={6}
            bottomInset={6}
          />
        </>
      );
    }
  )
);
AssistantMessageList.displayName = 'AssistantMessageList';

interface ComposerHandle {
  dismissOverlays: () => boolean;
}

interface ComposerProps {
  assistantOpen: boolean;
  onUserSend: () => void;
  onCloseHistory?: () => void;
  initialDraft?: string;
  onDraftChange?: (draft: string) => void;
}

const Composer = React.memo(
  forwardRef<ComposerHandle, ComposerProps>(
    ({ assistantOpen, onUserSend, onCloseHistory, initialDraft, onDraftChange }, ref) => {
    const providers = useAgentStore((s) => s.providers);
    const activeProvider = useAgentStore((s) => s.activeProvider);
    const modelByProvider = useAgentStore((s) => s.modelByProvider);
    const setActiveProvider = useAgentStore((s) => s.setActiveProvider);
    const setActiveModel = useAgentStore((s) => s.setActiveModel);
    const permissionMode = useAgentStore((s) => s.permissionMode);
    const setPermissionMode = useAgentStore((s) => s.setPermissionMode);
    const contextChips = useAgentStore((s) => s.contextChips);
    const addContextChip = useAgentStore((s) => s.addContextChip);
    const removeContextChip = useAgentStore((s) => s.removeContextChip);
    const isStreaming = useAgentStore((s) => s.isStreaming);
    const sendPrompt = useAgentStore((s) => s.sendPrompt);
    const cancelActiveTurn = useAgentStore((s) => s.cancelActiveTurn);

    const [draft, setDraft] = useState(initialDraft ?? '');
    const [mentionQuery, setMentionQuery] = useState<string | null>(null);
    const [mentionIndex, setMentionIndex] = useState(0);
    const [modelMenuOpen, setModelMenuOpen] = useState(false);
    const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);

    useEffect(() => {
      onDraftChange?.(draft);
    }, [draft, onDraftChange]);

    const isMentionActive = assistantOpen && mentionQuery !== null;
    const tree = useVaultStore((s) => (isMentionActive ? s.tree : EMPTY_TREE));
    const vaultPath = useVaultStore((s) => s.vaultPath);

    const composerWrapRef = useRef<HTMLDivElement>(null);
    const capsuleWrapRef = useRef<HTMLDivElement>(null);
    const permissionWrapRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const mentionRangeRef = useRef<{ start: number; end: number } | null>(null);
    const mentionItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const mentionQueryRef = useRef<string | null>(mentionQuery);
    mentionQueryRef.current = mentionQuery;
    const suppressCaretSyncRef = useRef(false);

    const markdownFiles = useMemo(
      () => (isMentionActive ? flattenMarkdownFiles(tree) : []),
      [isMentionActive, tree]
    );
    const markdownEntries = useMemo(
      () =>
        isMentionActive
          ? markdownFiles.map((fullPath) => ({
              fullPath,
              relPath: toVaultRelPath(fullPath, vaultPath),
            }))
          : [],
      [isMentionActive, markdownFiles, vaultPath]
    );

    const mentionResults = useMemo(() => {
      if (!isMentionActive || mentionQuery === null) return [];
      const q = mentionQuery.toLowerCase();
      return markdownEntries
        .filter((entry) => entry.relPath.toLowerCase().includes(q))
        .slice(0, 12);
    }, [isMentionActive, markdownEntries, mentionQuery]);
    const isMentionOpen = mentionQuery !== null;

    useEffect(() => {
      if (isMentionOpen && mentionResults.length > 0 && mentionIndex >= mentionResults.length) {
        setMentionIndex(0);
      }
    }, [isMentionOpen, mentionIndex, mentionResults.length]);

    useEffect(() => {
      if (!isMentionOpen || mentionResults.length === 0) return;
      mentionItemRefs.current[mentionIndex]?.scrollIntoView?.({
        block: 'nearest',
      });
    }, [isMentionOpen, mentionIndex, mentionResults.length]);

    const providerList = useMemo(() => buildProviderList(providers), [providers]);
    const selectedProvider =
      providerList.find((p) => p.id === activeProvider) ?? providerList[0];
    const selectedProviderInfo = useMemo<AgentProviderInfo>(
      () =>
        providers.find((p) => p.id === activeProvider) ?? {
          id: selectedProvider.id,
          label: selectedProvider.label,
          available: selectedProvider.available,
        },
      [providers, activeProvider, selectedProvider]
    );
    const selectedModelId = modelByProvider[activeProvider] ?? null;
    const providerModels = useMemo(
      () => getModelsForProvider(activeProvider, providers, selectedModelId),
      [activeProvider, providers, selectedModelId]
    );
    const selectedModelOption =
      providerModels.find((m) => m.id === selectedModelId) ?? providerModels[0];
    const modelPillLabel = useMemo(
      () => formatAgentModelPillLabel(selectedProviderInfo, selectedModelId),
      [selectedProviderInfo, selectedModelId]
    );
    const modelCapsuleFullLabel = `${selectedProvider.label} · ${selectedModelOption.label}`;

    // Auto-grow composer textarea smoothly up to 140px
    useEffect(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
    }, [draft, assistantOpen]);

    // Focus composer when opening panel; close menus when collapsing
    useEffect(() => {
      if (assistantOpen) {
        const timer = setTimeout(() => {
          textareaRef.current?.focus();
        }, 60);
        return () => clearTimeout(timer);
      } else {
        clearAiTypingActivity();
        setModelMenuOpen(false);
        setPermissionMenuOpen(false);
        setMentionQuery(null);
      }
    }, [assistantOpen]);

    useEffect(() => {
      return () => {
        clearAiTypingActivity();
      };
    }, []);

    // Close composer menus when streaming begins
    useEffect(() => {
      if (isStreaming) {
        setModelMenuOpen(false);
        setPermissionMenuOpen(false);
      }
    }, [isStreaming]);

    // Close model menu on capture-phase outside pointerdown or window blur
    useEffect(() => {
      if (!modelMenuOpen) return;
      const handleOutsideClick = (e: PointerEvent) => {
        const target = e.target as Node | null;
        if (
          capsuleWrapRef.current &&
          target &&
          !capsuleWrapRef.current.contains(target)
        ) {
          setModelMenuOpen(false);
        }
      };
      const handleWindowBlur = () => {
        setModelMenuOpen(false);
      };
      document.addEventListener('pointerdown', handleOutsideClick, true);
      window.addEventListener('blur', handleWindowBlur);
      return () => {
        document.removeEventListener('pointerdown', handleOutsideClick, true);
        window.removeEventListener('blur', handleWindowBlur);
      };
    }, [modelMenuOpen]);

    // Close permission menu on capture-phase outside pointerdown or window blur
    useEffect(() => {
      if (!permissionMenuOpen) return;
      const handleOutsideClick = (e: PointerEvent) => {
        const target = e.target as Node | null;
        if (
          permissionWrapRef.current &&
          target &&
          !permissionWrapRef.current.contains(target)
        ) {
          setPermissionMenuOpen(false);
        }
      };
      const handleWindowBlur = () => {
        setPermissionMenuOpen(false);
      };
      document.addEventListener('pointerdown', handleOutsideClick, true);
      window.addEventListener('blur', handleWindowBlur);
      return () => {
        document.removeEventListener('pointerdown', handleOutsideClick, true);
        window.removeEventListener('blur', handleWindowBlur);
      };
    }, [permissionMenuOpen]);

    // Close mention popover on capture-phase outside pointerdown or window blur
    useEffect(() => {
      if (!isMentionOpen) return;
      const handleOutsideClick = (e: PointerEvent) => {
        const target = e.target as Node | null;
        if (
          composerWrapRef.current &&
          target &&
          !composerWrapRef.current.contains(target)
        ) {
          setMentionQuery(null);
        }
      };
      const handleWindowBlur = () => {
        setMentionQuery(null);
      };
      document.addEventListener('pointerdown', handleOutsideClick, true);
      window.addEventListener('blur', handleWindowBlur);
      return () => {
        document.removeEventListener('pointerdown', handleOutsideClick, true);
        window.removeEventListener('blur', handleWindowBlur);
      };
    }, [isMentionOpen]);

    useImperativeHandle(
      ref,
      () => ({
        dismissOverlays: () => {
          if (permissionMenuOpen) {
            setPermissionMenuOpen(false);
            return true;
          }
          if (modelMenuOpen) {
            setModelMenuOpen(false);
            return true;
          }
          if (isMentionOpen) {
            setMentionQuery(null);
            return true;
          }
          return false;
        },
      }),
      [permissionMenuOpen, modelMenuOpen, isMentionOpen]
    );

    const handleCompositionActivity = useCallback(() => {
      notifyAiTypingActivity();
    }, []);

    const handleTextareaBlur = useCallback(() => {
      clearAiTypingActivity();
    }, []);

    const syncMentionFromCaret = useCallback(
      (
        value: string,
        selectionStart: number | null,
        selectionEnd: number | null
      ) => {
        if (
          selectionStart === null ||
          (selectionEnd !== null && selectionStart !== selectionEnd)
        ) {
          mentionRangeRef.current = null;
          if (mentionQueryRef.current !== null) {
            setMentionQuery(null);
          }
          return;
        }
        const beforeCursor = value.slice(0, selectionStart);
        const match = beforeCursor.match(/(?:^|\s)(@([^\r\n@]*))$/);
        if (match) {
          const tokenStart = selectionStart - match[1].length;
          const afterMatch = value.slice(selectionStart).match(/^[^\s@]*/);
          const tokenEnd = selectionStart + (afterMatch ? afterMatch[0].length : 0);
          mentionRangeRef.current = { start: tokenStart, end: tokenEnd };
          const nextQuery = match[2];
          if (mentionQueryRef.current !== nextQuery) {
            setMentionQuery(nextQuery);
            setMentionIndex(0);
          }
        } else {
          mentionRangeRef.current = null;
          if (mentionQueryRef.current !== null) {
            setMentionQuery(null);
          }
        }
      },
      []
    );

    const handleDraftChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      notifyAiTypingActivity();
      const next = e.target.value;
      setDraft(next);

      const cursor = e.target.selectionStart ?? next.length;
      syncMentionFromCaret(next, cursor, cursor);
    };

    const handleComposerCaretSync = (
      e: React.SyntheticEvent<HTMLTextAreaElement>
    ) => {
      if (suppressCaretSyncRef.current || mentionQueryRef.current === null) return;
      const el = e.currentTarget;
      syncMentionFromCaret(el.value, el.selectionStart, el.selectionEnd);
    };

    const handleComposerKeyUp = (
      e: React.KeyboardEvent<HTMLTextAreaElement>
    ) => {
      if (mentionQueryRef.current === null) return;
      if (
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        (!isMentionOpen && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))
      ) {
        const el = e.currentTarget;
        syncMentionFromCaret(el.value, el.selectionStart, el.selectionEnd);
      }
    };

    const handleMentionButtonClick = () => {
      const el = textareaRef.current;
      if (isMentionOpen) {
        mentionRangeRef.current = null;
        setMentionQuery(null);
        el?.focus();
        return;
      }
      setModelMenuOpen(false);
      setPermissionMenuOpen(false);
      onCloseHistory?.();
      const cursor = el?.selectionStart ?? draft.length;
      const before = draft.slice(0, cursor);
      const after = draft.slice(cursor);
      if (/(?:^|\s)@$/.test(before)) {
        mentionRangeRef.current = { start: cursor - 1, end: cursor };
        setMentionQuery('');
        setMentionIndex(0);
        el?.focus();
        return;
      }
      const needsSpace = before.length > 0 && !/\s$/.test(before);
      const insertion = needsSpace ? ' @' : '@';
      const nextDraft = `${before}${insertion}${after}`;
      const nextCursor = before.length + insertion.length;
      mentionRangeRef.current = { start: nextCursor - 1, end: nextCursor };
      setDraft(nextDraft);
      setMentionQuery('');
      setMentionIndex(0);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          suppressCaretSyncRef.current = true;
          try {
            textareaRef.current.focus();
            textareaRef.current.setSelectionRange(nextCursor, nextCursor);
          } finally {
            suppressCaretSyncRef.current = false;
          }
        }
      });
    };

    const insertMention = (filePath: string) => {
      addContextChip({
        id: `file:${filePath}`,
        kind: 'file',
        path: filePath,
      });

      const el = textareaRef.current;
      const range = mentionRangeRef.current;
      let nextDraft: string;
      let nextCursor: number;
      if (
        range &&
        range.start >= 0 &&
        range.end <= draft.length &&
        draft.slice(range.start, range.end).startsWith('@')
      ) {
        const before = draft.slice(0, range.start);
        const after = draft.slice(range.end);
        if (before.endsWith(' ') && after.startsWith(' ')) {
          nextDraft = `${before}${after.slice(1)}`;
        } else {
          nextDraft = `${before}${after}`;
        }
        nextCursor = before.length;
      } else {
        const cursor = el?.selectionStart ?? draft.length;
        const beforeCursor = draft.slice(0, cursor);
        const afterCursor = draft.slice(cursor);
        const replacedBefore = beforeCursor.replace(/@([^\r\n@]*)$/, '');
        if (replacedBefore.endsWith(' ') && afterCursor.startsWith(' ')) {
          nextDraft = `${replacedBefore}${afterCursor.slice(1)}`;
        } else {
          nextDraft = `${replacedBefore}${afterCursor}`;
        }
        nextCursor = replacedBefore.length;
      }
      mentionRangeRef.current = null;
      setDraft(nextDraft);
      setMentionQuery(null);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          suppressCaretSyncRef.current = true;
          try {
            textareaRef.current.focus();
            textareaRef.current.setSelectionRange(nextCursor, nextCursor);
          } finally {
            suppressCaretSyncRef.current = false;
          }
        }
      });
    };

    const handleSend = () => {
      const trimmed = draft.trim();
      if (!trimmed || isStreaming) return;
      clearAiTypingActivity();
      setDraft('');
      setMentionQuery(null);
      setModelMenuOpen(false);
      setPermissionMenuOpen(false);
      onUserSend();
      void sendPrompt(trimmed);
    };

    const handleComposerKeyDown = (
      e: React.KeyboardEvent<HTMLTextAreaElement>
    ) => {
      if (
        e.nativeEvent.isComposing ||
        e.keyCode === 229 ||
        e.nativeEvent.keyCode === 229
      ) {
        return;
      }

      if (isMentionOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setMentionQuery(null);
          return;
        }
        if (mentionResults.length > 0) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setMentionIndex((i) => (i + 1) % mentionResults.length);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setMentionIndex(
              (i) => (i - 1 + mentionResults.length) % mentionResults.length
            );
            return;
          }
          if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault();
            const chosen = mentionResults[mentionIndex];
            if (chosen) {
              insertMention(chosen.fullPath);
            }
            return;
          }
        }
      }

      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        handleSend();
        return;
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    };

    return (
      <div className="beread-assistant-composer" ref={composerWrapRef}>
        {isMentionOpen && (
          <div
            className="beread-assistant-mention-popover"
            role="listbox"
            aria-label="提及文件"
          >
            {mentionResults.length === 0 ? (
              <div className="beread-assistant-mention-empty" role="status">
                无匹配文件
              </div>
            ) : (
              mentionResults.map((entry, idx) => (
                <button
                  key={entry.fullPath}
                  ref={(el) => {
                    mentionItemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  className={`beread-assistant-mention-item${idx === mentionIndex ? ' is-active' : ''}`}
                  onClick={() => insertMention(entry.fullPath)}
                >
                  <span className="beread-assistant-mention-path">
                    @{entry.relPath}
                  </span>
                </button>
              ))
            )}
          </div>
        )}

        <div className="beread-composer-card">
          {contextChips.length > 0 && (
            <div className="beread-chips-tray">
              {contextChips.map((chip) => {
                const fileName = chip.path.split('/').pop() ?? chip.path;
                const kindClass =
                  chip.kind === 'active_doc'
                    ? ' is-active-doc'
                    : chip.kind === 'html_block'
                      ? ' is-html'
                      : chip.kind === 'selection'
                        ? ' is-selection'
                        : chip.kind === 'file'
                          ? ' is-file'
                          : '';

                let label: string;
                if (chip.kind === 'active_doc') {
                  label = `当前文档 · ${fileName}`;
                } else if (chip.kind === 'html_block') {
                  label =
                    chip.startLine && chip.endLine
                      ? `${fileName} · HTML 块 L${chip.startLine}–${chip.endLine}`
                      : `${fileName} · HTML 块`;
                } else if (chip.kind === 'selection') {
                  label =
                    chip.startLine && chip.endLine
                      ? `${fileName} · L${chip.startLine}–${chip.endLine}`
                      : `${fileName} · 选区`;
                } else {
                  label = `@ ${fileName}`;
                }

                const chipTitle =
                  chip.kind === 'active_doc'
                    ? `当前打开文档：${chip.path}（AI 按需读取全文）`
                    : chip.excerpt
                      ? `${chip.path}\n${chip.excerpt}`
                      : chip.path;

                return (
                  <span
                    key={chip.id}
                    className={`beread-ctx-chip${kindClass}`}
                    title={chipTitle}
                  >
                    <span className="beread-ctx-chip-label">{label}</span>
                    <button
                      type="button"
                      className="beread-ctx-chip-x"
                      onClick={() => removeContextChip(chip.id)}
                      aria-label={`移除 ${label}`}
                    >
                      <CloseIcon size={10} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="beread-composer-textarea"
            value={draft}
            onChange={handleDraftChange}
            onKeyDown={handleComposerKeyDown}
            onKeyUp={handleComposerKeyUp}
            onSelect={handleComposerCaretSync}
            onClick={handleComposerCaretSync}
            onCompositionStart={handleCompositionActivity}
            onCompositionUpdate={handleCompositionActivity}
            onBlur={handleTextareaBlur}
            placeholder="让 AI 修改或解释…  @ 提及文件"
            rows={1}
          />

          <div className="beread-composer-footer">
            <div className="beread-composer-toolbar-left">
              <button
                type="button"
                className={`beread-mention-trigger-btn${isMentionOpen ? ' is-active' : ''}`}
                onClick={handleMentionButtonClick}
                title="提及文件 (@)"
                aria-label="提及文件"
              >
                @
              </button>

              <div className="beread-model-capsule-wrap" ref={capsuleWrapRef}>
                <button
                  type="button"
                  className={`beread-model-capsule${modelMenuOpen ? ' is-open' : ''}`}
                  aria-label={modelCapsuleFullLabel}
                  aria-haspopup="menu"
                  aria-expanded={modelMenuOpen}
                  disabled={isStreaming}
                  title={
                    isStreaming
                      ? '等待当前回复完成后切换助手或模型'
                      : modelCapsuleFullLabel
                  }
                  onClick={() => {
                    if (isStreaming) return;
                    const willOpen = !modelMenuOpen;
                    if (willOpen) {
                      setPermissionMenuOpen(false);
                      setMentionQuery(null);
                      onCloseHistory?.();
                    }
                    setModelMenuOpen(willOpen);
                    if (
                      willOpen &&
                      (providers.length === 0 || providers.some((p) => !p.available))
                    ) {
                      void useAgentStore
                        .getState()
                        .refreshProviders({ persistPrefs: false })
                        .catch(() => undefined);
                    }
                  }}
                >
                  <span className="beread-model-capsule-label">
                    {modelPillLabel}
                  </span>
                  <ChevronDownIcon
                    size={11}
                    className="beread-model-capsule-caret"
                  />
                </button>

                {modelMenuOpen && !isStreaming && (
                  <div
                    className="beread-model-menu"
                    role="menu"
                    aria-label="选择助手与模型"
                  >
                    <div className="beread-menu-section-title">助手</div>
                    <div className="beread-menu-list">
                      {providerList.map((p) => {
                        const isSelected = p.id === activeProvider;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            className={`beread-menu-row${isSelected ? ' is-selected' : ''}`}
                            disabled={!p.available || isStreaming}
                            onClick={() => {
                              if (!p.available || isStreaming) return;
                              setActiveProvider(p.id);
                            }}
                          >
                            <span className="beread-menu-row-left">
                              <span
                                className={`beread-provider-status-dot${p.available ? '' : ' is-off'}`}
                              />
                              <span className="beread-menu-row-label">
                                {p.label}
                              </span>
                            </span>
                            {!p.available ? (
                              <span className="beread-menu-badge-uninstalled">
                                {p.id === 'tivano' ? '需要安装并更新 Tivano' : '未安装'}
                              </span>
                            ) : isSelected ? (
                              <CheckmarkIcon
                                size={12}
                                className="beread-menu-check"
                              />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>

                    <div className="beread-menu-divider" />

                    <div className="beread-menu-section-title">模型</div>
                    <div className="beread-menu-list is-scrollable">
                      {providerModels.map((m) => {
                        const isSelected = m.id === selectedModelOption.id;
                        return (
                          <button
                            key={m.id ?? '__default__'}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            className={`beread-menu-row${isSelected ? ' is-selected' : ''}`}
                            disabled={isStreaming}
                            onClick={() => {
                              if (isStreaming) return;
                              setActiveModel(m.id);
                              setModelMenuOpen(false);
                            }}
                          >
                            <span
                              className="beread-menu-row-label"
                              title={m.label}
                            >
                              {m.label}
                            </span>
                            {isSelected && (
                              <CheckmarkIcon
                                size={12}
                                className="beread-menu-check"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div
                className="beread-permission-capsule-wrap"
                ref={permissionWrapRef}
              >
                <button
                  type="button"
                  className={`beread-model-capsule beread-permission-capsule${permissionMenuOpen ? ' is-open' : ''}`}
                  aria-label="选择访问权限"
                  aria-haspopup="menu"
                  aria-expanded={permissionMenuOpen}
                  disabled={isStreaming}
                  title={
                    isStreaming
                      ? '等待当前回复完成后切换访问权限'
                      : '切换 AI 访问权限'
                  }
                  onClick={() => {
                    if (isStreaming) return;
                    const willOpen = !permissionMenuOpen;
                    if (willOpen) {
                      setModelMenuOpen(false);
                      setMentionQuery(null);
                      onCloseHistory?.();
                    }
                    setPermissionMenuOpen(willOpen);
                  }}
                >
                  <span className="beread-permission-capsule-label">
                    {(!supportsProviderFullAccess(activeProvider, providers) ||
                    permissionMode === 'vault_only')
                      ? '仅当前库'
                      : '完全访问'}
                  </span>
                  <ChevronDownIcon
                    size={11}
                    className="beread-model-capsule-caret"
                  />
                </button>

                {permissionMenuOpen && !isStreaming && (
                  <div
                    className="beread-model-menu beread-permission-menu"
                    role="menu"
                    aria-label="选择访问权限"
                  >
                    <div className="beread-menu-section-title">访问权限</div>
                    <div className="beread-menu-list">
                      {PERMISSION_MODE_OPTIONS.map((opt) => {
                        const fullAccessSupported = supportsProviderFullAccess(
                          activeProvider,
                          providers
                        );
                        const effectivePermissionMode: AgentPermissionMode =
                          fullAccessSupported ? permissionMode : 'vault_only';
                        const isOptionDisabled =
                          isStreaming ||
                          (opt.id === 'full_access' && !fullAccessSupported);
                        const isSelected = opt.id === effectivePermissionMode;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            className={`beread-menu-row beread-permission-menu-row${isSelected ? ' is-selected' : ''}`}
                            disabled={isOptionDisabled}
                            onClick={() => {
                              if (isOptionDisabled) return;
                              setPermissionMode(opt.id);
                              setPermissionMenuOpen(false);
                            }}
                          >
                            <span className="beread-permission-menu-copy">
                              <span className="beread-permission-menu-title">
                                {opt.label}
                              </span>
                              <span className="beread-permission-menu-sub">
                                {opt.subtitle}
                              </span>
                            </span>
                            {opt.id === 'full_access' && !fullAccessSupported ? (
                              <span className="beread-menu-badge-uninstalled">
                                {activeProvider === 'tivano'
                                  ? '需更新 Tivano'
                                  : `${selectedProvider.label} 暂不支持`}
                              </span>
                            ) : isSelected ? (
                              <CheckmarkIcon
                                size={12}
                                className="beread-menu-check"
                              />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {isStreaming ? (
              <button
                type="button"
                className="beread-send-circle-btn is-stop"
                onClick={() => {
                  void cancelActiveTurn();
                }}
                title="停止生成"
                aria-label="停止生成"
              >
                <StopSquareIcon size={11} />
              </button>
            ) : (
              <button
                type="button"
                className="beread-send-circle-btn"
                disabled={!draft.trim()}
                onClick={handleSend}
                title="发送"
                aria-label="发送"
              >
                <ArrowUpSendIcon size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  })
);
Composer.displayName = 'Composer';

export interface AiAssistantPanelHandle {
  containsTarget: (node: Node) => boolean;
  dismissOverlays: () => boolean;
}

export interface AiAssistantPanelProps {
  assistantOpen: boolean;
  layout?: AssistantLayoutMode;
  initialDraft?: string;
  onDraftChange?: (draft: string) => void;
}

export const AiAssistantPanel = forwardRef<
  AiAssistantPanelHandle,
  AiAssistantPanelProps
>(({ assistantOpen, layout, initialDraft, onDraftChange }, ref) => {
  const storeAssistantLayout = useAgentStore((s) => s.assistantLayout);
  const toggleAssistantLayout = useAgentStore((s) => s.toggleAssistantLayout);
  const providers = useAgentStore((s) => s.providers);
  const activeProvider = useAgentStore((s) => s.activeProvider);
  const isStreaming = useAgentStore((s) => s.isStreaming);
  const pendingPermissions = useAgentStore((s) => s.pendingPermissions);
  const respondPermission = useAgentStore((s) => s.respondPermission);
  const lastError = useAgentStore((s) => s.lastError);
  const retryLastTurn = useAgentStore((s) => s.retryLastTurn);
  const clearError = useAgentStore((s) => s.clearError);
  const activeConversationId = useAgentStore((s) => s.activeConversationId);
  const conversations = useAgentStore((s) => s.conversations);
  const startNewConversation = useAgentStore((s) => s.startNewConversation);
  const switchConversation = useAgentStore((s) => s.switchConversation);
  const deleteConversation = useAgentStore((s) => s.deleteConversation);

  const activeFilePath = useVaultStore((s) => s.activePath);
  const vaultPath = useVaultStore((s) => s.vaultPath);

  const effectiveLayout = layout ?? storeAssistantLayout;
  const isDocked = effectiveLayout === 'sidebar';

  const [listMounted, setListMounted] = useState(assistantOpen);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<'all' | 'current_doc'>('all');

  const panelRef = useRef<HTMLElement>(null);
  const historyTriggerRef = useRef<HTMLButtonElement>(null);
  const historyPopoverRef = useRef<HTMLDivElement>(null);
  const messageListRef = useRef<AssistantMessageListHandle>(null);
  const composerRef = useRef<ComposerHandle>(null);

  const showMessageList = assistantOpen || listMounted;

  // Mount message list immediately on open; unmount after panel close transition completes
  useEffect(() => {
    if (assistantOpen) {
      setListMounted(true);
      return;
    }
    if (!listMounted) return;
    const timer = setTimeout(() => {
      setListMounted(false);
    }, PANEL_CLOSE_TRANSITION_MS);
    return () => clearTimeout(timer);
  }, [assistantOpen, listMounted]);

  // Close history popover when collapsing
  useEffect(() => {
    if (!assistantOpen) {
      setHistoryOpen(false);
    }
  }, [assistantOpen]);

  // Close history popover on capture-phase outside pointerdown or window blur
  useEffect(() => {
    if (!historyOpen) return;
    const handleOutsideClick = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !historyPopoverRef.current?.contains(target) &&
        !historyTriggerRef.current?.contains(target)
      ) {
        setHistoryOpen(false);
      }
    };
    const handleWindowBlur = () => {
      setHistoryOpen(false);
    };
    document.addEventListener('pointerdown', handleOutsideClick, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handleOutsideClick, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [historyOpen]);

  const handleCloseHistory = useCallback(() => {
    setHistoryOpen(false);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      containsTarget: (node: Node) => Boolean(panelRef.current?.contains(node)),
      dismissOverlays: () => {
        if (historyOpen) {
          setHistoryOpen(false);
          return true;
        }
        if (composerRef.current?.dismissOverlays()) {
          return true;
        }
        return false;
      },
    }),
    [historyOpen]
  );

  const handleUserSend = useCallback(() => {
    messageListRef.current?.notifyUserSend();
  }, []);

  const providerList = useMemo(() => buildProviderList(providers), [providers]);
  const selectedProvider =
    providerList.find((p) => p.id === activeProvider) ?? providerList[0];

  const showSetupHint =
    providers.length > 0 && selectedProvider !== undefined && !selectedProvider.available;
  const pendingPermissionCards = useMemo(
    () => pendingPermissions.filter((req) => !req.status || req.status === 'pending'),
    [pendingPermissions]
  );

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) ?? null,
    [conversations, activeConversationId]
  );
  const activeConversationTitle = activeConversation?.title?.trim() ?? '';
  const firstUserDisplayContent = useAgentStore((s) => {
    if (activeConversationTitle) return '';
    for (let i = 0; i < s.messages.length; i++) {
      if (s.messages[i].role === 'user') {
        return s.messages[i].displayContent;
      }
    }
    return '';
  });
  const sessionTitle = useMemo(() => {
    if (activeConversationTitle) return activeConversationTitle;
    if (!firstUserDisplayContent) return '新对话';
    const line = firstUserDisplayContent.replace(/\s+/g, ' ').trim();
    if (!line) return '新对话';
    return line.length > 16 ? `${line.slice(0, 16)}…` : line;
  }, [activeConversationTitle, firstUserDisplayContent]);
  const filteredConversations = useMemo(() => {
    if (!historyOpen) return [];
    const toMs = (t: number | string) =>
      typeof t === 'number' ? t : Date.parse(String(t)) || 0;
    const list =
      historyFilter === 'current_doc'
        ? activeFilePath
          ? conversations.filter((c) =>
              c.associatedDocs.some((doc) =>
                doc.startsWith('/')
                  ? matchesFilePath(doc, '', activeFilePath, vaultPath)
                  : matchesFilePath('', doc, activeFilePath, vaultPath)
              )
            )
          : []
        : conversations;
    return [...list].sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt));
  }, [historyOpen, conversations, historyFilter, activeFilePath, vaultPath]);

  const panelStreaming = isStreaming && assistantOpen;

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      className={`beread-assistant-panel${assistantOpen ? ' is-open' : ''}${isDocked ? ' is-docked' : ''}`}
      aria-label="AI 助手面板"
      aria-hidden={!assistantOpen}
    >
      <header
        className="beread-assistant-header"
        data-tauri-drag-region={isDocked ? '' : undefined}
      >
        <div className="beread-assistant-title-wrap">
          <button
            ref={historyTriggerRef}
            type="button"
            className={`beread-history-trigger${historyOpen ? ' is-open' : ''}`}
            title={sessionTitle}
            aria-haspopup="dialog"
            aria-expanded={historyOpen}
            onClick={() => {
              const willOpen = !historyOpen;
              if (willOpen) {
                composerRef.current?.dismissOverlays();
              }
              setHistoryOpen(willOpen);
            }}
          >
            <SparklesAiIcon size={16} className="beread-history-trigger-icon" />
            {panelStreaming && (
              <span className="beread-header-stream-dot" aria-hidden="true" />
            )}
            <span className="beread-history-trigger-title">{sessionTitle}</span>
            {conversations.length > 1 && (
              <span className="beread-history-count">{conversations.length}</span>
            )}
            <ChevronDownIcon size={11} className="beread-history-chevron" />
          </button>
        </div>

        <div className="beread-assistant-header-actions">
          <button
            type="button"
            className="beread-assistant-icon-btn"
            disabled={isStreaming}
            onClick={() => {
              if (isStreaming) return;
              setHistoryOpen(false);
              void startNewConversation();
            }}
            title={isStreaming ? '等待当前回复完成后切换' : '新对话'}
            aria-label="新对话"
          >
            <PlusSmallIcon size={14} />
          </button>
          <button
            type="button"
            className="beread-assistant-icon-btn beread-assistant-layout-btn"
            onClick={() => {
              setHistoryOpen(false);
              toggleAssistantLayout();
            }}
            title={isDocked ? '切换为悬浮窗' : '固定到右侧边栏'}
            aria-label={isDocked ? '切换为悬浮窗' : '固定到右侧边栏'}
          >
            {isDocked ? (
              <ShrinkToFloatingIcon size={15} />
            ) : (
              <ExpandToSidebarIcon size={15} />
            )}
          </button>
        </div>

        {historyOpen && (
          <div
            ref={historyPopoverRef}
            className="beread-history-popover"
            role="dialog"
            aria-label="历史对话"
          >
            <div className="beread-history-popover-head">
              <div className="beread-history-tabs" role="tablist" aria-label="筛选对话">
                <button
                  type="button"
                  role="tab"
                  aria-selected={historyFilter === 'all'}
                  className={`beread-history-tab${historyFilter === 'all' ? ' is-active' : ''}`}
                  onClick={() => setHistoryFilter('all')}
                >
                  全部
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={historyFilter === 'current_doc'}
                  className={`beread-history-tab${historyFilter === 'current_doc' ? ' is-active' : ''}`}
                  onClick={() => setHistoryFilter('current_doc')}
                >
                  当前文档
                </button>
              </div>
            </div>

            <div className="beread-history-list">
              {filteredConversations.length === 0 ? (
                <div className="beread-history-empty">
                  {historyFilter === 'current_doc'
                    ? '当前文档暂无关联对话'
                    : '暂无历史对话'}
                </div>
              ) : (
                filteredConversations.map((conv) => {
                  const isActive = conv.id === activeConversationId;
                  const convTitle =
                    conv.title?.trim() || deriveSessionTitle(conv.messages);
                  const convProviderLabel =
                    providerList.find((p) => p.id === conv.providerId)?.label ??
                    conv.providerId;
                  const providerModelTag = conv.model
                    ? `${convProviderLabel} · ${conv.model}`
                    : convProviderLabel;
                  const docBasenames = (conv.associatedDocs ?? [])
                    .map((p) => p.split('/').pop() ?? p)
                    .filter(Boolean)
                    .slice(0, 2);

                  return (
                    <div
                      key={conv.id}
                      className={`beread-history-item${isActive ? ' is-active' : ''}`}
                    >
                      <button
                        type="button"
                        className="beread-history-item-btn"
                        disabled={isStreaming}
                        title={
                          isStreaming ? '等待当前回复完成后切换' : convTitle
                        }
                        onClick={() => {
                          if (isStreaming) return;
                          void switchConversation(conv.id);
                          setHistoryOpen(false);
                        }}
                      >
                        <div className="beread-history-item-top">
                          <span className="beread-history-item-title-row">
                            {isActive && (
                              <CheckmarkIcon
                                size={11}
                                className="beread-history-active-check"
                              />
                            )}
                            <span className="beread-history-item-title">
                              {convTitle}
                            </span>
                          </span>
                          <span className="beread-history-item-time">
                            {formatCompactRelativeTime(conv.updatedAt)}
                          </span>
                        </div>
                        <div className="beread-history-item-meta">
                          <span className="beread-history-meta-tag">
                            {providerModelTag}
                          </span>
                          {docBasenames.map((docName, idx) => (
                            <span
                              key={`${conv.id}-doc-${idx}`}
                              className="beread-history-meta-tag is-doc"
                            >
                              {docName}
                            </span>
                          ))}
                        </div>
                      </button>
                      <button
                        type="button"
                        className="beread-history-item-del"
                        disabled={isStreaming}
                        title={
                          isStreaming ? '等待当前回复完成后切换' : '删除对话'
                        }
                        aria-label={`删除对话 ${convTitle}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isStreaming) return;
                          void deleteConversation(conv.id);
                        }}
                      >
                        <TrashIcon size={12} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </header>

      <AssistantMessageList
        ref={messageListRef}
        assistantOpen={assistantOpen}
        showMessageList={showMessageList}
        hasErrorBanner={Boolean(lastError)}
      />

      {(lastError || pendingPermissionCards.length > 0 || showSetupHint) && (
        <div className="beread-assistant-above-composer">
          {lastError && (
            <div className="beread-ai-error-banner" role="alert">
              <div className="beread-ai-error-body">
                <span className="beread-ai-error-label">出错</span>
                <span className="beread-ai-error-msg">{lastError.message}</span>
              </div>
              <div className="beread-ai-error-actions">
                {Boolean(lastError.retryPrompt) && (
                  <button
                    type="button"
                    className="beread-ai-error-btn is-retry"
                    disabled={isStreaming}
                    onClick={() => {
                      handleUserSend();
                      void retryLastTurn();
                    }}
                  >
                    重试
                  </button>
                )}
                <button
                  type="button"
                  className="beread-ai-error-btn"
                  onClick={clearError}
                >
                  关闭
                </button>
              </div>
            </div>
          )}

          {pendingPermissionCards.map((req) => (
            <div
              key={req.requestId}
              className="beread-permission-card"
              role="dialog"
              aria-label={`权限请求: ${req.action}`}
            >
              <div className="beread-permission-header">
                <span className="beread-permission-title">需要确认权限</span>
                <span className="beread-permission-action">{req.action}</span>
              </div>
              {req.target && (
                <div className="beread-permission-target" title={req.target}>
                  {req.target}
                </div>
              )}
              {req.detail && (
                <div className="beread-permission-detail">{req.detail}</div>
              )}
              <div className="beread-permission-actions">
                <button
                  type="button"
                  className="beread-permission-btn is-deny"
                  onClick={() => {
                    void respondPermission(req.requestId, false);
                  }}
                >
                  拒绝
                </button>
                <button
                  type="button"
                  className="beread-permission-btn is-allow"
                  onClick={() => {
                    void respondPermission(req.requestId, true);
                  }}
                >
                  允许
                </button>
              </div>
            </div>
          ))}

          {showSetupHint && selectedProvider && (
            <div className="beread-ai-setup-hint" role="note">
              {selectedProvider.id === 'tivano' ? (
                <span>
                  未检测到可用的 <strong>{selectedProvider.label}</strong>
                  （需要安装并更新 Tivano）以发起实时对话。
                </span>
              ) : (
                <span>
                  未在 PATH 中找到{' '}
                  <code>{PROVIDER_CLI_BINARIES[selectedProvider.id]}</code> CLI。请先安装{' '}
                  <strong>{selectedProvider.label}</strong>（
                  <code>{PROVIDER_CLI_BINARIES[selectedProvider.id]}</code>
                  ）以发起实时对话。
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <Composer
        ref={composerRef}
        assistantOpen={assistantOpen}
        onUserSend={handleUserSend}
        onCloseHistory={handleCloseHistory}
        initialDraft={initialDraft}
        onDraftChange={onDraftChange}
      />
    </section>
  );
});
AiAssistantPanel.displayName = 'AiAssistantPanel';

export default AiAssistantPanel;
