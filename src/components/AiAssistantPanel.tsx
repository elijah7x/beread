import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import '../styles/assistantPanel.css';
import { t as translate, useI18n } from '../i18n';
import { preloadHighlightLanguages } from '../editor/hljs';
import { renderMarkdownProse } from '../editor/markdownRenderer';
import {
  FALLBACK_PROVIDERS,
  formatAgentModelPillLabel,
  formatProviderDisplayLabel,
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
import { isComposingKeyboardEvent } from '../utils/overlayUtils';
import { isPathWithinVault, normalizePosixPath, toVaultRelativePath } from '../utils/vaultPath';
import { clearAiTypingActivity, notifyAiTypingActivity } from '../utils/aiTypingActivity';
import { attachSmartTableFrame } from '../utils/smartTableLayout';
import {
  ArrowUpSendIcon,
  CheckmarkIcon,
  ChevronDownIcon,
  ChevronRightSmallIcon,
  CloseIcon,
  PlusSmallIcon,
  StopSquareIcon,
  TrashIcon,
} from './ChromeIcons';
import { OverlayScrollbar } from './OverlayScrollbar';
import type {
  AgentPermissionMode,
  AgentProviderId,
  AgentProviderInfo,
  BlockDiffItem,
  ContextChip,
  TreeNode,
} from '../types';

const NEAR_BOTTOM_THRESHOLD_PX = 80;
const EMPTY_TREE: TreeNode[] = [];
const MARKDOWN_NOTE_EXT_RE = /\.(?:md|markdown|mdx)$/i;

function getDiffKindLabel(kind: BlockDiffItem['kind']): string {
  switch (kind) {
    case 'added':
      return translate('新增', 'Added');
    case 'modified':
      return translate('修改', 'Modified');
    case 'removed':
      return translate('删除', 'Removed');
    default:
      return kind;
  }
}

const PROVIDER_CLI_COMMANDS: Partial<Record<AgentProviderId, string>> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'agy',
  pi: 'pi',
  dsh: 'dsh',
};

function getPermissionModeOptions(): ReadonlyArray<{
  id: AgentPermissionMode;
  label: string;
  subtitle: string;
}> {
  return [
    {
      id: 'full_access',
      label: translate('完全访问', 'Full Access'),
      subtitle: translate('允许外部目录与终端命令', 'Allow external directories and terminal commands'),
    },
    {
      id: 'vault_only',
      label: translate('仅当前库', 'Vault Only'),
      subtitle: translate('仅读写当前库，禁用终端', 'Read/write current vault only, terminal disabled'),
    },
  ];
}

const CHIP_KIND_CLASS: Partial<Record<ContextChip['kind'], string>> = {
  active_doc: ' is-active-doc',
  html_block: ' is-html',
  selection: ' is-selection',
  file: ' is-file',
};

function buildProviderList(
  providers: AgentProviderInfo[]
): ReadonlyArray<{ id: AgentProviderId; label: string; available: boolean }> {
  const source = providers.length === 0 ? FALLBACK_PROVIDERS : providers;
  return source.map((p) => ({
    id: p.id,
    label: formatProviderDisplayLabel(p.id, p.label),
    available: p.available,
  }));
}

function truncatePreview(text: string, maxLen = 140): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length <= maxLen ? normalized : `${normalized.slice(0, maxLen - 1)}…`;
}

export function formatPermissionActionLabel(rawAction: string): string {
  const trimmed = rawAction.trim();
  const stripped = trimmed.replace(/^mcp__[^_]+__/i, '').replace(/^default_api:/i, '');
  const normalized = stripped.toLowerCase().replace(/^fs\//, '');
  if (/^(?:delete|delete_file|remove|remove_file|unlink|rm)(?:$|[_/\s-])/.test(normalized)) {
    return translate('允许删除文件', 'Allow deleting file');
  }
  if (
    /^(?:edit|edit_file|write|write_file|write_text_file|create|create_file|patch|apply_patch|replace|replace_file|multi_replace|str_replace|surgical_edit|surgical_patch|upsert_html_block|update_file)(?:$|[_/\s-])/.test(
      normalized
    )
  ) {
    return translate('允许修改文档', 'Allow modifying document');
  }
  if (
    /^(?:read|read_doc|read_file|readfile|read_text_file|read_document|view|view_file|cat|get_file|open_file|inspect|list|list_dir|ls|search|search_vault|grep|grep_search|rg|ripgrep|find|find_by_name|glob)(?:$|[_/\s-])/.test(
      normalized
    )
  ) {
    return translate('允许读取文件', 'Allow reading file');
  }
  if (/^(?:bash|shell|sh|zsh|exec|execute|command|cmd|run_command|terminal)(?:$|[_/\s-])/.test(normalized)) {
    return translate('允许执行命令', 'Allow running command');
  }
  return trimmed || translate('需要确认权限', 'Permission required');
}

function formatDiffFileShortName(fd: { path: string; relPath: string }): string {
  const raw = (fd.relPath || fd.path).trim().replace(/\/+$/, '');
  const base = raw.split('/').pop() || raw;
  return base.replace(MARKDOWN_NOTE_EXT_RE, '') || base;
}

function formatTurnDiffSummary(
  fileDiffs: ReadonlyArray<{ path: string; relPath: string; diffs: ReadonlyArray<unknown> }>
): string {
  const totalChanges = fileDiffs.reduce((sum, fd) => sum + fd.diffs.length, 0);
  if (fileDiffs.length === 1) {
    const shortName = formatDiffFileShortName(fileDiffs[0]);
    return shortName
      ? translate('已修改 {count} 处 · {name}', 'Edited {count} place(s) · {name}', {
          count: totalChanges,
          name: shortName,
        })
      : translate('已修改 {count} 处', 'Edited {count} place(s)', { count: totalChanges });
  }
  return translate(
    '已修改 {files} 个文件 · {changes} 处改动',
    'Edited {files} files · {changes} changes',
    { files: fileDiffs.length, changes: totalChanges }
  );
}

function formatSessionTitle(rawText: string | undefined): string {
  const line = (rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!line) return translate('新对话', 'New Chat');
  return line.length > 16 ? `${line.slice(0, 16)}…` : line;
}

function formatContextChipLabel(chip: ContextChip, variant: 'composer' | 'message'): string {
  const fileName = chip.path.split('/').pop() ?? chip.path;
  const isComposer = variant === 'composer';
  const range = chip.startLine && chip.endLine ? `L${chip.startLine}${isComposer ? '–' : '-'}${chip.endLine}` : '';
  if (chip.kind === 'active_doc') {
    return isComposer
      ? translate('当前文档 · {fileName}', 'Active doc · {fileName}', { fileName })
      : translate('当前: {fileName}', 'Active: {fileName}', { fileName });
  }
  if (chip.kind === 'html_block') {
    const tag = isComposer
      ? translate('{fileName} · HTML 块', '{fileName} · HTML block', { fileName })
      : `${fileName} HTML`;
    return range ? `${tag} ${range}` : tag;
  }
  if (chip.kind === 'selection') {
    return `${fileName}${isComposer ? ' · ' : ' '}${range || translate('选区', 'Selection')}`;
  }
  return `@ ${fileName}`;
}

function usePopoverDismiss(
  open: boolean,
  onDismiss: () => void,
  ...insideRefs: Array<{ readonly current: HTMLElement | null }>
): void {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const refsRef = useRef(insideRefs);
  refsRef.current = insideRefs;

  useEffect(() => {
    if (!open) return;
    const handleOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && !refsRef.current.some((ref) => Boolean(ref.current?.contains(target)))) {
        onDismissRef.current();
      }
    };
    const handleWindowBlur = () => onDismissRef.current();
    document.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [open]);
}

function formatCompactRelativeTime(timestamp: number | string): string {
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp));
  if (!Number.isFinite(ms)) return '';
  const diffMin = Math.floor(Math.max(0, Date.now() - ms) / 60_000);
  if (diffMin < 1) return translate('刚刚', 'Just now');
  if (diffMin < 60) return translate('{n} 分钟前', '{n}m ago', { n: diffMin });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return translate('{n} 小时前', '{n}h ago', { n: diffHours });
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return translate('{n} 天前', '{n}d ago', { n: diffDays });
  const date = new Date(ms);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function flattenMarkdownFiles(nodes: TreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      if (node.isDir && node.children) walk(node.children);
      else if (!node.isDir && (node.isMarkdown || MARKDOWN_NOTE_EXT_RE.test(node.name))) paths.push(node.path);
    }
  };
  walk(nodes);
  return paths;
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseLinkHashTarget(rawHash: string, alreadyDecoded = false): { line?: number; headingSlug?: string } {
  const stripped = rawHash.replace(/^#/, '');
  const cleaned = (alreadyDecoded ? stripped : safeDecodeUri(stripped)).trim();
  if (!cleaned) return {};
  const lineMatch = cleaned.match(/^L(\d+)(?:-L?(\d+))?$/i);
  if (lineMatch) {
    const lineNum = Number(lineMatch[1]);
    if (Number.isFinite(lineNum) && lineNum >= 1) return { line: lineNum };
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
  const isExplicitRelativeOrRoot = cleaned.startsWith('./') || cleaned.startsWith('../') || cleaned.startsWith('/');
  if (!isExplicitRelativeOrRoot && normVault) {
    const wikiResolved = resolveWikilinkTarget(cleaned, '', tree, activePath ?? '', vaultPath);
    if (wikiResolved.exists && wikiResolved.path) return wikiResolved.path;
  }
  const fromActive = resolveDecodedMarkdownPath(cleaned, activePath ?? (normVault ? `${normVault}/index.md` : ''), vaultPath);
  if (fromActive) return fromActive;
  if (normVault) {
    const relTrimmed = cleaned.replace(/^\.\//, '').replace(/^\/+/, '');
    if (relTrimmed) return normalizePosixPath(`${normVault.startsWith('/') ? '' : '/'}${normVault}/${relTrimmed}`);
  }
  return null;
}

type ToolCategory = 'read' | 'edit' | 'write' | 'delete' | 'command' | 'search' | 'fetch' | 'mcp' | 'other';

interface ToolDisplayMeta {
  verb: string;
  activeVerb: string;
  category: ToolCategory;
}

const TOOL_CLASSIFIERS: ReadonlyArray<{ re: RegExp; category: Exclude<ToolCategory, 'mcp' | 'other'> }> = [
  { re: /^(read|read_file|readfile|view|view_file|cat|get_file|open_file|read_document|inspect)/, category: 'read' },
  { re: /^(edit|edit_file|patch|apply_patch|replace|replace_file|multi_replace|str_replace|surgical_patch|update_file)/, category: 'edit' },
  { re: /^(write|write_file|writefile|create_file|create|save_file|write_to_file)/, category: 'write' },
  { re: /^(delete|delete_file|remove_file|rm|unlink)/, category: 'delete' },
  { re: /^(command|bash|shell|sh|zsh|run_command|exec|execute|terminal|cmd)/, category: 'command' },
  { re: /^(grep|search|ripgrep|rg|find|glob|list|ls|list_dir|find_by_name|grep_search|search_vault|web_search|search_web)/, category: 'search' },
  { re: /^(fetch|web_fetch|read_url|http)/, category: 'fetch' },
];

function getToolDisplayMetaForCategory(
  category: Exclude<ToolCategory, 'other'>,
): ToolDisplayMeta {
  switch (category) {
    case 'read':
      return { verb: translate('读取', 'Read'), activeVerb: translate('正在读取', 'Reading'), category };
    case 'edit':
      return { verb: translate('修改', 'Edit'), activeVerb: translate('正在修改', 'Editing'), category };
    case 'write':
      return { verb: translate('写入', 'Write'), activeVerb: translate('正在写入', 'Writing'), category };
    case 'delete':
      return { verb: translate('删除', 'Delete'), activeVerb: translate('正在删除', 'Deleting'), category };
    case 'command':
      return { verb: translate('命令', 'Command'), activeVerb: translate('正在执行', 'Running'), category };
    case 'search':
      return { verb: translate('搜索', 'Search'), activeVerb: translate('正在搜索', 'Searching'), category };
    case 'fetch':
      return { verb: translate('获取', 'Fetch'), activeVerb: translate('正在获取', 'Fetching'), category };
    case 'mcp':
      return { verb: 'MCP', activeVerb: translate('正在调用 MCP', 'Calling MCP'), category };
  }
}

const TOOL_SUMMARY_LABELS: ReadonlyArray<[Exclude<ToolCategory, 'other'>, (n: number) => string]> = [
  ['read', (n) => translate('读取 {n} 个文件', 'Read {n} file(s)', { n })],
  ['edit', (n) => translate('修改 {n} 个文件', 'Edited {n} file(s)', { n })],
  ['write', (n) => translate('写入 {n} 个文件', 'Wrote {n} file(s)', { n })],
  ['delete', (n) => translate('删除 {n} 个文件', 'Deleted {n} file(s)', { n })],
  ['command', (n) => translate('执行 {n} 条命令', 'Ran {n} command(s)', { n })],
  ['search', (n) => translate('搜索 {n} 次', 'Searched {n} time(s)', { n })],
  ['fetch', (n) => translate('获取 {n} 项内容', 'Fetched {n} item(s)', { n })],
  ['mcp', (n) => translate('调用 {n} 次 MCP', 'Called MCP {n} time(s)', { n })],
];

const TOOL_PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'TargetFile', 'AbsolutePath', 'Path', 'filename', 'file', 'dir', 'directory', 'SearchPath'];
const TOOL_COMMAND_KEYS = ['command', 'cmd', 'CommandLine', 'script'];
const TOOL_QUERY_KEYS = ['query', 'pattern', 'Query', 'Pattern', 'regex', 'url', 'Url'];

function classifyToolName(rawToolName: string): ToolDisplayMeta {
  const trimmed = rawToolName.trim();
  if (/^mcp__/i.test(trimmed)) {
    return getToolDisplayMetaForCategory('mcp');
  }
  const stripped = trimmed.replace(/^default_api:/i, '');
  const lower = stripped.toLowerCase();
  for (const entry of TOOL_CLASSIFIERS) {
    if (entry.re.test(lower)) return getToolDisplayMetaForCategory(entry.category);
  }
  return {
    verb: stripped || translate('工具', 'Tool'),
    activeVerb: stripped
      ? translate('正在调用 {tool}', 'Calling {tool}', { tool: stripped })
      : translate('正在调用工具', 'Calling tool'),
    category: 'other',
  };
}

function collapseDisplayPath(rawPath: string, vaultPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (vaultPath && isPathWithinVault(trimmed, vaultPath)) {
    const rel = toVaultRelativePath(trimmed, vaultPath);
    if (rel) return rel;
  }
  return trimmed.replace(/^\/(?:Users|home)\/[^/]+\//, '~/');
}

function unescapeJsonFragment(raw: string): string {
  return raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, ' ').replace(/\\t/g, ' ');
}

function extractRawInputField(inputPreview: string, category: ToolCategory): { value: string; isPath: boolean } {
  const trimmed = inputPreview.trim();
  if (!trimmed) return { value: '', isPath: false };
  const prioritizedKeys =
    category === 'command'
      ? [...TOOL_COMMAND_KEYS, ...TOOL_PATH_KEYS, ...TOOL_QUERY_KEYS]
      : category === 'search' || category === 'fetch' || category === 'mcp'
        ? [...TOOL_QUERY_KEYS, ...TOOL_PATH_KEYS, ...TOOL_COMMAND_KEYS]
        : [...TOOL_PATH_KEYS, ...TOOL_COMMAND_KEYS, ...TOOL_QUERY_KEYS];

  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        for (const key of prioritizedKeys) {
          const val = rec[key];
          if (typeof val === 'string' && val.trim().length > 0) {
            return { value: val.trim(), isPath: TOOL_PATH_KEYS.includes(key) };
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
        const match = trimmed.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(?:"|$)`));
        if (match && match[1].trim().length > 0) {
          return { value: unescapeJsonFragment(match[1]).trim(), isPath: TOOL_PATH_KEYS.includes(key) };
        }
      }
    }
  }

  return {
    value: trimmed,
    isPath: category === 'read' || category === 'edit' || category === 'write' || category === 'delete' || trimmed.startsWith('/'),
  };
}

function formatToolStepDisplay(tc: AgentToolCall, vaultPath: string) {
  let meta = classifyToolName(tc.toolName);
  const { value: rawValue, isPath } = extractRawInputField(tc.inputPreview, meta.category);
  const mcpTitleMatch = rawValue ? rawValue.match(/^MCP\s+Tool\s+(.+)$/i) : null;
  let detail = rawValue;
  let treatAsPath = isPath;
  if (mcpTitleMatch) {
    meta = getToolDisplayMetaForCategory('mcp');
    detail = mcpTitleMatch[1].replace(/\s+/g, ' ').trim();
    treatAsPath = false;
  } else if (rawValue) {
    if (treatAsPath) {
      const sepIdx = rawValue.indexOf(' — ');
      detail =
        sepIdx > 0
          ? `${collapseDisplayPath(rawValue.slice(0, sepIdx), vaultPath)}${rawValue.slice(sepIdx)}`
          : collapseDisplayPath(rawValue, vaultPath);
    } else {
      detail = rawValue.replace(/\s+/g, ' ').trim();
      const normVault = vaultPath ? normalizePosixPath(vaultPath) : '';
      if (normVault && detail.includes(`${normVault}/`)) detail = detail.split(`${normVault}/`).join('');
      detail = detail.replace(/\/(?:Users|home)\/[^/\s"']+\//g, '~/');
    }
  } else if (meta.category === 'mcp') {
    const strippedMcpName = tc.toolName.trim().replace(/^mcp__(?:.+?__)?/i, '');
    if (strippedMcpName) detail = strippedMcpName;
  }

  let shortTarget = '';
  if (detail) {
    if (treatAsPath) {
      const base = detail.split(' — ')[0].trim().replace(/\/+$/, '').split('/').pop() ?? detail;
      shortTarget = base.length > 32 ? `${base.slice(0, 31)}…` : base;
    } else {
      shortTarget = detail.length > 28 ? `${detail.slice(0, 27)}…` : detail;
    }
  }
  return { ...meta, detail, shortTarget };
}

function summarizeToolCalls(
  toolCalls: AgentToolCall[],
  vaultPath: string
): { state: 'running' | 'error' | 'done'; label: string; countBadge: string | null } {
  const total = toolCalls.length;
  const running = toolCalls.filter((tc) => !tc.done);
  if (running.length > 0) {
    const formatted = formatToolStepDisplay(running[running.length - 1], vaultPath);
    return {
      state: 'running',
      label: formatted.shortTarget ? `${formatted.activeVerb} ${formatted.shortTarget}…` : `${formatted.activeVerb}…`,
      countBadge: translate('{total} 步', '{total} steps', { total }),
    };
  }

  const failedCount = toolCalls.filter((tc) => tc.done && !tc.ok).length;
  if (failedCount > 0) {
    return {
      state: 'error',
      label: translate(
        '已执行 {total} 步工具（{failed} 项失败）',
        'Ran {total} tool step(s) ({failed} failed)',
        { total, failed: failedCount }
      ),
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
    mcp: 0,
    other: 0,
  };
  for (const tc of toolCalls) counts[formatToolStepDisplay(tc, vaultPath).category] += 1;
  const parts = TOOL_SUMMARY_LABELS.filter(([cat]) => counts[cat] > 0).map(([cat, fmt]) => fmt(counts[cat]));
  const label =
    counts.other === 0 && parts.length >= 1 && parts.length <= 2
      ? parts.join(' · ')
      : translate('已调用 {total} 个工具', 'Used {total} tool(s)', { total });
  return { state: 'done', label, countBadge: null };
}

const ExpandToSidebarIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2 5.4V4.25A2.25 2.25 0 0 1 4.25 2H5.4" opacity={0.28} />
    <path d="M14 10.6V11.75A2.25 2.25 0 0 1 11.75 14H10.6" opacity={0.28} />
    <path d="M9.6 3.5H12.5V6.4" />
    <path d="M9.1 6.9L12.5 3.5" />
    <path d="M6.4 12.5H3.5V9.6" />
    <path d="M6.9 9.1L3.5 12.5" />
  </svg>
);

const ShrinkToFloatingIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5" y="5" width="6" height="6" rx="1.6" opacity={0.28} />
    <path d="M12.75 3.25L9.2 6.8" />
    <path d="M12 6.8H9.2V4" />
    <path d="M3.25 12.75L6.8 9.2" />
    <path d="M4 9.2H6.8V12" />
  </svg>
);

interface VaultNoteKeyIndex {
  keys: Set<string>;
  signature: string;
  normVaultLower: string;
}

function buildVaultNoteKeyIndex(tree: TreeNode[], vaultPath: string): VaultNoteKeyIndex {
  const keys = new Set<string>();
  const pathList: string[] = [];
  const normVaultLower = vaultPath ? normalizePosixPath(vaultPath).toLowerCase() : '';

  const walk = (nodes: TreeNode[]) => {
    for (const node of nodes) {
      if (node.isDir) {
        if (node.children?.length) walk(node.children);
        continue;
      }
      const normPath = normalizePosixPath(node.path);
      const lowerPath = normPath.toLowerCase();
      pathList.push(lowerPath);
      keys.add(`p:${lowerPath}`);
      const relPath = (vaultPath ? toVaultRelativePath(normPath, vaultPath) : normPath).replace(/^\/+/, '') || node.name;
      keys.add(`r:${relPath.toLowerCase()}`);
      keys.add(`rn:${(relPath.replace(MARKDOWN_NOTE_EXT_RE, '') || relPath).toLowerCase()}`);
      const slash = relPath.lastIndexOf('/');
      const base = slash === -1 ? relPath : relPath.slice(slash + 1);
      keys.add(`b:${base.toLowerCase()}`);
      keys.add(`bn:${(base.replace(MARKDOWN_NOTE_EXT_RE, '') || base).toLowerCase()}`);
    }
  };

  walk(tree);
  pathList.sort();
  return { keys, signature: `${normVaultLower}\u0000${pathList.join('\u0001')}`, normVaultLower };
}

function isNoteKeyResolved(rawTarget: string, keys: ReadonlySet<string>, activePath: string, vaultPath: string): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed) return true;
  if (keys.size === 0) return false;
  const targetClean = trimmed.replace(/\\/g, '/');
  const hasMdExt = MARKDOWN_NOTE_EXT_RE.test(targetClean);

  const checkRelativeAgainstActive = (): boolean => {
    const candidates = hasMdExt ? [targetClean] : [targetClean, `${targetClean}.md`, `${targetClean}.markdown`, `${targetClean}.mdx`];
    return candidates.some((candidate) => {
      const resolved = resolveDecodedMarkdownPath(candidate, activePath, vaultPath);
      return Boolean(resolved && keys.has(`p:${normalizePosixPath(resolved).toLowerCase()}`));
    });
  };

  if (targetClean.startsWith('./') || targetClean.startsWith('../')) return checkRelativeAgainstActive();
  if (targetClean.includes('/')) {
    const relQuery = targetClean.replace(/^\/+/, '').replace(/^\.\//, '');
    if (keys.has(`r:${relQuery.toLowerCase()}`)) return true;
    const relNoExt = relQuery.replace(MARKDOWN_NOTE_EXT_RE, '') || relQuery;
    return keys.has(`rn:${relNoExt.toLowerCase()}`) || checkRelativeAgainstActive();
  }
  const lowerTarget = targetClean.toLowerCase();
  if (hasMdExt) {
    const baseNoExt = targetClean.replace(MARKDOWN_NOTE_EXT_RE, '') || targetClean;
    return keys.has(`b:${lowerTarget}`) || keys.has(`bn:${baseNoExt.toLowerCase()}`);
  }
  return keys.has(`b:${lowerTarget}`) || keys.has(`bn:${lowerTarget}`);
}

const hasFencedCodeBlock = (markdown: string): boolean => markdown.includes('```') || markdown.includes('~~~');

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
  let inMathBlock = false;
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
      const closeMatch = line.match(/^(?:[ ]{0,3}>[ \t]?)*[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === openFence.char && closeMatch[1].length >= openFence.length) {
        openFence = null;
      }
      if (blockStart === -1) blockStart = pos;
      blockEnd = lineEnd;
      pos = nextPos;
      continue;
    }

    if (inMathBlock) {
      const trimmed = line.trim();
      if (trimmed === '$$' || trimmed.endsWith('$$')) inMathBlock = false;
      if (blockStart === -1) blockStart = pos;
      blockEnd = lineEnd;
      pos = nextPos;
      continue;
    }

    if (/^[ \t]*$/.test(line)) {
      if (hasNewline) {
        if (blockStart !== -1) {
          const blockText = source.slice(blockStart, blockEnd);
          if (blockText.trim().length > 0) committedBlocks.push(blockText);
          blockStart = -1;
          blockEnd = 0;
        }
        committedEndOffset = nextPos;
      }
      pos = nextPos;
      continue;
    }

    const backtickOpen =
      line.match(/^(?:[ ]{0,3}>[ \t]?)*[ ]{0,3}(`{3,})[^`]*$/) ??
      (blockStart !== -1 ? line.match(/^[ \t]+(`{3,})[^`]*$/) : null);
    if (backtickOpen) {
      openFence = { char: '`', length: backtickOpen[1].length };
    } else {
      const tildeOpen =
        line.match(/^(?:[ ]{0,3}>[ \t]?)*[ ]{0,3}(~{3,})/) ??
        (blockStart !== -1 ? line.match(/^[ \t]+(~{3,})/) : null);
      if (tildeOpen) {
        openFence = { char: '~', length: tildeOpen[1].length };
      } else {
        const mathOpen = line.match(/^[ ]{0,3}\$\$(.*)$/);
        if (mathOpen) {
          const rest = mathOpen[1].trim();
          if (rest.length === 0 || (!/^\d/.test(rest) && !rest.includes('$$'))) inMathBlock = true;
        }
      }
    }

    if (blockStart === -1) blockStart = pos;
    blockEnd = lineEnd;
    pos = nextPos;
  }

  return {
    committedBlocks,
    committedEndOffset,
    trailing: committedEndOffset < len ? source.slice(committedEndOffset) : '',
  };
}

interface StreamingCommittedBlock {
  key: string;
  blockText: string;
  html: string;
}

interface StreamingMarkdownCache {
  committedPrefix: string;
  committedBlocks: StreamingCommittedBlock[];
  blockHtmlByText: Map<string, string>;
  lastSource: string;
  lastTrailingHtml: string;
  isNoteResolved: (target: string) => boolean;
}

type RenderedAssistantBody =
  | { kind: 'empty' }
  | { kind: 'streaming'; committedBlocks: StreamingCommittedBlock[]; trailingHtml: string }
  | { kind: 'final'; html: string };

const StreamingMarkdownBlock = React.memo<{ html: string }>(({ html }) => (
  <div className="beread-assistant-stream-block" dangerouslySetInnerHTML={{ __html: html }} />
));
StreamingMarkdownBlock.displayName = 'StreamingMarkdownBlock';

interface AssistantMessageItemProps {
  msg: AgentMessage;
  isStreaming: boolean;
  assistantOpen: boolean;
  isDocked: boolean;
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
    assistantOpen,
    isDocked,
    isThinkingExpanded,
    isToolsExpanded,
    hasErrorBanner,
    vaultPath,
    isNoteResolved,
    onToggleThinking,
    onToggleTools,
  }) => {
    const { t, resolvedLocale } = useI18n();
    const turnId = msg.role === 'assistant' ? msg.turnId : undefined;
    const rawTurnDiffs = useAgentStore((s) => (turnId ? s.turnDiffsByTurnId[turnId] : undefined));
    const streamingCacheRef = useRef<StreamingMarkdownCache | null>(null);
    const bodyRef = useRef<HTMLDivElement>(null);
    const [preloadedText, setPreloadedText] = useState<string | null>(null);
    const [isDiffExpanded, setIsDiffExpanded] = useState(false);
    const source = msg.role === 'assistant' ? msg.displayContent : '';
    const needsHighlightPreload = !isStreaming && source.length > 0 && hasFencedCodeBlock(source);
    const isHighlightReady = !needsHighlightPreload || preloadedText === source;

    useEffect(() => {
      if (!needsHighlightPreload || preloadedText === source) return;
      let cancelled = false;
      void preloadHighlightLanguages(source)
        .catch(() => undefined)
        .then(() => {
          if (!cancelled) setPreloadedText(source);
        });
      return () => {
        cancelled = true;
      };
    }, [needsHighlightPreload, preloadedText, source, vaultPath]);

    const renderedBody = useMemo<RenderedAssistantBody>(() => {
      if (msg.role !== 'assistant' || !source) {
        streamingCacheRef.current = null;
        return { kind: 'empty' };
      }

      if (!isStreaming) {
        if (!isHighlightReady) {
          const cached = streamingCacheRef.current;
          if (cached && (cached.committedBlocks.length > 0 || cached.lastTrailingHtml.length > 0)) {
            return { kind: 'streaming', committedBlocks: cached.committedBlocks, trailingHtml: cached.lastTrailingHtml };
          }
          return { kind: 'empty' };
        }
        streamingCacheRef.current = null;
        return { kind: 'final', html: renderMarkdownProse(source, { enableAiFileLinks: true, isNoteResolved }) };
      }

      const prev = streamingCacheRef.current;
      if (prev && prev.lastSource === source && prev.isNoteResolved === isNoteResolved) {
        return { kind: 'streaming', committedBlocks: prev.committedBlocks, trailingHtml: prev.lastTrailingHtml };
      }

      const canReusePrefix =
        prev !== null &&
        prev.isNoteResolved === isNoteResolved &&
        prev.committedPrefix.length > 0 &&
        source.startsWith(prev.committedPrefix);

      const basePrefixLen = canReusePrefix ? prev.committedPrefix.length : 0;
      const baseBlocks = canReusePrefix ? prev.committedBlocks : [];
      const blockHtmlByText =
        prev && prev.isNoteResolved === isNoteResolved ? prev.blockHtmlByText : new Map<string, string>();
      const { committedBlocks: newBlockTexts, committedEndOffset, trailing } = splitStreamingMarkdownBlocks(
        basePrefixLen > 0 ? source.slice(basePrefixLen) : source
      );

      let committedBlocks = baseBlocks;
      if (newBlockTexts.length > 0) {
        const keyCounts = new Map<string, number>();
        for (const existing of baseBlocks) keyCounts.set(existing.blockText, (keyCounts.get(existing.blockText) ?? 0) + 1);
        const appended: StreamingCommittedBlock[] = [];
        for (const blockText of newBlockTexts) {
          let html = blockHtmlByText.get(blockText);
          if (html === undefined) {
            html = renderMarkdownProse(blockText, { deferCodeHighlight: true, enableAiFileLinks: true, isNoteResolved });
            blockHtmlByText.set(blockText, html);
          }
          const occurrence = keyCounts.get(blockText) ?? 0;
          keyCounts.set(blockText, occurrence + 1);
          appended.push({ key: occurrence === 0 ? blockText : `${blockText}\u0000${occurrence}`, blockText, html });
        }
        committedBlocks = [...baseBlocks, ...appended];
      }

      const nextCommittedLen = basePrefixLen + committedEndOffset;
      const trailingHtml =
        trailing.trim().length > 0
          ? renderMarkdownProse(trailing, { deferCodeHighlight: true, enableAiFileLinks: true, isNoteResolved })
          : '';

      streamingCacheRef.current = {
        committedPrefix: nextCommittedLen > 0 ? source.slice(0, nextCommittedLen) : '',
        committedBlocks,
        blockHtmlByText,
        lastSource: source,
        lastTrailingHtml: trailingHtml,
        isNoteResolved,
      };
      return { kind: 'streaming', committedBlocks, trailingHtml };
    }, [msg.role, source, isStreaming, isHighlightReady, isNoteResolved]);

    const toolSummary = useMemo(
      () => (msg.toolCalls?.length ? summarizeToolCalls(msg.toolCalls, vaultPath) : null),
      [msg.toolCalls, vaultPath, resolvedLocale]
    );
    const fileDiffs = useMemo(
      () => (rawTurnDiffs?.length ? rawTurnDiffs.filter((fd) => fd.diffs.length > 0) : []),
      [rawTurnDiffs]
    );
    const hasDiffs = Boolean(turnId) && fileDiffs.length > 0;
    const diffSummaryLabel = useMemo(
      () => (hasDiffs ? formatTurnDiffSummary(fileDiffs) : ''),
      [hasDiffs, fileDiffs, resolvedLocale]
    );

    useEffect(() => {
      if (!hasDiffs) setIsDiffExpanded(false);
    }, [hasDiffs]);

    useEffect(() => {
      const bodyEl = bodyRef.current;
      if (!bodyEl || renderedBody.kind === 'empty') return;
      const frames = bodyEl.querySelectorAll<HTMLElement>('.beread-table-frame');
      if (frames.length === 0) return;
      const disposers = Array.from(frames, (frame) =>
        attachSmartTableFrame(frame, { compact: true })
      );
      return () => {
        for (const dispose of disposers) dispose();
      };
    }, [renderedBody, assistantOpen, isDocked]);

    if (msg.role === 'system') {
      return (
        <div className="beread-assistant-msg beread-assistant-msg-notice" data-notice-kind={msg.noticeKind} role="status">
          <span className="beread-assistant-msg-notice-pill">{msg.displayContent}</span>
        </div>
      );
    }

    if (msg.role === 'user') {
      return (
        <div className="beread-assistant-msg beread-assistant-msg-user-wrap">
          {msg.contextChips && msg.contextChips.length > 0 && (
            <div className="beread-msg-ctx-row">
              {msg.contextChips.map((chip) => (
                <span key={chip.id} className={`beread-msg-ctx-tag${chip.kind === 'active_doc' ? ' is-active-doc' : ''}`} title={chip.path}>
                  {formatContextChipLabel(chip, 'message')}
                </span>
              ))}
            </div>
          )}
          <div className="beread-assistant-msg-user">{msg.displayContent}</div>
        </div>
      );
    }

    const showFooter = Boolean(turnId) && !isStreaming && (Boolean(msg.canRevert) || hasDiffs || Boolean(msg.reverted));

    return (
      <div className={`beread-assistant-msg beread-assistant-msg-ai${isStreaming ? ' is-streaming' : ''}`}>
        {msg.thinking && (
          <div className="beread-activity-group">
            <button
              type="button"
              className={`beread-assistant-thinking-toggle${isThinkingExpanded ? ' is-expanded' : ''}`}
              aria-expanded={isThinkingExpanded}
              onClick={() => onToggleThinking(msg.id)}
            >
              <ChevronRightSmallIcon size={12} className="beread-thinking-chevron" />
              <span>{t('思考过程', 'Thinking')}</span>
            </button>
            {isThinkingExpanded && <div className="beread-assistant-thinking-body">{msg.thinking}</div>}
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
              <ChevronRightSmallIcon size={12} className="beread-tool-group-chevron" />
              {toolSummary.state === 'running' ? (
                <span className="beread-step-spinner" aria-hidden="true" />
              ) : toolSummary.state === 'error' ? (
                <span className="beread-tool-group-err-mark" aria-hidden="true">
                  <CloseIcon size={10} />
                </span>
              ) : null}
              <span className="beread-tool-group-label">{toolSummary.label}</span>
              {toolSummary.countBadge && <span className="beread-tool-group-count">{toolSummary.countBadge}</span>}
            </button>

            {isToolsExpanded && (
              <div className="beread-tool-steps">
                {msg.toolCalls.map((tc) => {
                  const errSummary = tc.done && !tc.ok ? tc.summary?.trim() : '';
                  const formatted = formatToolStepDisplay(tc, vaultPath);
                  return (
                    <div
                      key={tc.callId}
                      className={`beread-tool-step${!tc.done ? ' is-running' : tc.ok ? '' : ' is-err'}`}
                      title={errSummary ? `${formatted.detail ? `${formatted.detail}\n` : ''}${errSummary}` : formatted.detail || tc.inputPreview}
                    >
                      <div className="beread-tool-step-main">
                        <span
                          className="beread-tool-step-mark"
                          aria-label={
                            !tc.done
                              ? t('进行中', 'In progress')
                              : tc.ok
                                ? t('已完成', 'Completed')
                                : t('失败', 'Failed')
                          }
                        >
                          {!tc.done ? <span className="beread-step-spinner" aria-hidden="true" /> : tc.ok ? <CheckmarkIcon size={11} /> : <CloseIcon size={10} />}
                        </span>
                        <span className="beread-tool-step-name">{formatted.verb}</span>
                        {formatted.detail && <span className="beread-tool-step-preview">{formatted.detail}</span>}
                      </div>
                      {errSummary && (
                        <div className="beread-tool-step-summary" role="note" title={errSummary}>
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
          renderedBody.kind === 'streaming' ? (
            <div key="streaming" ref={bodyRef} className="beread-assistant-body">
              {renderedBody.committedBlocks.map((block) => (
                <StreamingMarkdownBlock key={block.key} html={block.html} />
              ))}
              {renderedBody.trailingHtml && (
                <div className="beread-assistant-stream-block is-trailing" dangerouslySetInnerHTML={{ __html: renderedBody.trailingHtml }} />
              )}
            </div>
          ) : (
            <div
              key="final"
              ref={bodyRef}
              className="beread-assistant-body"
              dangerouslySetInnerHTML={{ __html: renderedBody.kind === 'final' ? renderedBody.html : '' }}
            />
          )
        ) : isStreaming ? (
          <div className="beread-thinking-inline">
            <span>{t('正在思考与修订', 'Thinking and editing')}</span>
            <span className="beread-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
          </div>
        ) : msg.turnStatus === 'cancelled' ? (
          <div className="beread-assistant-status-note" role="status">{t('已停止生成', 'Generation stopped')}</div>
        ) : msg.turnStatus === 'error' && !hasErrorBanner ? (
          <div className="beread-assistant-status-note is-error" role="status">{t('本轮执行失败', 'Turn failed')}</div>
        ) : msg.turnStatus === 'empty' && !hasDiffs ? (
          <div className="beread-assistant-status-note" role="status">{t('本轮未产生回复或文档修改', 'No reply or document edits in this turn')}</div>
        ) : null}

        {showFooter && turnId && (
          <div className="beread-assistant-turn-footer">
            {msg.reverted && !msg.canRevert && !hasDiffs ? (
              <span className="beread-assistant-turn-reverted" role="status">{t('已撤销本轮修改', 'Reverted changes from this turn')}</span>
            ) : (
              <>
                <div className="beread-assistant-turn-summary-row">
                  {hasDiffs && (
                    <button
                      type="button"
                      className={`beread-assistant-diff-summary-toggle${isDiffExpanded ? ' is-expanded' : ''}`}
                      aria-expanded={isDiffExpanded}
                      onClick={() => setIsDiffExpanded((prev) => !prev)}
                    >
                      <ChevronRightSmallIcon size={12} className="beread-diff-summary-chevron" />
                      <span className="beread-assistant-diff-summary-text">{diffSummaryLabel}</span>
                    </button>
                  )}

                  {msg.canRevert && (
                    <div className="beread-assistant-turn-actions">
                      <button
                        type="button"
                        className="beread-assistant-turn-btn is-revert"
                        onClick={() => { void useAgentStore.getState().revertTurn(turnId); }}
                      >
                        {t('撤销整轮', 'Undo Turn')}
                      </button>
                    </div>
                  )}
                </div>

                {hasDiffs && isDiffExpanded && (
                  <div className="beread-assistant-diff-list" aria-label={t('块级修改审阅', 'Block diff review')}>
                    {fileDiffs.map((fd) => (
                      <div key={fd.path} className="beread-assistant-diff-file">
                        <div className="beread-assistant-diff-file-head" title={fd.path}>
                          {fd.relPath || fd.path.split('/').pop()}
                        </div>
                        {fd.diffs.map((block, idx) => {
                          const oldPreview = block.oldText ? truncatePreview(block.oldText) : '';
                          const newPreview = block.newText ? truncatePreview(block.newText) : '';
                          return (
                            <div key={block.blockId ?? `${fd.path}-${idx}`} className="beread-assistant-diff-block">
                              <div className="beread-assistant-diff-meta">
                                <div className="beread-assistant-diff-badges">
                                  <span className={`beread-assistant-diff-kind is-${block.kind}`}>{getDiffKindLabel(block.kind)}</span>
                                  {block.blockType === 'html' && (
                                    <span className="beread-assistant-diff-type">html</span>
                                  )}
                                </div>
                                <div className="beread-assistant-diff-actions">
                                  <button
                                    type="button"
                                    className="beread-assistant-diff-btn is-reject"
                                    onClick={() => { void useAgentStore.getState().rejectBlock(turnId, fd.path, idx, block.blockId); }}
                                  >
                                    {t('撤回', 'Revert')}
                                  </button>
                                </div>
                              </div>
                              {(oldPreview || newPreview) && (
                                <div className="beread-assistant-diff-preview">
                                  {block.kind !== 'added' && oldPreview && (
                                    <div className="beread-assistant-diff-line is-old" title={block.oldText}>- {oldPreview}</div>
                                  )}
                                  {block.kind !== 'removed' && newPreview && (
                                    <div className="beread-assistant-diff-line is-new" title={block.newText}>+ {newPreview}</div>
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
              </>
            )}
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
  isDocked: boolean;
  hasErrorBanner: boolean;
}

function findAssistantBodyAnchor(eventTarget: EventTarget | null): HTMLAnchorElement | null {
  const el =
    eventTarget instanceof Element
      ? eventTarget
      : eventTarget instanceof Node
        ? eventTarget.parentElement
        : null;
  if (!el || !el.closest('.beread-assistant-body')) return null;
  const link = el.closest('a');
  return link instanceof HTMLAnchorElement ? link : null;
}

function findHandledAssistantLink(eventTarget: EventTarget | null): HTMLAnchorElement | null {
  const link = findAssistantBodyAnchor(eventTarget);
  if (!link) return null;
  if (
    link.hasAttribute('data-beread-file-link') ||
    link.hasAttribute('data-beread-md-link') ||
    (link.classList.contains('beread-wikilink') && link.hasAttribute('data-wikilink-target'))
  ) {
    return link;
  }
  const rawHref = (link.getAttribute('href') ?? '').trim();
  return /^(?:https?:\/\/|mailto:)/i.test(rawHref) || isSafeLocalFileUrl(rawHref) ? link : null;
}

function buildTargetNavOpts(hash: { line?: number; headingSlug?: string }, newTab: boolean) {
  return {
    ...(hash.line !== undefined ? { line: hash.line } : {}),
    ...(hash.headingSlug ? { headingSlug: hash.headingSlug } : {}),
    newTab,
  };
}

const AssistantMessageList = React.memo(
  forwardRef<AssistantMessageListHandle, AssistantMessageListProps>(({ assistantOpen, isDocked, hasErrorBanner }, ref) => {
    const { t } = useI18n();
    const { messages, activeTurnId, isStreaming, activeConversationId } = useAgentStore(
      useShallow((s) => ({
        messages: s.messages,
        activeTurnId: s.activeTurnId,
        isStreaming: s.isStreaming,
        activeConversationId: s.activeConversationId,
      }))
    );
    const { vaultPath, vaultTree } = useVaultStore(useShallow((s) => ({ vaultPath: s.vaultPath, vaultTree: s.tree })));

    const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
    const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

    const messagesContainerRef = useRef<HTMLDivElement>(null);
    const messagesEndRef = useRef<HTMLDivElement>(null);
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
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = Math.max(0, el.scrollHeight - el.clientHeight);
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
      if (distanceToBottom <= 1) {
        isNearBottomRef.current = true;
      } else if (el.scrollTop < lastScrollTopRef.current) {
        isNearBottomRef.current = false;
        clearScrollSchedules();
      } else if (distanceToBottom < NEAR_BOTTOM_THRESHOLD_PX) {
        isNearBottomRef.current = true;
      } else if (performance.now() > smoothScrollGuardUntilRef.current) {
        isNearBottomRef.current = false;
        clearScrollSchedules();
      }
      lastScrollTopRef.current = el.scrollTop;
    }, [clearScrollSchedules]);

    const handleToggleThinking = useCallback((msgId: string) => {
      setExpandedThinking((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
    }, []);
    const handleToggleTools = useCallback((msgId: string) => {
      setExpandedTools((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
    }, []);

    const rawNoteKeyIndex = useMemo(() => buildVaultNoteKeyIndex(vaultTree, vaultPath), [vaultTree, vaultPath]);
    const stableNoteKeyIndexRef = useRef<VaultNoteKeyIndex>(rawNoteKeyIndex);
    if (stableNoteKeyIndexRef.current.signature !== rawNoteKeyIndex.signature) {
      stableNoteKeyIndexRef.current = rawNoteKeyIndex;
    }
    const stableNoteKeys = stableNoteKeyIndexRef.current.keys;

    const isNoteResolved = useCallback(
      (rawTarget: string): boolean => {
        const { activePath, vaultPath: liveVaultPath } = useVaultStore.getState();
        const liveVaultNorm = liveVaultPath ? normalizePosixPath(liveVaultPath).toLowerCase() : '';
        if (liveVaultNorm !== stableNoteKeyIndexRef.current.normVaultLower) return false;
        return isNoteKeyResolved(rawTarget, stableNoteKeys, activePath ?? '', liveVaultPath);
      },
      [stableNoteKeys]
    );

    const openAssistantLinkElement = useCallback((linkEl: HTMLAnchorElement, newTab: boolean): boolean => {
      const vaultState = useVaultStore.getState();
      const clickVaultPath = vaultState.vaultPath;
      const normVault = clickVaultPath ? normalizePosixPath(clickVaultPath) : '';

      const revealExternal = (absPath: string, withOutsideNotice: boolean) => {
        const fileName = absPath.split('/').pop() ?? absPath;
        void vaultState.revealInFinder(absPath).catch(() => {
          if (useVaultStore.getState().vaultPath === clickVaultPath) {
            useVaultStore
              .getState()
              .notifyStatus(
                translate('无法在 Finder 中定位：{fileName}', 'Cannot reveal in Finder: {fileName}', {
                  fileName,
                })
              );
          }
        });
        if (withOutsideNotice) {
          vaultState.notifyStatus(
            translate(
              '该文件位于当前库之外，已在 Finder 中定位：{fileName}',
              'File is outside the current vault; revealed in Finder: {fileName}',
              { fileName }
            )
          );
        }
      };

      const openRelative = (decodedPath: string, hash: { line?: number; headingSlug?: string }) => {
        const resolvedAbs = resolveAiRelativePath(decodedPath, vaultState.tree, vaultState.activePath, clickVaultPath);
        if (!resolvedAbs) return false;
        void vaultState.openFileAtTarget(resolvedAbs, buildTargetNavOpts(hash, newTab));
        return true;
      };

      if (linkEl.hasAttribute('data-beread-file-link')) {
        // Already URI-decoded once during Markdown rendering; never decode a second time on click.
        const decodedPath = (linkEl.getAttribute('data-beread-file-link') ?? '').trim();
        const decodedHash = (linkEl.getAttribute('data-beread-file-hash') ?? '').trim();
        if (!decodedPath) return false;
        const linkKind = linkEl.getAttribute('data-beread-file-kind') ?? (decodedPath.startsWith('/') ? 'file-url' : 'md-link');
        const hash = parseLinkHashTarget(decodedHash, true);
        if (linkKind === 'file-url') {
          const cleaned = decodedPath.replace(/\\/g, '/');
          const absPath = normalizePosixPath(cleaned.startsWith('/') ? cleaned : `/${cleaned}`);
          if (
            normVault &&
            isPathWithinVault(absPath, normVault) &&
            absPath !== normVault &&
            isMarkdownFilePath(absPath)
          ) {
            void vaultState.openFileAtTarget(absPath, buildTargetNavOpts(hash, newTab));
          } else {
            revealExternal(absPath, true);
          }
          return true;
        }
        return openRelative(decodedPath, hash);
      }

      if (linkEl.hasAttribute('data-beread-md-link')) {
        const trimmedHref = (linkEl.getAttribute('data-beread-md-link') ?? linkEl.getAttribute('href') ?? '').trim();
        if (!trimmedHref) return false;
        const hashIdx = trimmedHref.indexOf('#');
        const decodedPath = safeDecodeUri((hashIdx === -1 ? trimmedHref : trimmedHref.slice(0, hashIdx)).split('?')[0]).trim();
        if (!decodedPath) return false;
        return openRelative(decodedPath, parseLinkHashTarget(hashIdx === -1 ? '' : trimmedHref.slice(hashIdx + 1)));
      }

      if (linkEl.classList.contains('beread-wikilink') && linkEl.hasAttribute('data-wikilink-target')) {
        const target = linkEl.getAttribute('data-wikilink-target') ?? '';
        const heading = linkEl.getAttribute('data-wikilink-heading') ?? '';
        const resolved = resolveWikilinkTarget(target, heading, vaultState.tree, vaultState.activePath ?? '', clickVaultPath);
        if (resolved.exists && resolved.path) {
          const hashTarget = parseLinkHashTarget(heading);
          const headingSlug = hashTarget.line === undefined ? hashTarget.headingSlug || resolved.headingSlug || undefined : undefined;
          void vaultState.openFileAtTarget(resolved.path, buildTargetNavOpts({ line: hashTarget.line, headingSlug }, newTab));
        } else {
          vaultState.notifyStatus(
            translate('未在当前库中找到笔记：{target}', 'Note not found in current vault: {target}', {
              target: target || resolved.suggestedCreateRelPath,
            })
          );
        }
        return true;
      }

      const rawHref = (linkEl.getAttribute('href') ?? '').trim();
      if (/^(?:https?:\/\/|mailto:)/i.test(rawHref)) {
        const fallbackOpen = () => { if (typeof window !== 'undefined') window.open(rawHref, '_blank', 'noopener,noreferrer'); };
        if (isTauriRuntime()) {
          void import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(rawHref)).catch(fallbackOpen);
        } else {
          fallbackOpen();
        }
        return true;
      }

      if (isSafeLocalFileUrl(rawHref)) {
        const absPath = decodeFileUrlToPosixPath(rawHref);
        if (!absPath) return false;
        if (
          normVault &&
          isPathWithinVault(absPath, normVault) &&
          absPath !== normVault &&
          isMarkdownFilePath(absPath)
        ) {
          const hashIdx = rawHref.indexOf('#');
          const hash = parseLinkHashTarget(hashIdx !== -1 ? rawHref.slice(hashIdx + 1) : '');
          if (hash.line !== undefined || hash.headingSlug) {
            void vaultState.openFileAtTarget(absPath, buildTargetNavOpts(hash, newTab));
          } else {
            void (newTab ? vaultState.selectFile(absPath, { newTab: true }) : vaultState.selectFile(absPath));
          }
        } else {
          revealExternal(absPath, false);
        }
        return true;
      }

      return false;
    }, []);

    const handleMessagesClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        const anchorEl = findAssistantBodyAnchor(e.target);
        if (!anchorEl) return;
        e.preventDefault();
        const linkEl = findHandledAssistantLink(e.target);
        if (!linkEl) return;
        openAssistantLinkElement(linkEl, e.metaKey || e.ctrlKey);
      },
      [openAssistantLinkElement]
    );

    const handleMessagesMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button === 1 && findAssistantBodyAnchor(e.target)) e.preventDefault();
    }, []);

    const handleMessagesAuxClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (e.button !== 1) return;
        const anchorEl = findAssistantBodyAnchor(e.target);
        if (!anchorEl) return;
        e.preventDefault();
        const linkEl = findHandledAssistantLink(e.target);
        if (!linkEl) return;
        openAssistantLinkElement(linkEl, true);
      },
      [openAssistantLinkElement]
    );

    useEffect(() => {
      const justOpened = assistantOpen && !prevAssistantOpenRef.current;
      prevAssistantOpenRef.current = assistantOpen;
      const conversationChanged = activeConversationId !== prevConversationIdRef.current;
      prevConversationIdRef.current = activeConversationId;
      const wasStreaming = prevAutoScrollStreamingRef.current;
      prevAutoScrollStreamingRef.current = isStreaming;
      const turnJustFinished = wasStreaming && !isStreaming;
      const messageAppended = messages.length > prevMessageCountRef.current;
      prevMessageCountRef.current = messages.length;

      const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
      const prevSnap = prevLastMsgSnapshotRef.current;
      prevLastMsgSnapshotRef.current = lastMsg
        ? { id: lastMsg.id, displayContent: lastMsg.displayContent, toolCalls: lastMsg.toolCalls, hasThinking: Boolean(lastMsg.thinking) }
        : null;

      if (!assistantOpen) {
        clearScrollSchedules();
        return;
      }
      if (justOpened || conversationChanged) isNearBottomRef.current = true;

      if (pendingSmoothScrollRef.current) {
        pendingSmoothScrollRef.current = false;
        isNearBottomRef.current = true;
        smoothScrollGuardUntilRef.current = performance.now() + 450;
        clearScrollSchedules();
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
        return;
      }

      if (!isNearBottomRef.current) {
        clearScrollSchedules();
        return;
      }

      if (justOpened || conversationChanged || messageAppended || turnJustFinished) {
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

      if (!isStreaming) clearScrollSchedules();
      scheduleScrollToBottom();
    }, [messages, isStreaming, assistantOpen, activeConversationId, clearScrollSchedules, scheduleScrollToBottom]);

    useEffect(() => clearScrollSchedules, [clearScrollSchedules]);

    const lastAssistantMessageId = useMemo(() => {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'assistant') return messages[i].id;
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
          {messages.length === 0 ? (
            <div className="beread-assistant-empty">
              <p className="beread-assistant-empty-title">
                {t('与 AI 一起打磨这篇笔记', 'Refine this note with AI')}
              </p>
              <p className="beread-assistant-empty-sub">
                {t(
                  '输入要求修改段落或解释概念，可点击 HTML 块上的「问 AI」，或输入 ',
                  'Ask to revise paragraphs or explain concepts, click "Ask AI" on an HTML block, or type '
                )}
                <code>@</code>
                {t(' 提及库中其他 Markdown 文件。', ' to mention other Markdown files in your vault.')}
              </p>
            </div>
          ) : (
            messages.map((msg) => (
              <AssistantMessageItem
                key={msg.id}
                msg={msg}
                isStreaming={isStreaming && msg.turnId === activeTurnId}
                assistantOpen={assistantOpen}
                isDocked={isDocked}
                isThinkingExpanded={Boolean(expandedThinking[msg.id])}
                isToolsExpanded={Boolean(expandedTools[msg.id])}
                hasErrorBanner={hasErrorBanner && msg.id === lastAssistantMessageId}
                vaultPath={vaultPath}
                isNoteResolved={isNoteResolved}
                onToggleThinking={handleToggleThinking}
                onToggleTools={handleToggleTools}
              />
            ))
          )}
          <div ref={messagesEndRef} />
        </div>
        <OverlayScrollbar scrollRef={messagesContainerRef} topInset={6} bottomInset={6} />
      </>
    );
  })
);
AssistantMessageList.displayName = 'AssistantMessageList';

interface ComposerHandle {
  dismissOverlays: () => boolean;
}

interface ComposerProps {
  assistantOpen: boolean;
  layout: AssistantLayoutMode;
  onUserSend: () => void;
  onCloseHistory?: () => void;
  onOpenAiSettings?: () => void;
  initialDraft?: string;
  onDraftChange?: (draft: string) => void;
}

const Composer = React.memo(
  forwardRef<ComposerHandle, ComposerProps>(
    ({ assistantOpen, layout, onUserSend, onCloseHistory, initialDraft, onDraftChange }, ref) => {
      const { t, resolvedLocale } = useI18n();
      const {
        providers,
        activeProvider,
        modelByProvider,
        permissionMode,
        contextChips,
        isStreaming,
        setActiveModel,
        setPermissionMode,
        addContextChip,
        removeContextChip,
        sendPrompt,
        cancelActiveTurn,
      } = useAgentStore(
        useShallow((s) => ({
          providers: s.providers,
          activeProvider: s.activeProvider,
          modelByProvider: s.modelByProvider,
          permissionMode: s.permissionMode,
          contextChips: s.contextChips,
          isStreaming: s.isStreaming,
          setActiveModel: s.setActiveModel,
          setPermissionMode: s.setPermissionMode,
          addContextChip: s.addContextChip,
          removeContextChip: s.removeContextChip,
          sendPrompt: s.sendPrompt,
          cancelActiveTurn: s.cancelActiveTurn,
        }))
      );

      const [draft, setDraft] = useState(initialDraft ?? '');
      const [mentionQuery, setMentionQuery] = useState<string | null>(null);
      const [mentionIndex, setMentionIndex] = useState(0);
      const [modelMenuOpen, setModelMenuOpen] = useState(false);
      const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
      const [pendingFullAccessConfirm, setPendingFullAccessConfirm] = useState(false);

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
      const isComposingRef = useRef(false);
      const suppressCaretSyncRef = useRef(false);
      const resizeRafRef = useRef<number | null>(null);
      const focusCaretRafRef = useRef<number | null>(null);
      const vaultGenRef = useRef(0);
      const lastTextareaHeightRef = useRef<number | null>(null);

      const cancelFocusCaretRaf = useCallback(() => {
        if (focusCaretRafRef.current !== null) {
          cancelAnimationFrame(focusCaretRafRef.current);
          focusCaretRafRef.current = null;
        }
      }, []);

      const scheduleTextareaCaret = useCallback(
        (nextCursor: number) => {
          cancelFocusCaretRaf();
          const gen = vaultGenRef.current;
          focusCaretRafRef.current = requestAnimationFrame(() => {
            focusCaretRafRef.current = null;
            if (vaultGenRef.current !== gen || !textareaRef.current) return;
            suppressCaretSyncRef.current = true;
            try {
              textareaRef.current.focus();
              textareaRef.current.setSelectionRange(nextCursor, nextCursor);
            } finally {
              suppressCaretSyncRef.current = false;
            }
          });
        },
        [cancelFocusCaretRaf]
      );

      // Dismiss stale mention state and cancel pending caret rAF when vault switches
      useEffect(() => {
        vaultGenRef.current += 1;
        mentionRangeRef.current = null;
        setMentionQuery(null);
        setMentionIndex(0);
        cancelFocusCaretRaf();
      }, [vaultPath, cancelFocusCaretRaf]);

      const markdownFiles = useMemo(() => (isMentionActive ? flattenMarkdownFiles(tree) : []), [isMentionActive, tree]);
      const markdownEntries = useMemo(
        () =>
          isMentionActive
            ? markdownFiles.map((fullPath) => ({ fullPath, relPath: toVaultRelativePath(fullPath, vaultPath).replace(/^\/+/, '') }))
            : [],
        [isMentionActive, markdownFiles, vaultPath]
      );

      const mentionResults = useMemo(() => {
        if (!isMentionActive || mentionQuery === null) return [];
        const q = mentionQuery.toLowerCase();
        return markdownEntries.filter((entry) => entry.relPath.toLowerCase().includes(q)).slice(0, 12);
      }, [isMentionActive, markdownEntries, mentionQuery]);
      const isMentionOpen = mentionQuery !== null;

      useEffect(() => {
        if (isMentionOpen && mentionResults.length > 0 && mentionIndex >= mentionResults.length) setMentionIndex(0);
      }, [isMentionOpen, mentionIndex, mentionResults.length]);

      useEffect(() => {
        if (isMentionOpen && mentionResults.length > 0) {
          mentionItemRefs.current[mentionIndex]?.scrollIntoView?.({ block: 'nearest' });
        }
      }, [isMentionOpen, mentionIndex, mentionResults.length]);

      const providerList = useMemo(() => buildProviderList(providers), [providers, resolvedLocale]);
      const selectedProvider = providerList.find((p) => p.id === activeProvider) ?? providerList[0];
      const selectedProviderInfo = useMemo<AgentProviderInfo>(
        () => {
          const found = providers.find((p) => p.id === activeProvider);
          return found
            ? { ...found, label: selectedProvider.label }
            : { id: selectedProvider.id, label: selectedProvider.label, available: selectedProvider.available };
        },
        [providers, activeProvider, selectedProvider]
      );
      const selectedModelId = modelByProvider[activeProvider] ?? null;
      const providerModels = useMemo(
        () => getModelsForProvider(activeProvider, providers, selectedModelId),
        [activeProvider, providers, selectedModelId, resolvedLocale]
      );
      const selectedModelOption = providerModels.find((m) => m.id === selectedModelId) ?? providerModels[0];
      const modelPillLabel = useMemo(
        () => formatAgentModelPillLabel(selectedProviderInfo, selectedModelId),
        [selectedProviderInfo, selectedModelId, resolvedLocale]
      );
      const modelCapsuleFullLabel = `${selectedProvider.label} · ${selectedModelOption.label}`;
      const fullAccessSupported = supportsProviderFullAccess(activeProvider, providers);
      const effectivePermissionMode: AgentPermissionMode = fullAccessSupported ? permissionMode : 'vault_only';
      const permissionModeOptions = useMemo(() => getPermissionModeOptions(), [resolvedLocale]);

      const cancelPendingAutoSize = useCallback(() => {
        if (resizeRafRef.current !== null) {
          cancelAnimationFrame(resizeRafRef.current);
          resizeRafRef.current = null;
        }
      }, []);

      const scheduleTextareaAutoSize = useCallback(() => {
        if (resizeRafRef.current !== null) return;
        resizeRafRef.current = requestAnimationFrame(() => {
          resizeRafRef.current = null;
          const el = textareaRef.current;
          if (!el) return;
          if (!el.value) {
            if (lastTextareaHeightRef.current !== null || el.style.height) {
              el.style.height = '';
              lastTextareaHeightRef.current = null;
            }
            return;
          }
          el.style.height = 'auto';
          const nextHeight = Math.min(el.scrollHeight, 140);
          el.style.height = `${nextHeight}px`;
          lastTextareaHeightRef.current = nextHeight;
        });
      }, []);

      useEffect(() => {
        const el = textareaRef.current;
        if (!el || !assistantOpen) {
          cancelPendingAutoSize();
          return;
        }
        if (!draft) {
          cancelPendingAutoSize();
          if (lastTextareaHeightRef.current !== null || el.style.height) {
            el.style.height = '';
            lastTextareaHeightRef.current = null;
          }
          return;
        }
        scheduleTextareaAutoSize();
      }, [draft, assistantOpen, layout, scheduleTextareaAutoSize, cancelPendingAutoSize]);

      useEffect(() => () => {
        cancelPendingAutoSize();
        cancelFocusCaretRaf();
        clearAiTypingActivity();
      }, [cancelPendingAutoSize, cancelFocusCaretRaf]);

      useEffect(() => {
        if (assistantOpen) {
          let rafId: number | null = null;
          let attempts = 0;
          const tryFocus = () => {
            rafId = null;
            const el = textareaRef.current;
            if (!el) return;
            el.focus({ preventScroll: true });
            attempts += 1;
            if (document.activeElement !== el && attempts < 10) rafId = requestAnimationFrame(tryFocus);
          };
          rafId = requestAnimationFrame(tryFocus);
          return () => {
            if (rafId !== null) cancelAnimationFrame(rafId);
          };
        }
        clearAiTypingActivity();
        setModelMenuOpen(false);
        setPermissionMenuOpen(false);
        setPendingFullAccessConfirm(false);
        setMentionQuery(null);
      }, [assistantOpen]);

      useEffect(() => {
        if (isStreaming) {
          setModelMenuOpen(false);
          setPermissionMenuOpen(false);
          setPendingFullAccessConfirm(false);
        }
      }, [isStreaming]);

      useEffect(() => {
        if (!fullAccessSupported || effectivePermissionMode !== 'vault_only') {
          setPendingFullAccessConfirm(false);
        }
      }, [fullAccessSupported, effectivePermissionMode]);

      usePopoverDismiss(modelMenuOpen, () => setModelMenuOpen(false), capsuleWrapRef);
      usePopoverDismiss(permissionMenuOpen, () => setPermissionMenuOpen(false), permissionWrapRef);
      usePopoverDismiss(isMentionOpen, () => setMentionQuery(null), composerWrapRef);

      useImperativeHandle(
        ref,
        () => ({
          dismissOverlays: () => {
            if (pendingFullAccessConfirm) { setPendingFullAccessConfirm(false); return true; }
            if (permissionMenuOpen) { setPermissionMenuOpen(false); return true; }
            if (modelMenuOpen) { setModelMenuOpen(false); return true; }
            if (isMentionOpen) { setMentionQuery(null); return true; }
            return false;
          },
        }),
        [pendingFullAccessConfirm, permissionMenuOpen, modelMenuOpen, isMentionOpen]
      );

      const syncMentionFromCaret = useCallback((value: string, selectionStart: number | null, selectionEnd: number | null) => {
        if (selectionStart === null || (selectionEnd !== null && selectionStart !== selectionEnd)) {
          mentionRangeRef.current = null;
          if (mentionQueryRef.current !== null) setMentionQuery(null);
          return;
        }
        const match = value.slice(0, selectionStart).match(/(?:^|\s)(@([^\r\n@]*))$/);
        if (match) {
          const tokenStart = selectionStart - match[1].length;
          const afterMatch = value.slice(selectionStart).match(/^[^\s@]*/);
          mentionRangeRef.current = { start: tokenStart, end: selectionStart + (afterMatch ? afterMatch[0].length : 0) };
          if (mentionQueryRef.current !== match[2]) {
            setMentionQuery(match[2]);
            setMentionIndex(0);
          }
        } else {
          mentionRangeRef.current = null;
          if (mentionQueryRef.current !== null) setMentionQuery(null);
        }
      }, []);

      const handleCompositionStart = useCallback(() => {
        isComposingRef.current = true;
        notifyAiTypingActivity();
      }, []);

      const handleCompositionEnd = useCallback(
        (e: React.CompositionEvent<HTMLTextAreaElement>) => {
          isComposingRef.current = false;
          notifyAiTypingActivity();
          const el = e.currentTarget;
          syncMentionFromCaret(el.value, el.selectionStart, el.selectionEnd);
        },
        [syncMentionFromCaret]
      );

      const handleTextareaBlur = useCallback(() => {
        isComposingRef.current = false;
        clearAiTypingActivity();
      }, []);

      const handleDraftChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        notifyAiTypingActivity();
        const next = e.target.value;
        setDraft(next);
        const cursor = e.target.selectionStart ?? next.length;
        syncMentionFromCaret(next, cursor, cursor);
      };

      const handleComposerCaretSync = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
        if (suppressCaretSyncRef.current || isComposingRef.current || mentionQueryRef.current === null) return;
        syncMentionFromCaret(e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
      };

      const handleComposerKeyUp = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (isComposingKeyboardEvent(e) || isComposingRef.current || mentionQueryRef.current === null) return;
        if (
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'Home' ||
          e.key === 'End' ||
          (!isMentionOpen && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))
        ) {
          syncMentionFromCaret(e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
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
        const insertion = before.length > 0 && !/\s$/.test(before) ? ' @' : '@';
        const nextCursor = before.length + insertion.length;
        mentionRangeRef.current = { start: nextCursor - 1, end: nextCursor };
        setDraft(`${before}${insertion}${after}`);
        setMentionQuery('');
        setMentionIndex(0);
        scheduleTextareaCaret(nextCursor);
      };

      const insertMention = (filePath: string) => {
        const liveVaultPath = useVaultStore.getState().vaultPath;
        if (liveVaultPath && !isPathWithinVault(filePath, liveVaultPath)) {
          mentionRangeRef.current = null;
          setMentionQuery(null);
          return;
        }
        addContextChip({ id: `file:${filePath}`, kind: 'file', path: filePath });

        const range = mentionRangeRef.current;
        let before: string;
        let after: string;
        if (range && range.start >= 0 && range.end <= draft.length && draft.slice(range.start, range.end).startsWith('@')) {
          before = draft.slice(0, range.start);
          after = draft.slice(range.end);
        } else {
          const cursor = textareaRef.current?.selectionStart ?? draft.length;
          before = draft.slice(0, cursor).replace(/@([^\r\n@]*)$/, '');
          after = draft.slice(cursor);
        }
        const nextDraft = before.endsWith(' ') && after.startsWith(' ') ? `${before}${after.slice(1)}` : `${before}${after}`;
        mentionRangeRef.current = null;
        setDraft(nextDraft);
        setMentionQuery(null);
        scheduleTextareaCaret(before.length);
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

      const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (isComposingKeyboardEvent(e) || isComposingRef.current || e.key === 'Process') return;

        if (isMentionOpen) {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setMentionQuery(null);
            return;
          }
          if (mentionResults.length > 0) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const delta = e.key === 'ArrowDown' ? 1 : -1;
              setMentionIndex((i) => (i + delta + mentionResults.length) % mentionResults.length);
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              const chosen = mentionResults[mentionIndex];
              if (chosen) insertMention(chosen.fullPath);
              return;
            }
          }
        }

        if (((e.metaKey || e.ctrlKey) && e.key === 'Enter') || (e.key === 'Enter' && !e.shiftKey)) {
          e.preventDefault();
          handleSend();
        }
      };

      return (
        <div className="beread-assistant-composer" ref={composerWrapRef}>
          {isMentionOpen && (
            <div className="beread-assistant-mention-popover" role="listbox" aria-label={t('提及文件', 'Mention file')}>
              {mentionResults.length === 0 ? (
                <div className="beread-assistant-mention-empty" role="status">{t('无匹配文件', 'No matching files')}</div>
              ) : (
                mentionResults.map((entry, idx) => (
                  <button
                    key={entry.fullPath}
                    ref={(el) => { mentionItemRefs.current[idx] = el; }}
                    type="button"
                    role="option"
                    aria-selected={idx === mentionIndex}
                    className={`beread-assistant-mention-item${idx === mentionIndex ? ' is-active' : ''}`}
                    onClick={() => insertMention(entry.fullPath)}
                  >
                    <span className="beread-assistant-mention-path">@{entry.relPath}</span>
                  </button>
                ))
              )}
            </div>
          )}

          {pendingFullAccessConfirm &&
            !isStreaming &&
            fullAccessSupported &&
            effectivePermissionMode === 'vault_only' && (
              <div
                className="beread-permission-card is-compact beread-full-access-confirm"
                role="alertdialog"
                aria-label={t('确认切换为完全访问', 'Confirm switching to Full Access')}
                style={{ marginBottom: 8 }}
              >
                <div className="beread-permission-header">
                  <span className="beread-permission-title">
                    {t('确认切换为「完全访问」？', 'Switch to "Full Access"?')}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: '11.5px',
                    lineHeight: 1.45,
                    color: 'var(--beread-text-secondary)',
                  }}
                >
                  {t(
                    '开启后，AI 助手将可执行终端（Shell）命令并访问当前工作库之外的完整文件系统。',
                    'When enabled, the AI assistant can run terminal (Shell) commands and access files outside the current vault.'
                  )}
                </div>
                <div className="beread-permission-actions">
                  <div className="beread-permission-actions-right">
                    <button
                      type="button"
                      className="beread-permission-btn"
                      onClick={() => setPendingFullAccessConfirm(false)}
                    >
                      {t('取消', 'Cancel')}
                    </button>
                    <button
                      type="button"
                      className="beread-permission-btn is-allow"
                      onClick={() => {
                        setPendingFullAccessConfirm(false);
                        setPermissionMode('full_access');
                      }}
                    >
                      {t('确认开启', 'Enable Full Access')}
                    </button>
                  </div>
                </div>
              </div>
            )}

          <div className="beread-composer-card">
            {contextChips.length > 0 && (
              <div className="beread-chips-tray">
                {contextChips.map((chip) => {
                  const label = formatContextChipLabel(chip, 'composer');
                  const chipTitle =
                    chip.kind === 'active_doc'
                      ? t(
                          '当前打开文档：{path}（AI 按需读取全文）',
                          'Active document: {path} (AI reads full text on demand)',
                          { path: chip.path }
                        )
                      : chip.excerpt
                        ? `${chip.path}\n${chip.excerpt}`
                        : chip.path;
                  return (
                    <span key={chip.id} className={`beread-ctx-chip${CHIP_KIND_CLASS[chip.kind] ?? ''}`} title={chipTitle}>
                      <span className="beread-ctx-chip-label">{label}</span>
                      <button
                        type="button"
                        className="beread-ctx-chip-x"
                        onClick={() => removeContextChip(chip.id)}
                        aria-label={t('移除 {label}', 'Remove {label}', { label })}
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
              onCompositionStart={handleCompositionStart}
              onCompositionUpdate={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onBlur={handleTextareaBlur}
              placeholder={t('让 AI 修改或解释…  @ 提及文件', 'Ask AI to edit or explain…  @ to mention files')}
              rows={1}
            />

            <div className="beread-composer-footer">
              <div className="beread-composer-toolbar-left">
                <button
                  type="button"
                  className={`beread-mention-trigger-btn${isMentionOpen ? ' is-active' : ''}`}
                  onClick={handleMentionButtonClick}
                  title={t('提及文件 (@)', 'Mention file (@)')}
                  aria-label={t('提及文件', 'Mention file')}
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
                        ? t('等待当前回复完成后切换模型', 'Wait for the current response to finish before switching models')
                        : t(
                            '{label}（在设置 → AI 助手中切换助手）',
                            '{label} (switch assistant in Settings → AI Assistant)',
                            { label: modelCapsuleFullLabel }
                          )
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
                      if (willOpen && (providers.length === 0 || providers.some((p) => !p.available))) {
                        void useAgentStore
                          .getState()
                          .refreshProviders({ persistPrefs: false, preserveSelection: true })
                          .catch(() => undefined);
                      }
                    }}
                  >
                    <span className="beread-model-capsule-label">{modelPillLabel}</span>
                    <ChevronDownIcon size={11} className="beread-model-capsule-caret" />
                  </button>

                  {modelMenuOpen && !isStreaming && (
                    <div className="beread-model-menu" role="menu" aria-label={t('选择模型', 'Select model')}>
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
                              <span className="beread-menu-row-label" title={m.label}>{m.label}</span>
                              {isSelected && <CheckmarkIcon size={12} className="beread-menu-check" />}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                <div className="beread-permission-capsule-wrap" ref={permissionWrapRef}>
                  <button
                    type="button"
                    className={`beread-model-capsule beread-permission-capsule${permissionMenuOpen ? ' is-open' : ''}`}
                    aria-label={t('选择访问权限', 'Select access permission')}
                    aria-haspopup="menu"
                    aria-expanded={permissionMenuOpen}
                    disabled={isStreaming}
                    title={
                      isStreaming
                        ? t('等待当前回复完成后切换访问权限', 'Wait for the current response to finish before switching permissions')
                        : t('切换 AI 访问权限', 'Switch AI access permission')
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
                      {effectivePermissionMode === 'vault_only'
                        ? t('仅当前库', 'Vault Only')
                        : t('完全访问', 'Full Access')}
                    </span>
                    <ChevronDownIcon size={11} className="beread-model-capsule-caret" />
                  </button>

                  {permissionMenuOpen && !isStreaming && (
                    <div
                      className="beread-model-menu beread-permission-menu"
                      role="menu"
                      aria-label={t('选择访问权限', 'Select access permission')}
                    >
                      <div className="beread-menu-section-title">{t('访问权限', 'Access Permission')}</div>
                      <div className="beread-menu-list">
                        {permissionModeOptions.map((opt) => {
                          const isOptionDisabled = isStreaming || (opt.id === 'full_access' && !fullAccessSupported);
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
                                if (opt.id === 'full_access' && effectivePermissionMode === 'vault_only') {
                                  setPendingFullAccessConfirm(true);
                                  setPermissionMenuOpen(false);
                                  return;
                                }
                                setPendingFullAccessConfirm(false);
                                setPermissionMode(opt.id);
                                setPermissionMenuOpen(false);
                              }}
                            >
                              <span className="beread-permission-menu-copy">
                                <span className="beread-permission-menu-title">{opt.label}</span>
                                <span className="beread-permission-menu-sub">{opt.subtitle}</span>
                              </span>
                              {opt.id === 'full_access' && !fullAccessSupported ? (
                                <span className="beread-menu-badge-uninstalled">
                                  {activeProvider === 'tivano'
                                    ? t('需更新 Tivano', 'Update Tivano required')
                                    : activeProvider === 'builtin'
                                      ? t('内置助手仅限当前库', 'Built-in is Vault Only')
                                      : t('{provider} 暂不支持', 'Not supported by {provider}', {
                                          provider: selectedProvider.label,
                                        })}
                                </span>
                              ) : isSelected ? (
                                <CheckmarkIcon size={12} className="beread-menu-check" />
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
                  onClick={() => { void cancelActiveTurn(); }}
                  title={t('停止生成', 'Stop generating')}
                  aria-label={t('停止生成', 'Stop generating')}
                >
                  <StopSquareIcon size={11} />
                </button>
              ) : (
                <button
                  type="button"
                  className="beread-send-circle-btn"
                  disabled={!draft.trim()}
                  onClick={handleSend}
                  title={t('发送', 'Send')}
                  aria-label={t('发送', 'Send')}
                >
                  <ArrowUpSendIcon size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }
  )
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
  onOpenAiSettings?: () => void;
}

export const AiAssistantPanel = forwardRef<AiAssistantPanelHandle, AiAssistantPanelProps>(
  ({ assistantOpen, layout, initialDraft, onDraftChange, onOpenAiSettings }, ref) => {
    const { t, resolvedLocale } = useI18n();
    const {
      storeAssistantLayout,
      toggleAssistantLayout,
      providers,
      activeProvider,
      isStreaming,
      pendingPermissions,
      respondPermission,
      lastError,
      retryLastTurn,
      clearError,
      activeConversationId,
      conversations,
      startNewConversation,
      switchConversation,
      deleteConversation,
    } = useAgentStore(
      useShallow((s) => ({
        storeAssistantLayout: s.assistantLayout,
        toggleAssistantLayout: s.toggleAssistantLayout,
        providers: s.providers,
        activeProvider: s.activeProvider,
        isStreaming: s.isStreaming,
        pendingPermissions: s.pendingPermissions,
        respondPermission: s.respondPermission,
        lastError: s.lastError,
        retryLastTurn: s.retryLastTurn,
        clearError: s.clearError,
        activeConversationId: s.activeConversationId,
        conversations: s.conversations,
        startNewConversation: s.startNewConversation,
        switchConversation: s.switchConversation,
        deleteConversation: s.deleteConversation,
      }))
    );

    const { activeFilePath, vaultPath } = useVaultStore(
      useShallow((s) => ({ activeFilePath: s.activePath, vaultPath: s.vaultPath }))
    );

    const effectiveLayout = layout ?? storeAssistantLayout;
    const isDocked = effectiveLayout === 'sidebar';

    const [historyOpen, setHistoryOpen] = useState(false);
    const [historyFilter, setHistoryFilter] = useState<'all' | 'current_doc'>('all');

    const panelRef = useRef<HTMLElement>(null);
    const historyTriggerRef = useRef<HTMLButtonElement>(null);
    const historyPopoverRef = useRef<HTMLDivElement>(null);
    const messageListRef = useRef<AssistantMessageListHandle>(null);
    const composerRef = useRef<ComposerHandle>(null);

    useEffect(() => {
      const panel = panelRef.current;
      if (!panel) return;
      if (assistantOpen) {
        panel.removeAttribute('inert');
      } else {
        const activeEl = document.activeElement;
        if (activeEl instanceof HTMLElement && panel.contains(activeEl)) activeEl.blur();
        panel.setAttribute('inert', '');
      }
    }, [assistantOpen]);

    useEffect(() => {
      if (!assistantOpen) setHistoryOpen(false);
    }, [assistantOpen]);

    useEffect(() => {
      setHistoryOpen(false);
    }, [vaultPath]);

    usePopoverDismiss(historyOpen, () => setHistoryOpen(false), historyPopoverRef, historyTriggerRef);

    const handleCloseHistory = useCallback(() => setHistoryOpen(false), []);
    const handleUserSend = useCallback(() => messageListRef.current?.notifyUserSend(), []);

    useImperativeHandle(
      ref,
      () => ({
        containsTarget: (node: Node) => Boolean(panelRef.current?.contains(node)),
        dismissOverlays: () => {
          if (historyOpen) { setHistoryOpen(false); return true; }
          return Boolean(composerRef.current?.dismissOverlays());
        },
      }),
      [historyOpen]
    );

    const providerList = useMemo(() => buildProviderList(providers), [providers, resolvedLocale]);
    const selectedProvider = providerList.find((p) => p.id === activeProvider) ?? providerList[0];
    const showSetupHint = providers.length > 0 && selectedProvider !== undefined && !selectedProvider.available;
    const pendingPermissionCards = useMemo(
      () => pendingPermissions.filter((req) => !req.status || req.status === 'pending'),
      [pendingPermissions]
    );
    const activePermission = pendingPermissionCards[0] ?? null;
    const activePermissionId = activePermission?.requestId ?? null;
    const [expandedPermissionDetailId, setExpandedPermissionDetailId] = useState<string | null>(null);
    const isPermissionDetailExpanded =
      activePermissionId !== null && expandedPermissionDetailId === activePermissionId;

    useEffect(() => {
      if (activePermissionId === null && expandedPermissionDetailId !== null) {
        setExpandedPermissionDetailId(null);
      }
    }, [activePermissionId, expandedPermissionDetailId]);

    const activeConversation = useMemo(
      () => conversations.find((c) => c.id === activeConversationId) ?? null,
      [conversations, activeConversationId]
    );
    const activeConversationTitle = activeConversation?.title?.trim() ?? '';
    const effectiveConversationTitle =
      activeConversationTitle === '新对话' || activeConversationTitle === 'New Chat'
        ? ''
        : activeConversationTitle;
    const firstUserDisplayContent = useAgentStore((s) => {
      if (effectiveConversationTitle) return '';
      return s.messages.find((m) => m.role === 'user')?.displayContent ?? '';
    });
    const sessionTitle = useMemo(
      () => effectiveConversationTitle || formatSessionTitle(firstUserDisplayContent),
      [effectiveConversationTitle, firstUserDisplayContent, resolvedLocale]
    );

    const filteredConversations = useMemo(() => {
      if (!historyOpen) return [];
      const toMs = (t: number | string) => (typeof t === 'number' ? t : Date.parse(String(t)) || 0);
      const list =
        historyFilter === 'current_doc'
          ? activeFilePath
            ? conversations.filter((c) =>
                c.associatedDocs.some((doc) =>
                  doc.startsWith('/') ? matchesFilePath(doc, '', activeFilePath, vaultPath) : matchesFilePath('', doc, activeFilePath, vaultPath)
                )
              )
            : []
          : conversations;
      return [...list].sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt));
    }, [historyOpen, conversations, historyFilter, activeFilePath, vaultPath]);

    const panelStreaming = isStreaming && assistantOpen;

    const streamingSwitchBlockedTitle = t(
      '等待当前回复完成后切换',
      'Wait for the current response to finish before switching'
    );

    return (
      <section
        ref={panelRef}
        tabIndex={-1}
        className={`beread-assistant-panel${assistantOpen ? ' is-open' : ''}${isDocked ? ' is-docked' : ''}`}
        aria-label={t('AI 助手面板', 'AI Assistant panel')}
        aria-hidden={!assistantOpen}
      >
        <header className="beread-assistant-header" data-tauri-drag-region={isDocked ? '' : undefined}>
          <div className="beread-assistant-title-wrap" data-tauri-drag-region={isDocked ? '' : undefined}>
            <button
              ref={historyTriggerRef}
              type="button"
              className={`beread-history-trigger${historyOpen ? ' is-open' : ''}`}
              title={sessionTitle}
              aria-haspopup="dialog"
              aria-expanded={historyOpen}
              onClick={() => {
                const willOpen = !historyOpen;
                if (willOpen) composerRef.current?.dismissOverlays();
                setHistoryOpen(willOpen);
              }}
            >
              {panelStreaming && <span className="beread-header-stream-dot" aria-hidden="true" />}
              <span className="beread-history-trigger-title">{sessionTitle}</span>
              {conversations.length > 1 && <span className="beread-history-count">{conversations.length}</span>}
              <ChevronDownIcon size={11} className="beread-history-chevron" />
            </button>
          </div>

          <div className="beread-assistant-header-actions" data-tauri-drag-region={isDocked ? '' : undefined}>
            <button
              type="button"
              className="beread-assistant-icon-btn"
              disabled={isStreaming}
              onClick={() => {
                if (isStreaming) return;
                setHistoryOpen(false);
                void startNewConversation();
              }}
              title={isStreaming ? streamingSwitchBlockedTitle : t('新对话', 'New Chat')}
              aria-label={t('新对话', 'New Chat')}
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
              title={
                isDocked
                  ? t('切换为悬浮窗', 'Switch to floating window')
                  : t('固定到右侧边栏', 'Dock to right sidebar')
              }
              aria-label={
                isDocked
                  ? t('切换为悬浮窗', 'Switch to floating window')
                  : t('固定到右侧边栏', 'Dock to right sidebar')
              }
            >
              {isDocked ? <ShrinkToFloatingIcon size={15} /> : <ExpandToSidebarIcon size={15} />}
            </button>
          </div>

          {historyOpen && (
            <div
              ref={historyPopoverRef}
              className="beread-history-popover"
              role="dialog"
              aria-label={t('历史对话', 'Chat history')}
            >
              <div className="beread-history-popover-head">
                <div className="beread-history-tabs" role="tablist" aria-label={t('筛选对话', 'Filter chats')}>
                  {(['all', 'current_doc'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      aria-selected={historyFilter === tab}
                      className={`beread-history-tab${historyFilter === tab ? ' is-active' : ''}`}
                      onClick={() => setHistoryFilter(tab)}
                    >
                      {tab === 'all' ? t('全部', 'All') : t('当前文档', 'Current Doc')}
                    </button>
                  ))}
                </div>
              </div>

              <div className="beread-history-list">
                {filteredConversations.length === 0 ? (
                  <div className="beread-history-empty">
                    {historyFilter === 'current_doc'
                      ? t('当前文档暂无关联对话', 'No chats linked to current document')
                      : t('暂无历史对话', 'No chat history')}
                  </div>
                ) : (
                  filteredConversations.map((conv) => {
                    const isActive = conv.id === activeConversationId;
                    const rawConvTitle = conv.title?.trim() ?? '';
                    const nonDefaultConvTitle =
                      rawConvTitle === '新对话' || rawConvTitle === 'New Chat' ? '' : rawConvTitle;
                    const convTitle =
                      nonDefaultConvTitle ||
                      formatSessionTitle(conv.messages.find((m) => m.role === 'user')?.displayContent);
                    const convProviderLabel = providerList.find((p) => p.id === conv.providerId)?.label ?? conv.providerId;
                    const providerModelTag = conv.model ? `${convProviderLabel} · ${conv.model}` : convProviderLabel;
                    const docBasenames = (conv.associatedDocs ?? []).map((p) => p.split('/').pop() ?? p).filter(Boolean).slice(0, 2);

                    return (
                      <div key={conv.id} className={`beread-history-item${isActive ? ' is-active' : ''}`}>
                        <button
                          type="button"
                          className="beread-history-item-btn"
                          disabled={isStreaming}
                          title={isStreaming ? streamingSwitchBlockedTitle : convTitle}
                          onClick={() => {
                            if (isStreaming) return;
                            void switchConversation(conv.id);
                            setHistoryOpen(false);
                          }}
                        >
                          <div className="beread-history-item-top">
                            <span className="beread-history-item-title-row">
                              {isActive && <CheckmarkIcon size={11} className="beread-history-active-check" />}
                              <span className="beread-history-item-title">{convTitle}</span>
                            </span>
                            <span className="beread-history-item-time">{formatCompactRelativeTime(conv.updatedAt)}</span>
                          </div>
                          <div className="beread-history-item-meta">
                            <span className="beread-history-meta-tag">{providerModelTag}</span>
                            {docBasenames.map((docName, idx) => (
                              <span key={`${conv.id}-doc-${idx}`} className="beread-history-meta-tag is-doc">{docName}</span>
                            ))}
                          </div>
                        </button>
                        <button
                          type="button"
                          className="beread-history-item-del"
                          disabled={isStreaming}
                          title={isStreaming ? streamingSwitchBlockedTitle : t('删除对话', 'Delete chat')}
                          aria-label={t('删除对话 {title}', 'Delete chat {title}', { title: convTitle })}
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
          isDocked={isDocked}
          hasErrorBanner={Boolean(lastError)}
        />

        {(lastError || activePermission !== null || showSetupHint) && (
          <div className="beread-assistant-above-composer">
            {lastError && (
              <div className="beread-ai-error-banner" role="alert">
                <div className="beread-ai-error-body">
                  <span className="beread-ai-error-label">{t('出错', 'Error')}</span>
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
                      {t('重试', 'Retry')}
                    </button>
                  )}
                  <button type="button" className="beread-ai-error-btn" onClick={clearError}>
                    {t('关闭', 'Dismiss')}
                  </button>
                </div>
              </div>
            )}

            {activePermission && (() => {
              const actionLabel = formatPermissionActionLabel(activePermission.action);
              const queueTotal = pendingPermissionCards.length;
              return (
                <div
                  key={activePermission.requestId}
                  className="beread-permission-card is-compact"
                  role="dialog"
                  aria-label={t('权限请求: {action}', 'Permission request: {action}', {
                    action: actionLabel,
                  })}
                >
                  <div className="beread-permission-header">
                    <span className="beread-permission-title">{actionLabel}</span>
                    {queueTotal > 1 && (
                      <span className="beread-permission-queue-badge">{`1 / ${queueTotal}`}</span>
                    )}
                  </div>
                  {(activePermission.target || activePermission.detail) && (
                    <div className="beread-permission-target-row">
                      {activePermission.target && (
                        <span className="beread-permission-target" title={activePermission.target}>
                          {activePermission.target}
                        </span>
                      )}
                      {activePermission.detail && (
                        <button
                          type="button"
                          className="beread-permission-detail-toggle"
                          aria-expanded={isPermissionDetailExpanded}
                          onClick={() =>
                            setExpandedPermissionDetailId((prev) =>
                              prev === activePermission.requestId ? null : activePermission.requestId
                            )
                          }
                        >
                          {isPermissionDetailExpanded ? t('收起', 'Hide') : t('详情', 'Details')}
                        </button>
                      )}
                    </div>
                  )}
                  {activePermission.detail && isPermissionDetailExpanded && (
                    <div className="beread-permission-detail">{activePermission.detail}</div>
                  )}
                  <div className="beread-permission-actions">
                    <div className="beread-permission-actions-right">
                      <button
                        type="button"
                        className="beread-permission-btn is-deny"
                        onClick={() => {
                          void respondPermission(activePermission.requestId, false);
                        }}
                      >
                        {t('拒绝', 'Deny')}
                      </button>
                      <button
                        type="button"
                        className="beread-permission-btn is-allow"
                        onClick={() => {
                          void respondPermission(activePermission.requestId, true);
                        }}
                      >
                        {t('允许', 'Allow')}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })()}

            {showSetupHint && selectedProvider && (
              <div className="beread-ai-setup-hint" role="note">
                {selectedProvider.id === 'builtin' ? (
                  <span>
                    {t(
                      '尚未配置内置助手模型服务（支持 OpenRouter 一键登录、本地 Ollama 或 API Key）。',
                      'Built-in assistant model service is not configured yet (supports OpenRouter one-click sign-in, local Ollama, or API Key).'
                    )}
                  </span>
                ) : selectedProvider.id === 'custom_acp' ? (
                  <span>
                    {t(
                      '尚未配置自定义 ACP 助手的启动命令。',
                      'Custom ACP assistant launch command is not configured yet.'
                    )}
                  </span>
                ) : selectedProvider.id === 'tivano' ? (
                  <span>
                    {t('未检测到可用的 ', 'No available ')}
                    <strong>{selectedProvider.label}</strong>
                    {t(
                      '（需要安装并更新 Tivano）以发起实时对话。',
                      ' detected (install and update Tivano) to start live chats.'
                    )}
                  </span>
                ) : (
                  <span>
                    {t('未在 PATH 中找到 ', 'Could not find ')}
                    <code>{PROVIDER_CLI_COMMANDS[selectedProvider.id] ?? selectedProvider.id}</code>
                    {t(' CLI。请先安装 ', ' CLI in PATH. Install ')}
                    <strong>{selectedProvider.label}</strong>
                    {t('（', ' (')}
                    <code>{PROVIDER_CLI_COMMANDS[selectedProvider.id] ?? selectedProvider.id}</code>
                    {t(
                      '）以发起实时对话，或在设置中切换助手。',
                      ') to start live chats, or switch assistants in Settings.'
                    )}
                  </span>
                )}
                {onOpenAiSettings && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="beread-ai-setup-link"
                      onClick={onOpenAiSettings}
                    >
                      {selectedProvider.id === 'builtin' || selectedProvider.id === 'custom_acp'
                        ? t('前往配置', 'Configure')
                        : t('前往设置', 'Open Settings')}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <Composer
          ref={composerRef}
          assistantOpen={assistantOpen}
          layout={effectiveLayout}
          onUserSend={handleUserSend}
          onCloseHistory={handleCloseHistory}
          onOpenAiSettings={onOpenAiSettings}
          initialDraft={initialDraft}
          onDraftChange={onDraftChange}
        />
      </section>
    );
  }
);
AiAssistantPanel.displayName = 'AiAssistantPanel';

export default AiAssistantPanel;
