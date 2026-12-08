import React, {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import shadowBridgeCss from '../styles/shadowBridge.css?raw';
import {
  isFrontmatterSegment,
  segmentMarkdownDocument,
  type DetectedDocumentSegment,
} from '../html_blocks/detector';
import { utf8ByteLength } from '../html_blocks/offsetMapper';
import {
  createMarkdownProseChunkRenderer,
  extractMarkdownFootnotes,
  extractMarkdownReferences,
  flattenNestedNoteEmbeds,
  highlightCodeBlockElementAsync,
  renderMarkdownProse,
  sliceEmbedHeadingSection,
  type MarkdownFootnoteMap,
  type MarkdownReferenceMap,
  type ProseChunkDescriptor,
} from '../editor/markdownRenderer';
import {
  computeLineByteSpans,
  findLineNumberForByte,
  resolveBlockByteRange,
  type BlockByteRange,
  type LineByteIndex,
} from '../editor/blockMap';
import {
  hydrateRichMediaElement,
  hydrateRichMediaInContainer,
} from '../editor/richMedia';
import type { BlockVisualKind } from './BlockEditor';
import {
  isTauriRuntime,
  readDocument,
  resolveLocalAssetUrl,
} from '../services/bridge';
import { attachSmartTableFrame } from '../utils/smartTableLayout';
import {
  clearAiTypingActivity,
  notifyAiTypingActivity,
} from '../utils/aiTypingActivity';
import { copyTextToClipboard } from '../utils/clipboard';
import {
  createHeadingSlugger,
  decodeFileUrlToPosixPath,
  isMarkdownFilePath,
  isRelativeMarkdownLink,
  isSafeLocalFileUrl,
  resolveRelativeMarkdownLink,
  resolveWikilinkTarget,
  slugifyHeading,
  type HeadingSlugger,
} from '../utils/markdownLink';
import { type OutlineHeadingItem } from '../utils/outlineParser';
import { OutlineToc } from './OutlineToc';
import { OverlayScrollbar } from './OverlayScrollbar';
import { SparklesAiIcon } from './ChromeIcons';
import {
  InPageFindBar,
  findRawUtf16Matches,
} from './InPageFindBar';
import {
  consumeModeSwitchViewportAnchor,
  formatSurgicalPatchError,
  markViewportPaneInteracted,
  peekModeSwitchViewportAnchor,
  registerActiveViewportSampler,
  useVaultStore,
  type ModeSwitchViewportAnchor,
} from '../stores/vaultStore';
import {
  formatAgentModelPillLabel,
  useAgentStore,
} from '../stores/agentStore';
import { useAppMetaStore } from '../stores/appMetaStore';
import type {
  BlockDiffItem,
  ContextChip,
  HtmlBlockSlice,
  SurgicalPatchRequest,
  TreeNode,
} from '../types';

const LazyBlockEditor = React.lazy(() => import('./BlockEditor'));
const LazyHtmlBlockElement = React.lazy(
  () => import('../html_blocks/HtmlBlockElement')
);

export interface ReadingSurfaceProps {
  onOpenAiSidebar: () => void;
  surfaceMode?: 'read' | 'edit';
  beforeModeChangeRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  previewDebounceMs?: number;
}

type DiffItemWithLines = BlockDiffItem & {
  newStartLine?: number;
  newEndLine?: number;
};

interface ActiveBlockDiffEntry {
  key: string;
  turnId: string;
  filePath: string;
  arrayIndex: number;
  diff: DiffItemWithLines;
}

interface ToastState {
  message: string;
  tone: 'info' | 'error';
}

type SpotlightTarget =
  | {
      id: string;
      kind: 'prose';
      proseKey: string;
      segStartLine: number;
      bkStart: number;
      bkEnd: number;
      label: string;
    }
  | {
      id: string;
      kind: 'html';
      blockId: string;
      startLine: number;
      endLine: number;
      label: string;
    };

interface MarginDotState {
  blockEl: HTMLElement;
  proseEl: HTMLElement | null;
  top: number;
  left: number;
}

interface TextSelPillState {
  text: string;
  startLine?: number;
  endLine?: number;
  top: number;
  left: number;
  anchorBottom: number;
}

const HTML_BLOCK_EXCERPT_LIMIT = 8000;

function formatHtmlBlockExcerpt(rawHtml: string): string {
  if (rawHtml.length <= HTML_BLOCK_EXCERPT_LIMIT) {
    return rawHtml;
  }
  return `${rawHtml.slice(0, HTML_BLOCK_EXCERPT_LIMIT)}\n<!-- ... truncated ... -->`;
}

interface SpotlightBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

type PendingEditTarget = {
  kind: 'prose';
  proseKey: string;
  segStartLine: number;
  bkStart: number;
  bkEnd: number;
  clickCoords: { x: number; y: number };
};

interface EditingBlockState {
  kind: 'prose';
  proseKey: string;
  chunkKey: string | null;
  segStartLine: number;
  bkStart: number;
  bkEnd: number;
  blockEl: HTMLElement | null;
  portalHost: HTMLElement | null;
  range: BlockByteRange;
  blockKind: BlockVisualKind;
  minHeight: number;
  clickCoords?: { x: number; y: number } | null;
}

const S1_QUICK_PROMPTS = ['精简表达', '转成要点', '润色清晰'] as const;

interface SpotlightCapsuleProps {
  top: number;
  isHiddenForResize: boolean;
  headerTitle: string;
  attachedQuote: string;
  capsuleTurnId: string | null;
  isCapsuleTurnStreaming: boolean;
  focusSeq: number;
  resetSeq: number;
  onClose: () => void;
  onOpenInFullPanel: () => void;
  onSubmitPrompt: (rawPrompt: string) => boolean;
}

const SpotlightCapsule = React.memo(function SpotlightCapsule({
  top,
  isHiddenForResize,
  headerTitle,
  attachedQuote,
  capsuleTurnId,
  isCapsuleTurnStreaming,
  focusSeq,
  resetSeq,
  onClose,
  onOpenInFullPanel,
  onSubmitPrompt,
}: SpotlightCapsuleProps) {
  const [capsuleInput, setCapsuleInput] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const isStreaming = useAgentStore((s) => s.isStreaming);
  const cancelActiveTurn = useAgentStore((s) => s.cancelActiveTurn);
  const lastError = useAgentStore((s) => s.lastError);

  const activeAgentBadge = useAgentStore((s) => {
    const providerInfo = s.providers.find((p) => p.id === s.activeProvider);
    const modelId = s.modelByProvider[s.activeProvider] ?? null;
    return formatAgentModelPillLabel(providerInfo, modelId);
  });

  const scopedLastError = useMemo(() => {
    if (!lastError) return null;
    const errorTurnId = (lastError as { turnId?: string }).turnId;
    if (!errorTurnId || errorTurnId === capsuleTurnId) {
      return lastError;
    }
    return null;
  }, [lastError, capsuleTurnId]);

  const capsuleMsg = useAgentStore((s) => {
    if (!capsuleTurnId) return null;
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const m = s.messages[i];
      if (m.role === 'assistant' && m.turnId === capsuleTurnId) {
        return m;
      }
    }
    return null;
  });

  const turnDiffs = useAgentStore((s) =>
    capsuleTurnId ? s.turnDiffsByTurnId[capsuleTurnId] : undefined
  );

  const diffBlockCount = useMemo(() => {
    if (!turnDiffs || turnDiffs.length === 0) return 0;
    return turnDiffs.reduce((sum, fd) => sum + (fd.diffs?.length ?? 0), 0);
  }, [turnDiffs]);

  // Focus the Scheme 1 capsule input whenever opened/re-targeted
  useEffect(() => {
    const rafId = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [focusSeq]);

  // Clear local draft when re-targeted or externally dispatched
  useEffect(() => {
    setCapsuleInput('');
  }, [resetSeq]);

  useEffect(() => {
    return () => {
      clearAiTypingActivity();
    };
  }, []);

  const handleSubmit = (rawPrompt: string) => {
    clearAiTypingActivity();
    if (onSubmitPrompt(rawPrompt)) {
      setCapsuleInput('');
    }
  };

  const hasCapsuleFeedback = isCapsuleTurnStreaming || Boolean(capsuleMsg);

  let capsuleStreamPreviewText = '';
  let capsuleStreamTone: 'normal' | 'thinking' | 'error' | 'muted' = 'normal';
  let capsuleFooterStatus = '本轮回复已完成';

  if (hasCapsuleFeedback) {
    const rawDisplayContent = capsuleMsg?.displayContent ?? '';
    const trimmedDisplayContent = rawDisplayContent.trim();
    const trimmedThinking = (capsuleMsg?.thinking ?? '').trim();
    const turnStatus = capsuleMsg?.turnStatus;
    const toolCalls = capsuleMsg?.toolCalls ?? [];
    const runningToolCalls = toolCalls.filter((tc) => !tc.done);
    const failedToolCalls = toolCalls.filter((tc) => tc.done && !tc.ok);

    if (isCapsuleTurnStreaming) {
      const latestRunningTool =
        runningToolCalls.length > 0
          ? runningToolCalls[runningToolCalls.length - 1]
          : null;
      const runningToolName = latestRunningTool?.toolName?.trim() ?? '';
      capsuleFooterStatus = latestRunningTool ? '执行工具中…' : '生成中…';
      if (trimmedDisplayContent) {
        capsuleStreamPreviewText = rawDisplayContent;
        capsuleStreamTone = 'normal';
      } else if (latestRunningTool) {
        capsuleStreamPreviewText = runningToolName
          ? `正在执行工具…（${runningToolName}）`
          : '正在执行工具…';
        capsuleStreamTone = 'thinking';
      } else {
        capsuleStreamPreviewText = trimmedThinking
          ? `正在思考…\n${trimmedThinking}`
          : '正在思考…';
        capsuleStreamTone = 'thinking';
      }
    } else if (
      turnStatus === 'error' ||
      (failedToolCalls.length > 0 &&
        diffBlockCount === 0 &&
        !trimmedDisplayContent)
    ) {
      const failedSummary = failedToolCalls
        .map((tc) => tc.summary?.trim() || `${tc.toolName} 执行失败`)
        .filter(Boolean)
        .join('；');
      const reason =
        scopedLastError?.message?.trim() ||
        failedSummary ||
        trimmedDisplayContent ||
        '未知错误';
      capsuleStreamPreviewText = reason.startsWith('执行未完成')
        ? reason
        : `执行未完成：${reason}`;
      capsuleStreamTone = 'error';
      capsuleFooterStatus = '本轮未能完成';
    } else if (turnStatus === 'cancelled') {
      capsuleStreamPreviewText = '已停止本轮生成';
      capsuleStreamTone = 'muted';
      capsuleFooterStatus = '已停止';
    } else if (diffBlockCount > 0) {
      capsuleStreamPreviewText =
        trimmedDisplayContent
          ? rawDisplayContent
          : `已修改 ${diffBlockCount} 处内容，可在正文中审阅或撤回`;
      capsuleStreamTone = 'normal';
      capsuleFooterStatus = '已完成修订';
    } else if (trimmedDisplayContent) {
      capsuleStreamPreviewText = rawDisplayContent;
      capsuleStreamTone = 'normal';
      capsuleFooterStatus = '本轮回复已完成';
    } else {
      capsuleStreamPreviewText = '本轮未产生回复或文档修改';
      capsuleStreamTone = 'muted';
      capsuleFooterStatus = '未产生变更';
    }
  }

  return (
    <div
      className={`beread-s1-capsule${isHiddenForResize ? ' is-hidden-for-resize' : ''}`}
      style={{ top: `${top}px` }}
      role="dialog"
      aria-label="行内 AI 指令胶囊"
      aria-hidden={isHiddenForResize || undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="beread-s1-capsule-header">
        <span className="beread-s1-capsule-header-left">
          <span className="beread-s1-capsule-dot" aria-hidden="true" />
          <span className="beread-s1-capsule-title">{headerTitle}</span>
        </span>
        <span className="beread-s1-capsule-header-right">
          <span className="beread-s1-capsule-agent-badge">
            {activeAgentBadge}
          </span>
          <button
            type="button"
            className="beread-s1-capsule-close"
            aria-label="关闭"
            onClick={() => {
              clearAiTypingActivity();
              onClose();
            }}
          >
            ×
          </button>
        </span>
      </div>

      {attachedQuote && (
        <div className="beread-s1-capsule-quote">{attachedQuote}</div>
      )}

      <div className="beread-s1-capsule-input-row">
        <input
          ref={inputRef}
          type="text"
          className="beread-s1-capsule-input"
          value={capsuleInput}
          placeholder="对已圈选的内容说点什么…"
          disabled={isStreaming}
          onChange={(e) => {
            notifyAiTypingActivity();
            setCapsuleInput(e.target.value);
          }}
          onCompositionStart={() => {
            notifyAiTypingActivity();
          }}
          onCompositionUpdate={() => {
            notifyAiTypingActivity();
          }}
          onBlur={() => {
            clearAiTypingActivity();
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              clearAiTypingActivity();
              onClose();
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleSubmit(capsuleInput);
            }
          }}
        />
        <button
          type="button"
          className="beread-s1-capsule-send"
          disabled={isStreaming || !capsuleInput.trim()}
          onClick={() => handleSubmit(capsuleInput)}
        >
          发送
        </button>
      </div>

      <div className="beread-s1-capsule-chips">
        {S1_QUICK_PROMPTS.map((chipPrompt) => (
          <button
            key={chipPrompt}
            type="button"
            className="beread-s1-capsule-chip"
            disabled={isStreaming}
            onClick={() => handleSubmit(chipPrompt)}
          >
            {chipPrompt}
          </button>
        ))}
      </div>

      {hasCapsuleFeedback && (
        <div className="beread-s1-capsule-stream">
          <div
            className={`beread-s1-capsule-stream-preview${
              capsuleStreamTone === 'thinking'
                ? ' is-thinking'
                : capsuleStreamTone === 'error'
                  ? ' is-error'
                  : capsuleStreamTone === 'muted'
                    ? ' is-muted'
                    : ''
            }`}
          >
            {capsuleStreamPreviewText}
          </div>
          <div className="beread-s1-capsule-stream-footer">
            <span
              className={`beread-s1-capsule-stream-status${capsuleStreamTone === 'error' ? ' is-error' : ''}`}
            >
              {isCapsuleTurnStreaming && (
                <span
                  className="beread-s1-capsule-stream-dot"
                  aria-hidden="true"
                />
              )}
              <span>{capsuleFooterStatus}</span>
            </span>
            <span className="beread-s1-capsule-stream-actions">
              {isCapsuleTurnStreaming && (
                <button
                  type="button"
                  className="beread-s1-capsule-stream-btn is-stop"
                  onClick={() => {
                    void cancelActiveTurn();
                  }}
                >
                  停止
                </button>
              )}
              <button
                type="button"
                className="beread-s1-capsule-stream-btn"
                onClick={() => {
                  onOpenInFullPanel();
                }}
              >
                在完整面板查看
              </button>
            </span>
          </div>
        </div>
      )}
    </div>
  );
});

type RenderedProsePart =
  | {
      kind: 'prose';
      key: string;
      proseKey: string;
      segStartLine: number;
      blockCount: number;
      isFirstChunk: boolean;
      isLastChunk: boolean;
      html: string;
    }
  | {
      kind: 'modified-prose';
      key: string;
      proseKey: string;
      segStartLine: number;
      html: string;
      diffEntry: ActiveBlockDiffEntry;
    }
  | {
      kind: 'removed';
      key: string;
      diffEntry: ActiveBlockDiffEntry;
    };

type RenderedItem =
  | {
      kind: 'prose-chunk';
      key: string;
      proseKey: string;
      segStartLine: number;
      chunkIndex: number;
      isFirstChunk: boolean;
      isLastChunk: boolean;
      blockCount: number;
      html: string;
    }
  | {
      kind: 'prose-split';
      key: string;
      blockCount: number;
      parts: RenderedProsePart[];
    }
  | {
      kind: 'html';
      key: string;
      slice: HtmlBlockSlice;
      matchingDiff?: ActiveBlockDiffEntry;
    };

interface ProseSourceSlice {
  content: string;
  startLineOffset: number;
}

type PendingRenderTask =
  | {
      kind: 'prose-slices-remaining';
      segStartLine: number;
      slices: ProseSourceSlice[];
      references?: MarkdownReferenceMap;
      refDefsHash: string;
      footnotes?: MarkdownFootnoteMap;
      footnoteDefsHash: string;
      nextSliceIndex: number;
      hasEmittedChunk: boolean;
    }
  | {
      kind: 'prose-unparsed';
      segStartLine: number;
      content: string;
    }
  | {
      kind: 'prose-split';
      segIdx: number;
      segStartByte: number;
      segEndByte: number;
      segContent: string;
      segDiffs: ActiveBlockDiffEntry[];
    }
  | {
      kind: 'html';
      slice: HtmlBlockSlice;
      matchingDiff?: ActiveBlockDiffEntry;
    };

interface DocumentRenderPlan {
  initialItems: RenderedItem[];
  pendingTasks: PendingRenderTask[];
  trailingRemoved: ActiveBlockDiffEntry[];
  initialKeyCounts: ReadonlyMap<string, number>;
  initialHeadingSlugger: HeadingSlugger;
}

const PROSE_BLOCKS_PER_CHUNK = 25;
const INITIAL_SYNC_BLOCK_BUDGET = 60;
const BATCH_TIME_BUDGET_MS = 8;
const MAX_HTML_BLOCKS_PER_BATCH = 8;
const HLJS_SLICE_BUDGET_MS = 6;
const HTML_BLOCK_WEIGHT = 4;
const DIFF_SPLIT_WEIGHT = 8;
const ESTIMATED_PX_PER_PROSE_BLOCK = 36;
const PROSE_RENDER_CACHE_MAX = 400;
const DOC_PARSE_CACHE_MAX = 8;
const MIN_CONTENT_CUT_BLOCKS = 12;
const HEADING_CUT_MIN_BLOCKS = 6;

class LruCache<K, V> {
  private readonly maxSize: number;
  private readonly map = new Map<K, V>();

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }
}

function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}_${input.length}`;
}

function quickLineHash(line: string): number {
  let h = 0x811c9dc5;
  const len = Math.min(line.length, 96);
  for (let i = 0; i < len; i++) {
    h ^= line.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function allocateStableKey(keyCounts: Map<string, number>, base: string): string {
  const count = keyCounts.get(base) ?? 0;
  keyCounts.set(base, count + 1);
  return `${base}-${count}`;
}

function getRenderedItemBlockWeight(item: RenderedItem): number {
  if (item.kind === 'prose-chunk') return item.blockCount;
  if (item.kind === 'html') return HTML_BLOCK_WEIGHT;
  return item.blockCount;
}

interface CachedProseSlice {
  chunks: readonly ProseChunkDescriptor[];
  headingTexts: readonly string[];
  headingIds: readonly string[];
}

const proseRenderCache = new LruCache<string, CachedProseSlice>(
  PROSE_RENDER_CACHE_MAX
);

const documentSegmentsCache = new LruCache<
  string,
  { content: string; segments: DetectedDocumentSegment[] }
>(DOC_PARSE_CACHE_MAX);

const documentLineByteIndexCache = new LruCache<
  string,
  { content: string; index: LineByteIndex }
>(DOC_PARSE_CACHE_MAX);

const vaultTreeScopeIdMap = new WeakMap<TreeNode[], number>();
let nextVaultTreeScopeId = 1;

function getVaultTreeScopeId(tree: TreeNode[]): string {
  let id = vaultTreeScopeIdMap.get(tree);
  if (id === undefined) {
    id = nextVaultTreeScopeId++;
    vaultTreeScopeIdMap.set(tree, id);
  }
  return String(id);
}

const EMBED_FRONTMATTER_RE =
  /^(?:\uFEFF)?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
const MAX_EMBED_BLOCKS = 10;
const MAX_EMBED_CHARS = 1600;

function stripLeadingFrontmatterForEmbed(raw: string): string {
  return raw.replace(EMBED_FRONTMATTER_RE, '');
}

function capEmbedMarkdownExcerpt(
  markdown: string,
  maxBlocks = MAX_EMBED_BLOCKS,
  maxChars = MAX_EMBED_CHARS
): { markdown: string; truncated: boolean } {
  const normalized = markdown.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return { markdown: '', truncated: false };

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence: { char: string; len: number } | null = null;

  const flush = () => {
    if (current.length > 0) {
      const joined = current.join('\n').trimEnd();
      if (joined.trim().length > 0) {
        blocks.push(joined);
      }
      current = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = { char: marker[0], len: marker.length };
      } else if (
        marker[0] === inFence.char &&
        marker.length >= inFence.len &&
        /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.test(line)
      ) {
        inFence = null;
      }
      current.push(line);
      continue;
    }

    if (!inFence && line.trim().length === 0) {
      flush();
      continue;
    }

    current.push(line);
  }
  flush();

  const kept: string[] = [];
  let totalChars = 0;
  let truncated = false;

  for (let i = 0; i < blocks.length; i++) {
    if (kept.length >= maxBlocks) {
      truncated = true;
      break;
    }
    const block = blocks[i];
    const sepLen = kept.length > 0 ? 2 : 0;
    if (totalChars + sepLen + block.length <= maxChars) {
      kept.push(block);
      totalChars += sepLen + block.length;
      continue;
    }

    truncated = true;
    if (kept.length === 0) {
      const firstFence = block.match(/^[ ]{0,3}(`{3,}|~{3,})/);
      if (firstFence) {
        const fenceMarker = firstFence[1];
        const blockLines = block.split('\n');
        const truncatedLines: string[] = [blockLines[0]];
        let acc = blockLines[0].length + fenceMarker.length + 2;
        for (let l = 1; l < blockLines.length; l++) {
          const nextLine = blockLines[l];
          if (acc + nextLine.length + 1 > maxChars) break;
          truncatedLines.push(nextLine);
          acc += nextLine.length + 1;
        }
        if (
          truncatedLines[truncatedLines.length - 1]?.trim() !== fenceMarker
        ) {
          truncatedLines.push(fenceMarker);
        }
        kept.push(truncatedLines.join('\n'));
      } else {
        kept.push(`${block.slice(0, maxChars).trimEnd()}…`);
      }
    }
    break;
  }

  return { markdown: kept.join('\n\n'), truncated };
}

function extractEmbedMarkdownExcerpt(
  rawContent: string,
  embedHeading: string
): {
  markdown: string;
  fullMarkdown: string;
  truncated: boolean;
  missingHeading: boolean;
} {
  const stripped = stripLeadingFrontmatterForEmbed(rawContent);
  const trimmedHeading = embedHeading.trim();
  if (trimmedHeading) {
    const section = sliceEmbedHeadingSection(stripped, trimmedHeading);
    if (section === null) {
      return {
        markdown: '',
        fullMarkdown: '',
        truncated: false,
        missingHeading: true,
      };
    }
    const capped = capEmbedMarkdownExcerpt(section);
    return {
      markdown: capped.markdown,
      fullMarkdown: section.replace(/\r\n?/g, '\n').trim(),
      truncated: capped.truncated,
      missingHeading: false,
    };
  }
  const capped = capEmbedMarkdownExcerpt(stripped);
  return {
    markdown: capped.markdown,
    fullMarkdown: stripped.replace(/\r\n?/g, '\n').trim(),
    truncated: capped.truncated,
    missingHeading: false,
  };
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const LIST_ITEM_START_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/;
const LINK_REF_DEF_LINE_RE = /^ {0,3}\[(?!\^)[^\]\n]+\]:/;

function parseFenceOpenLine(
  lineText: string
): { char: '`' | '~'; length: number } | null {
  const match = lineText.match(FENCE_OPEN_RE);
  if (!match) return null;
  const fence = match[1];
  const char = fence[0] as '`' | '~';
  if (char === '`' && match[2].includes('`')) return null;
  return { char, length: fence.length };
}

function isFenceCloseLine(
  lineText: string,
  char: '`' | '~',
  minLen: number
): boolean {
  const match = lineText.match(FENCE_CLOSE_RE);
  if (!match) return false;
  return match[1][0] === char && match[1].length >= minLen;
}

interface ScannedLine {
  startChar: number;
  contentEndChar: number;
  text: string;
  isBlank: boolean;
}

function scanMarkdownLines(source: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let pos = 0;
  const len = source.length;
  while (pos < len) {
    const nlIdx = source.indexOf('\n', pos);
    if (nlIdx === -1) {
      const contentEndChar =
        len > pos && source.charCodeAt(len - 1) === 13 ? len - 1 : len;
      const text = source.slice(pos, contentEndChar);
      lines.push({
        startChar: pos,
        contentEndChar,
        text,
        isBlank: text.trim().length === 0,
      });
      break;
    }
    const contentEndChar =
      nlIdx > pos && source.charCodeAt(nlIdx - 1) === 13 ? nlIdx - 1 : nlIdx;
    const text = source.slice(pos, contentEndChar);
    lines.push({
      startChar: pos,
      contentEndChar,
      text,
      isBlank: text.trim().length === 0,
    });
    pos = nlIdx + 1;
  }
  return lines;
}

/**
 * Splits a Markdown prose segment along safe top-level blank-line boundaries
 * (outside fenced code blocks, indented continuations, and loose lists) using
 * heading and content-defined anchors so edits in one section keep downstream
 * slice boundaries and cache entries intact. When candidate link reference
 * definitions exist outside fences, validates and extracts them via markdown-it's
 * block parser to preserve exact CommonMark validity and first-definition-wins
 * precedence across slices.
 */
function analyzeAndSliceMarkdownSegment(markdown: string): {
  references?: MarkdownReferenceMap;
  refDefsHash: string;
  footnotes?: MarkdownFootnoteMap;
  footnoteDefsHash: string;
  slices: ProseSourceSlice[];
} {
  if (!markdown || markdown.trim().length === 0) {
    return {
      references: undefined,
      refDefsHash: '',
      footnotes: undefined,
      footnoteDefsHash: '',
      slices: [],
    };
  }

  const lines = scanMarkdownLines(markdown);
  const lineCount = lines.length;
  let hasRefDefCandidate = false;

  const slices: ProseSourceSlice[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;
  let sliceStartLine = -1;
  let lastNonBlankLine = -1;
  let blocksInSlice = 0;
  let currentBlockIsList = false;
  let i = 0;

  while (i < lineCount) {
    const line = lines[i];

    if (fence) {
      if (sliceStartLine === -1) {
        sliceStartLine = i;
      }
      lastNonBlankLine = i;
      if (isFenceCloseLine(line.text, fence.char, fence.length)) {
        fence = null;
      }
      i++;
      continue;
    }

    if (line.isBlank) {
      let nextIdx = i + 1;
      while (nextIdx < lineCount && lines[nextIdx].isBlank) {
        nextIdx++;
      }

      if (sliceStartLine !== -1 && nextIdx < lineCount) {
        const nextText = lines[nextIdx].text;
        const nextHasIndent =
          nextText.length > 0 &&
          (nextText.charCodeAt(0) === 32 || nextText.charCodeAt(0) === 9);
        const continuesLooseList =
          currentBlockIsList && LIST_ITEM_START_RE.test(nextText);

        if (!nextHasIndent && !continuesLooseList) {
          blocksInSlice++;
          const nextIsHeading = ATX_HEADING_RE.test(nextText);
          const shouldCut =
            blocksInSlice >= PROSE_BLOCKS_PER_CHUNK ||
            (nextIsHeading && blocksInSlice >= HEADING_CUT_MIN_BLOCKS) ||
            (blocksInSlice >= MIN_CONTENT_CUT_BLOCKS &&
              (quickLineHash(nextText) & 0x7) === 0);

          if (shouldCut) {
            slices.push({
              content: markdown.slice(
                lines[sliceStartLine].startChar,
                lines[lastNonBlankLine].contentEndChar
              ),
              startLineOffset: sliceStartLine,
            });
            sliceStartLine = -1;
            lastNonBlankLine = -1;
            blocksInSlice = 0;
            currentBlockIsList = false;
          } else {
            currentBlockIsList = false;
          }
        }
      }

      i = nextIdx;
      continue;
    }

    if (sliceStartLine === -1) {
      sliceStartLine = i;
    }
    lastNonBlankLine = i;

    const syntaxText =
      i === 0 && line.text.charCodeAt(0) === 0xfeff
        ? line.text.slice(1)
        : line.text;

    if (!hasRefDefCandidate && LINK_REF_DEF_LINE_RE.test(syntaxText)) {
      hasRefDefCandidate = true;
    }

    const openedFence = parseFenceOpenLine(syntaxText);
    if (openedFence) {
      fence = openedFence;
      currentBlockIsList = false;
      i++;
      continue;
    }

    if (LIST_ITEM_START_RE.test(syntaxText)) {
      currentBlockIsList = true;
    } else if (
      ATX_HEADING_RE.test(syntaxText) ||
      syntaxText.charCodeAt(0) === 62
    ) {
      currentBlockIsList = false;
    }

    i++;
  }

  if (sliceStartLine !== -1 && lastNonBlankLine >= sliceStartLine) {
    slices.push({
      content: markdown.slice(
        lines[sliceStartLine].startChar,
        lines[lastNonBlankLine].contentEndChar
      ),
      startLineOffset: sliceStartLine,
    });
  }

  const references = hasRefDefCandidate
    ? extractMarkdownReferences(markdown, { stripFrontmatter: false })
    : undefined;
  const refDefsHash = references ? hashString(JSON.stringify(references)) : '';
  const footnotes = markdown.includes('[^')
    ? extractMarkdownFootnotes(markdown, { stripFrontmatter: false })
    : undefined;
  const footnoteDefsHash = footnotes ? hashString(JSON.stringify(footnotes)) : '';
  return { references, refDefsHash, footnotes, footnoteDefsHash, slices };
}

function renderProseSourceSliceCached(
  sliceContent: string,
  resolveAssetUrl: (rawSrc: string) => string,
  assetScope: string,
  options: {
    deferCodeHighlight: boolean;
    stripFrontmatter: boolean;
    maxBlocksPerChunk: number;
    references?: MarkdownReferenceMap;
    refDefsHash?: string;
    footnotes?: MarkdownFootnoteMap;
    footnoteDefsHash?: string;
    resolveWikilinkAsset?: (rawTarget: string) => string;
    isNoteResolved?: (target: string) => boolean;
    wikilinkScope?: string;
    headingSlugger?: (rawText: string) => string;
  }
): readonly ProseChunkDescriptor[] {
  const needsRefDefs = Boolean(
    options.references && sliceContent.includes('[')
  );
  const refKey = needsRefDefs
    ? (options.refDefsHash ?? hashString(JSON.stringify(options.references)))
    : '';
  const needsFootnotes = Boolean(
    options.footnotes && sliceContent.includes('[^')
  );
  const fnKey = needsFootnotes
    ? (options.footnoteDefsHash ?? hashString(JSON.stringify(options.footnotes)))
    : '';
  const hasWikilink = sliceContent.includes('[[');
  const hasAssetRef =
    hasWikilink ||
    sliceContent.includes('![') ||
    /<img\b/i.test(sliceContent);
  const scope = hasAssetRef
    ? hasWikilink && options.wikilinkScope
      ? `${assetScope}\0wl=${options.wikilinkScope}`
      : assetScope
    : '';
  const cacheKey = `p|d=${options.deferCodeHighlight ? 1 : 0}|s=${options.stripFrontmatter ? 1 : 0}|m=${options.maxBlocksPerChunk}|a=${scope}|r=${refKey}|f=${fnKey}\0${sliceContent}`;
  const cached = proseRenderCache.get(cacheKey);
  if (cached) {
    if (cached.headingTexts.length === 0 || !options.headingSlugger) {
      return cached.chunks;
    }
    const expectedIds = cached.headingTexts.map((text) =>
      options.headingSlugger!(text)
    );
    let allMatch = expectedIds.length === cached.headingIds.length;
    if (allMatch) {
      for (let i = 0; i < expectedIds.length; i++) {
        if (expectedIds[i] !== cached.headingIds[i]) {
          allMatch = false;
          break;
        }
      }
    }
    if (allMatch) {
      return cached.chunks;
    }
    let replayIdx = 0;
    const replaySlugger = (rawText: string): string => {
      if (replayIdx < expectedIds.length) {
        return expectedIds[replayIdx++];
      }
      return options.headingSlugger!(rawText);
    };
    const replayedRenderer = createMarkdownProseChunkRenderer(
      sliceContent,
      {
        resolveAssetUrl,
        resolveWikilinkAsset: options.resolveWikilinkAsset,
        isNoteResolved: options.isNoteResolved,
        headingSlugger: replaySlugger,
        stripFrontmatter: options.stripFrontmatter,
        deferCodeHighlight: options.deferCodeHighlight,
        initialReferences: needsRefDefs ? options.references : undefined,
        initialFootnotes: needsFootnotes ? options.footnotes : undefined,
      },
      { maxBlocksPerChunk: options.maxBlocksPerChunk }
    );
    const replayedChunks: ProseChunkDescriptor[] = [];
    for (let i = 0; i < replayedRenderer.chunkCount; i++) {
      const desc = replayedRenderer.renderChunk(i);
      if (desc.html.trim()) {
        replayedChunks.push(desc);
      }
    }
    return replayedChunks;
  }

  const headingTexts: string[] = [];
  const headingIds: string[] = [];
  const baseSlugger = options.headingSlugger ?? createHeadingSlugger();
  const recordingSlugger = (rawText: string): string => {
    const id = baseSlugger(rawText);
    headingTexts.push(rawText);
    headingIds.push(id);
    return id;
  };

  const chunkRenderer = createMarkdownProseChunkRenderer(
    sliceContent,
    {
      resolveAssetUrl,
      resolveWikilinkAsset: options.resolveWikilinkAsset,
      isNoteResolved: options.isNoteResolved,
      headingSlugger: recordingSlugger,
      stripFrontmatter: options.stripFrontmatter,
      deferCodeHighlight: options.deferCodeHighlight,
      initialReferences: needsRefDefs ? options.references : undefined,
    },
    { maxBlocksPerChunk: options.maxBlocksPerChunk }
  );

  const chunks: ProseChunkDescriptor[] = [];
  for (let i = 0; i < chunkRenderer.chunkCount; i++) {
    const desc = chunkRenderer.renderChunk(i);
    if (desc.html.trim()) {
      chunks.push(desc);
    }
  }

  proseRenderCache.set(cacheKey, { chunks, headingTexts, headingIds });
  return chunks;
}

interface BatchScheduler {
  schedule: (cb: () => void) => void;
  cancel: () => void;
}

function createBatchScheduler(): BatchScheduler {
  const hasRaf =
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function';
  let rafId: number | null = null;
  let timerId: number | null = null;
  let pending: (() => void) | null = null;
  let cancelled = false;

  const channel =
    typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
  if (channel) {
    channel.port1.onmessage = () => {
      if (cancelled) return;
      const fn = pending;
      pending = null;
      fn?.();
    };
  }

  const enqueueMacrotask = (cb: () => void) => {
    if (cancelled) return;
    if (channel) {
      pending = cb;
      channel.port2.postMessage(null);
      return;
    }
    timerId = window.setTimeout(() => {
      timerId = null;
      if (!cancelled) {
        cb();
      }
    }, 0);
  };

  return {
    schedule(cb: () => void) {
      if (cancelled) return;
      if (rafId !== null && hasRaf) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (hasRaf) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          if (!cancelled) {
            enqueueMacrotask(cb);
          }
        });
      } else {
        enqueueMacrotask(cb);
      }
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      pending = null;
      if (rafId !== null && hasRaf) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (channel) {
        channel.port1.onmessage = null;
        channel.port1.close();
        channel.port2.close();
      }
    },
  };
}

const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true }); // keep a leading BOM byte-exact

function appendChunkedUnchangedProseParts(
  rawText: string,
  baseStartLine: number,
  segReferences: MarkdownReferenceMap | undefined,
  segRefDefsHash: string,
  resolveAssetUrl: (rawSrc: string) => string,
  resolveWikilinkAsset: (rawTarget: string) => string,
  isNoteResolved: (target: string) => boolean,
  assetScope: string,
  wikilinkScope: string,
  headingSlugger: HeadingSlugger,
  keyCounts: Map<string, number>,
  parts: RenderedProsePart[]
): number {
  if (!rawText || rawText.trim().length === 0) {
    return 0;
  }

  let totalBlocks = 0;
  const produced: Array<Extract<RenderedProsePart, { kind: 'prose' }>> = [];
  const { references: localRefs, refDefsHash: localRefDefsHash, slices } =
    analyzeAndSliceMarkdownSegment(rawText);
  const effectiveReferences = segReferences ?? localRefs;
  const effectiveRefDefsHash = segReferences
    ? segRefDefsHash
    : localRefDefsHash;

  for (let sIdx = 0; sIdx < slices.length; sIdx++) {
    const slice = slices[sIdx];
    const chunks = renderProseSourceSliceCached(
      slice.content,
      resolveAssetUrl,
      assetScope,
      {
        deferCodeHighlight: true,
        stripFrontmatter: false,
        maxBlocksPerChunk: PROSE_BLOCKS_PER_CHUNK,
        references: effectiveReferences,
        refDefsHash: effectiveRefDefsHash,
        resolveWikilinkAsset,
        isNoteResolved,
        wikilinkScope,
        headingSlugger,
      }
    );
    const sliceStartLine = baseStartLine + slice.startLineOffset;
    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const chunk = chunks[cIdx];
      const keyBase =
        chunks.length === 1
          ? `pc-${hashString(slice.content)}`
          : `pc-${hashString(chunk.html)}`;
      const chunkKey = allocateStableKey(keyCounts, keyBase);
      produced.push({
        kind: 'prose',
        key: chunkKey,
        proseKey: chunkKey,
        segStartLine: sliceStartLine,
        blockCount: chunk.blockCount,
        isFirstChunk: false,
        isLastChunk: false,
        html: chunk.html,
      });
      totalBlocks += chunk.blockCount;
    }
  }

  if (produced.length > 0) {
    produced[0].isFirstChunk = true;
    produced[produced.length - 1].isLastChunk = true;
    for (let i = 0; i < produced.length; i++) {
      parts.push(produced[i]);
    }
  }

  return totalBlocks;
}

function trimTrailingNewlineBytes(
  bytes: Uint8Array,
  startByte: number,
  endByte: number
): number {
  let end = Math.min(endByte, bytes.length);
  while (
    end > startByte &&
    (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)
  ) {
    end -= 1;
  }
  return end;
}

function renderDiffSplitParts(
  segIdx: number,
  segStartByte: number,
  segEndByte: number,
  segContent: string,
  segDiffs: ActiveBlockDiffEntry[],
  contentBytes: Uint8Array,
  lineByteSpans: ReturnType<typeof computeLineByteSpans>['lines'],
  resolveAssetUrl: (rawSrc: string) => string,
  resolveWikilinkAsset: (rawTarget: string) => string,
  isNoteResolved: (target: string) => boolean,
  assetScope: string,
  wikilinkScope: string,
  headingSlugger: HeadingSlugger,
  keyCounts: Map<string, number>
): { parts: RenderedProsePart[]; blockCount: number } {
  const segReferences = extractMarkdownReferences(segContent, {
    stripFrontmatter: false,
  });
  const segRefDefsHash = segReferences
    ? hashString(JSON.stringify(segReferences))
    : '';
  const parts: RenderedProsePart[] = [];
  let cursorByte = segStartByte;
  let totalBlocks = 0;

  segDiffs.forEach((entry, diffIdx) => {
    const { newStartByte, newEndByte, kind } = entry.diff;
    const clampedStart = Math.max(segStartByte, Math.min(newStartByte, segEndByte));
    const clampedEnd = Math.max(clampedStart, Math.min(newEndByte, segEndByte));

    if (clampedStart > cursorByte) {
      const beforeText = utf8Decoder.decode(
        contentBytes.subarray(cursorByte, clampedStart)
      );
      totalBlocks += appendChunkedUnchangedProseParts(
        beforeText,
        findLineNumberForByte(lineByteSpans, cursorByte),
        segReferences,
        segRefDefsHash,
        resolveAssetUrl,
        resolveWikilinkAsset,
        isNoteResolved,
        assetScope,
        wikilinkScope,
        headingSlugger,
        keyCounts,
        parts
      );
    }

    if (kind === 'removed') {
      parts.push({
        kind: 'removed',
        key: `mod-${entry.key}`,
        diffEntry: entry,
      });
      totalBlocks += 1;
    } else {
      const sliceText = utf8Decoder.decode(
        contentBytes.subarray(clampedStart, clampedEnd)
      );
      const sliceHtml = renderMarkdownProse(sliceText, {
        resolveAssetUrl,
        resolveWikilinkAsset,
        isNoteResolved,
        headingSlugger,
        stripFrontmatter: false,
        deferCodeHighlight: true,
        initialReferences:
          segReferences && sliceText.includes('[') ? segReferences : undefined,
      });
      if (sliceHtml.trim()) {
        const partKey = `md-${segIdx}-diff-${diffIdx}`;
        parts.push({
          kind: 'modified-prose',
          key: `mod-${entry.key}`,
          proseKey: partKey,
          segStartLine: findLineNumberForByte(lineByteSpans, clampedStart),
          html: sliceHtml,
          diffEntry: entry,
        });
        totalBlocks += 1;
      }
    }

    cursorByte = Math.max(cursorByte, clampedEnd);
  });

  if (cursorByte < segEndByte) {
    const tailText = utf8Decoder.decode(
      contentBytes.subarray(cursorByte, segEndByte)
    );
    totalBlocks += appendChunkedUnchangedProseParts(
      tailText,
      findLineNumberForByte(lineByteSpans, cursorByte),
      segReferences,
      segRefDefsHash,
      resolveAssetUrl,
      resolveWikilinkAsset,
      isNoteResolved,
      assetScope,
      wikilinkScope,
      headingSlugger,
      keyCounts,
      parts
    );
  }

  return { parts, blockCount: Math.max(DIFF_SPLIT_WEIGHT, totalBlocks) };
}

function normalizePathForDiff(raw: string): string {
  if (!raw) return '';
  let normalized = raw.replace(/\/{2,}/g, '/');
  normalized = normalized.replace(/^(?:\.\/)+/, '');
  while (normalized.includes('/./')) {
    normalized = normalized.replace(/\/\.\//g, '/');
  }
  if (normalized.endsWith('/.')) {
    normalized = normalized.slice(0, -2) || '/';
  }
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function matchesDiffPath(
  diffPath: string,
  diffRelPath: string,
  activeFilePath: string,
  vaultPath: string
): boolean {
  const normActive = normalizePathForDiff(activeFilePath);
  if (!normActive) return false;
  const normDiff = normalizePathForDiff(diffPath);
  const normRel = normalizePathForDiff(diffRelPath);
  if (
    (normDiff && normDiff === normActive) ||
    (normRel && normRel === normActive)
  ) {
    return true;
  }
  // Compare full vault-relative paths only; suffix matching would conflate
  // `note.md` with `sub/note.md`.
  const vault = normalizePathForDiff(vaultPath);
  if (!vault) return false;
  const rel = normRel.replace(/^\/+/, '');
  const activeRel = normActive.replace(/^\/+/, '');
  const joinVault = (v: string, r: string) => (v === '/' ? `/${r}` : `${v}/${r}`);
  return (
    (rel.length > 0 && joinVault(vault, rel) === normActive) ||
    (normDiff.length > 0 && joinVault(vault, activeRel) === normDiff)
  );
}

function isUtf8CharBoundary(bytes: Uint8Array, offset: number): boolean {
  if (!Number.isInteger(offset) || offset < 0 || offset > bytes.length) {
    return false;
  }
  if (offset === 0 || offset === bytes.length) return true;
  return (bytes[offset] & 0xc0) !== 0x80;
}

function isDiffAlignedWithBytes(
  diff: DiffItemWithLines,
  bytes: Uint8Array
): boolean {
  if (
    !Number.isInteger(diff.newStartByte) ||
    !Number.isInteger(diff.newEndByte) ||
    diff.newStartByte < 0 ||
    diff.newEndByte < diff.newStartByte ||
    diff.newEndByte > bytes.length
  ) {
    return false;
  }
  if (
    !isUtf8CharBoundary(bytes, diff.newStartByte) ||
    !isUtf8CharBoundary(bytes, diff.newEndByte)
  ) {
    return false;
  }
  if (diff.kind === 'removed') return true;
  if (diff.newEndByte === diff.newStartByte) return false;
  const sliceText = utf8Decoder.decode(
    bytes.subarray(diff.newStartByte, diff.newEndByte)
  );
  return sliceText.trim() === diff.newText.trim();
}

const readingScrollByPath = new Map<string, number>();

function clampViewportRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function getScrollTopContentInset(scrollEl: HTMLElement): number {
  if (
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function'
  ) {
    return 0;
  }
  const parsed = Number.parseFloat(window.getComputedStyle(scrollEl).paddingTop);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function isNodeInsideContainer(
  node: Node | null,
  container: HTMLElement
): boolean {
  let current: Node | null = node;
  while (current) {
    if (container.contains(current)) return true;
    const root = current.getRootNode();
    if (root instanceof ShadowRoot) {
      current = root.host;
    } else {
      return false;
    }
  }
  return false;
}

function detectBlockVisualKind(blockEl: HTMLElement): BlockVisualKind {
  if (blockEl.classList.contains('beread-table-wrap')) {
    return 'table';
  }
  if (blockEl.classList.contains('beread-code-block')) {
    return 'code';
  }
  switch (blockEl.tagName) {
    case 'H1':
      return 'heading1';
    case 'H2':
      return 'heading2';
    case 'H3':
      return 'heading3';
    case 'H4':
      return 'heading4';
    case 'H5':
      return 'heading5';
    case 'H6':
      return 'heading6';
    case 'PRE':
      return 'code';
    case 'BLOCKQUOTE':
      return blockEl.hasAttribute('data-callout') ? 'callout' : 'blockquote';
    case 'UL':
    case 'OL':
      return 'list';
    case 'TABLE':
      return 'table';
    case 'HR':
      return 'hr';
    default:
      return 'paragraph';
  }
}

function findTopLevelProseBlock(
  targetEl: Element,
  proseEl: HTMLElement
): HTMLElement | null {
  let current: HTMLElement | null =
    targetEl instanceof HTMLElement ? targetEl : targetEl.parentElement;
  while (current && current.parentElement !== proseEl) {
    current = current.parentElement;
  }
  if (
    !current ||
    current.parentElement !== proseEl ||
    !current.hasAttribute('data-bk-start') ||
    !current.hasAttribute('data-bk-end')
  ) {
    return null;
  }
  return current;
}

function findProseBlockTarget(targetEl: Element): {
  proseEl: HTMLElement;
  blockEl: HTMLElement;
  proseKey: string;
  segStartLine: number;
  bkStart: number;
  bkEnd: number;
} | null {
  const proseEl = targetEl.closest('.beread-prose');
  if (!(proseEl instanceof HTMLElement)) return null;

  const blockEl = findTopLevelProseBlock(targetEl, proseEl);
  if (!blockEl) return null;

  const segStartLine = Number(proseEl.dataset.segStartLine);
  const bkStart = Number(blockEl.getAttribute('data-bk-start'));
  const bkEnd = Number(blockEl.getAttribute('data-bk-end'));
  if (
    !Number.isInteger(segStartLine) ||
    !Number.isInteger(bkStart) ||
    !Number.isInteger(bkEnd)
  ) {
    return null;
  }

  return {
    proseEl,
    blockEl,
    proseKey: proseEl.dataset.proseKey ?? '',
    segStartLine,
    bkStart,
    bkEnd,
  };
}

function resolveRangeEndpointNode(
  container: Node,
  offset: number,
  isEnd: boolean
): Node {
  if (container.nodeType === Node.ELEMENT_NODE && container.childNodes.length > 0) {
    const idx = isEnd
      ? Math.max(0, Math.min(container.childNodes.length - 1, offset - 1))
      : Math.max(0, Math.min(container.childNodes.length - 1, offset));
    return container.childNodes[idx] ?? container;
  }
  return container;
}

function resolveElementLineRange(
  node: Node | null,
  liveContent: string,
  lineByteIndex: LineByteIndex
): { startLine: number; endLine: number } | null {
  let current: Node | null = node;
  while (current) {
    if (current instanceof Element) {
      const htmlEl = current.closest('.beread-html-block');
      if (htmlEl instanceof HTMLElement) {
        const startLine = Number(htmlEl.getAttribute('data-start-line'));
        const endLine = Number(htmlEl.getAttribute('data-end-line'));
        if (
          Number.isInteger(startLine) &&
          Number.isInteger(endLine) &&
          startLine >= 1 &&
          endLine >= startLine
        ) {
          return { startLine, endLine };
        }
      }
      const proseHit = findProseBlockTarget(current);
      if (proseHit) {
        const resolved = resolveBlockByteRange(
          liveContent,
          proseHit.segStartLine,
          proseHit.bkStart,
          proseHit.bkEnd,
          { index: lineByteIndex }
        );
        if (resolved) {
          return { startLine: resolved.startLine, endLine: resolved.endLine };
        }
        const fallbackStart = proseHit.segStartLine + proseHit.bkStart;
        const fallbackEnd = Math.max(
          fallbackStart,
          proseHit.segStartLine + proseHit.bkEnd - 1
        );
        return { startLine: fallbackStart, endLine: fallbackEnd };
      }
    }
    const root = current.getRootNode();
    if (root instanceof ShadowRoot) {
      current = root.host;
    } else {
      current = current.parentNode;
    }
  }
  return null;
}

function resolveSelectionLineRange(
  range: Range,
  liveContent: string,
  lineByteIndex: LineByteIndex
): { startLine: number; endLine: number } | null {
  const startNode = resolveRangeEndpointNode(
    range.startContainer,
    range.startOffset,
    false
  );
  const endNode = resolveRangeEndpointNode(
    range.endContainer,
    range.endOffset,
    true
  );
  const startRange = resolveElementLineRange(startNode, liveContent, lineByteIndex);
  const endRange = resolveElementLineRange(endNode, liveContent, lineByteIndex);
  if (startRange && endRange) {
    return {
      startLine: Math.min(startRange.startLine, endRange.startLine),
      endLine: Math.max(startRange.endLine, endRange.endLine),
    };
  }
  if (startRange) return startRange;
  if (endRange) return endRange;
  return resolveElementLineRange(
    range.commonAncestorContainer,
    liveContent,
    lineByteIndex
  );
}

function getFoldableListItemKey(liEl: HTMLElement): string | null {
  const proseEl = liEl.closest('.beread-prose');
  if (!(proseEl instanceof HTMLElement)) return null;
  const blockEl = findTopLevelProseBlock(liEl, proseEl);
  if (!blockEl) return null;
  const proseKey = proseEl.dataset.proseKey ?? '';
  const bkStart = blockEl.getAttribute('data-bk-start') ?? '';
  const foldables = blockEl.querySelectorAll('li.beread-li-foldable');
  for (let i = 0; i < foldables.length; i++) {
    if (foldables[i] === liEl) {
      return `${proseKey}:${bkStart}:${i}`;
    }
  }
  return null;
}

function restoreFoldedListItemsInProse(
  proseEl: HTMLElement,
  foldedSet: ReadonlySet<string>
): void {
  if (foldedSet.size === 0) return;
  const proseKey = proseEl.dataset.proseKey ?? '';
  const children = proseEl.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (!(child instanceof HTMLElement) || !child.hasAttribute('data-bk-start')) {
      continue;
    }
    const bkStart = child.getAttribute('data-bk-start') ?? '';
    const foldables = child.querySelectorAll<HTMLElement>('li.beread-li-foldable');
    for (let j = 0; j < foldables.length; j++) {
      const key = `${proseKey}:${bkStart}:${j}`;
      if (foldedSet.has(key)) {
        foldables[j].setAttribute('data-folded', 'true');
      }
    }
  }
}

function isInFoldableLeftChevronZone(
  foldableLi: HTMLElement,
  clientX: number,
  clientY: number
): boolean {
  const liRect = foldableLi.getBoundingClientRect();
  if (liRect.width === 0 && liRect.height === 0) return false;
  if (
    clientX < liRect.left - 42 ||
    clientX > liRect.left - 18 ||
    clientY < liRect.top - 4 ||
    clientY > liRect.bottom
  ) {
    return false;
  }
  const style = window.getComputedStyle(foldableLi);
  const parsedLh = parseFloat(style.lineHeight);
  const parsedFs = parseFloat(style.fontSize) || 15;
  const lineHeight = Number.isFinite(parsedLh) ? parsedLh : parsedFs * 1.75;
  const firstLineBottom = liRect.top + Math.max(lineHeight + 6, 30);
  return clientY <= firstLineBottom;
}

function findFoldableLiAtPoint(
  articleEl: HTMLElement | null,
  targetEl: Element,
  clientX: number,
  clientY: number
): HTMLElement | null {
  if (!targetEl?.closest?.('ul, ol')) return null;

  const directLi = targetEl.closest('li.beread-li-foldable');
  if (
    directLi instanceof HTMLElement &&
    (isInFoldableLeftChevronZone(directLi, clientX, clientY) ||
      isFoldedBadgeClick(directLi, targetEl, clientX, clientY))
  ) {
    return directLi;
  }

  const searchRoot =
    targetEl.closest('.beread-prose-chunk') ??
    targetEl.closest('.beread-prose') ??
    articleEl;
  if (!searchRoot) return null;

  const candidates = searchRoot.querySelectorAll<HTMLElement>('li.beread-li-foldable');
  let matched: HTMLElement | null = null;
  for (let i = 0; i < candidates.length; i++) {
    const li = candidates[i];
    if (isInFoldableLeftChevronZone(li, clientX, clientY)) {
      matched = li;
    }
  }
  return matched;
}

function isFoldedBadgeClick(
  foldableLi: HTMLElement,
  targetEl: Element,
  clientX: number,
  clientY: number
): boolean {
  if (foldableLi.getAttribute('data-folded') !== 'true') return false;
  if (targetEl.closest('a, input, button, textarea, select')) return false;
  if (targetEl === foldableLi) return true;
  if (targetEl.parentElement === foldableLi && targetEl.tagName === 'P') {
    const liRect = foldableLi.getBoundingClientRect();
    if (clientY < liRect.top || clientY > liRect.bottom) return false;
    const pRect = targetEl.getBoundingClientRect();
    if (clientX < pRect.right - 72) return false;
    const style = window.getComputedStyle(foldableLi);
    const parsedLh = parseFloat(style.lineHeight);
    const parsedFs = parseFloat(style.fontSize) || 15;
    const lineHeight = Number.isFinite(parsedLh) ? parsedLh : parsedFs * 1.75;
    const firstLineBottom = liRect.top + Math.max(lineHeight + 12, 34);
    return clientY <= firstLineBottom;
  }
  return false;
}

const MARQUEE_EXCLUDED_CONTROL_SELECTOR = [
  '.beread-s1-capsule',
  '.beread-text-sel-pill',
  '.beread-ai-mod-gutter',
  '.beread-s1-margin-dot',
  '.beread-spotlight-edge-handle',
  '.beread-edge-resize-badge',
  '.beread-block-editor-host',
  '.beread-block-editor',
  '.beread-table-xbar',
  '.beread-table-xbar-track',
  '.beread-table-xbar-thumb',
  '.beread-code-copy-btn',
  '[data-beread-copy-code]',
  '.beread-callout[data-callout-foldable="true"] > .beread-callout-title',
  '.beread-embed-open-btn',
  'button',
  'input',
  'textarea',
  'select',
  'a',
  'summary',
  'audio',
  'video',
  '[role="button"]',
  '[role="slider"]',
  '[role="scrollbar"]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
].join(', ');

const SHADOW_EXCLUDED_CONTROL_SELECTOR = [
  'a',
  'button',
  'input',
  'textarea',
  'select',
  'summary',
  'audio',
  'video',
  '.beread-table-xbar',
  '.beread-table-xbar-track',
  '.beread-table-xbar-thumb',
  '[role="button"]',
  '[role="slider"]',
  '[role="scrollbar"]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
].join(', ');

const GLYPH_HIT_TOLERANCE_X_PX = 4;
const GLYPH_HIT_TOLERANCE_Y_PX = 3;

const INLINE_TEXT_FALLBACK_TAGS = new Set([
  'SPAN',
  'STRONG',
  'EM',
  'B',
  'I',
  'U',
  'S',
  'DEL',
  'INS',
  'MARK',
  'CODE',
  'KBD',
  'SUB',
  'SUP',
  'ABBR',
  'SMALL',
  'CITE',
  'Q',
  'TIME',
  'VAR',
  'SAMP',
  'DFN',
  'RUBY',
  'RT',
]);

const LEAF_TEXT_BLOCK_FALLBACK_TAGS = new Set([
  'P',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'TD',
  'TH',
  'DT',
  'DD',
  'PRE',
  'FIGCAPTION',
  'CAPTION',
]);

type CaretCapableRoot = {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
  caretPositionFromPoint?: (
    x: number,
    y: number
  ) => { offsetNode: Node | null; offset: number } | null;
};

function getActiveShadowRootForTarget(targetEl: Element | null): ShadowRoot | null {
  if (!targetEl) return null;
  if (targetEl instanceof HTMLElement && targetEl.shadowRoot) {
    return targetEl.shadowRoot;
  }
  const root = targetEl.getRootNode?.();
  if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
    return root;
  }
  return null;
}

function isUserSelectNone(el: Element | null): boolean {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return false;
  }
  const cs = window.getComputedStyle(el);
  return (
    cs.userSelect === 'none' ||
    cs.getPropertyValue('-webkit-user-select') === 'none'
  );
}

function isMarqueeExcludedControlTarget(
  targetEl: Element | null,
  articleEl: HTMLElement | null,
  clientX: number,
  clientY: number
): boolean {
  if (!targetEl) return false;
  if (targetEl.closest(MARQUEE_EXCLUDED_CONTROL_SELECTOR)) {
    return true;
  }
  if (findFoldableLiAtPoint(articleEl, targetEl, clientX, clientY)) {
    return true;
  }
  const shadowRoot = getActiveShadowRootForTarget(targetEl);
  if (shadowRoot && typeof shadowRoot.elementFromPoint === 'function') {
    const innerEl = shadowRoot.elementFromPoint(clientX, clientY);
    if (innerEl?.closest(SHADOW_EXCLUDED_CONTROL_SELECTOR)) {
      return true;
    }
  }
  return false;
}

function resolveCaretPoint(
  root: CaretCapableRoot | null | undefined,
  clientX: number,
  clientY: number
): { supported: boolean; node: Node | null; offset: number } {
  if (!root) return { supported: false, node: null, offset: 0 };
  if (typeof root.caretRangeFromPoint === 'function') {
    const range = root.caretRangeFromPoint(clientX, clientY);
    return {
      supported: true,
      node: range ? range.startContainer : null,
      offset: range ? range.startOffset : 0,
    };
  }
  if (typeof root.caretPositionFromPoint === 'function') {
    const pos = root.caretPositionFromPoint(clientX, clientY);
    return {
      supported: true,
      node: pos ? pos.offsetNode : null,
      offset: pos ? pos.offset : 0,
    };
  }
  return { supported: false, node: null, offset: 0 };
}

/**
 * Glyph-ink hit tester for Read Mode: returns `true` ONLY when `(clientX, clientY)`
 * lies directly over selectable rendered text glyph ink (within 4px horizontal and
 * 3px vertical tolerance), returning `false` on page margins, column padding,
 * inter-paragraph vertical gaps, short-line blank tails, card whitespace, and all
 * excluded interactive controls.
 */
export function isPointOverSelectableTextGlyph(
  clientX: number,
  clientY: number,
  eventTarget: EventTarget | null
): boolean {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
    return false;
  }

  const targetEl: Element | null =
    eventTarget instanceof Element
      ? eventTarget
      : eventTarget instanceof Node
        ? eventTarget.parentElement
        : null;

  if (targetEl?.classList.contains('beread-reading-scroll')) {
    return false;
  }

  const articleEl =
    targetEl?.closest<HTMLElement>('.beread-reading-column') ?? null;
  if (isMarqueeExcludedControlTarget(targetEl, articleEl, clientX, clientY)) {
    return false;
  }

  const activeShadowRoot = getActiveShadowRootForTarget(targetEl);
  if (!activeShadowRoot && targetEl && isUserSelectNone(targetEl)) {
    return false;
  }

  const ownerDoc =
    targetEl?.ownerDocument ??
    (typeof document !== 'undefined' ? document : null);

  let caret = activeShadowRoot
    ? resolveCaretPoint(
        activeShadowRoot as unknown as CaretCapableRoot,
        clientX,
        clientY
      )
    : { supported: false, node: null, offset: 0 };

  if (!caret.supported && ownerDoc) {
    caret = resolveCaretPoint(
      ownerDoc as unknown as CaretCapableRoot,
      clientX,
      clientY
    );
  }

  if (caret.supported) {
    if (!caret.node || caret.node.nodeType !== Node.TEXT_NODE) {
      return false;
    }

    const textNode = caret.node as Text;
    const rawText = textNode.data ?? '';
    if (rawText.length === 0 || !/\S/.test(rawText)) {
      return false;
    }

    const parentEl = textNode.parentElement;
    if (!parentEl) {
      return false;
    }
    if (
      parentEl.closest(MARQUEE_EXCLUDED_CONTROL_SELECTOR) ||
      (activeShadowRoot && parentEl.closest(SHADOW_EXCLUDED_CONTROL_SELECTOR)) ||
      isUserSelectNone(parentEl)
    ) {
      return false;
    }
    if (articleEl && !activeShadowRoot && !articleEl.contains(parentEl)) {
      return false;
    }

    const rangeDoc = textNode.ownerDocument ?? ownerDoc;
    if (!rangeDoc || typeof rangeDoc.createRange !== 'function') {
      return false;
    }

    const probeRange = rangeDoc.createRange();
    const candidateIndices = [caret.offset - 1, caret.offset];
    for (let i = 0; i < candidateIndices.length; i++) {
      const idx = candidateIndices[i];
      if (idx < 0 || idx >= rawText.length) continue;

      let start = idx;
      let end = idx + 1;
      const code = rawText.charCodeAt(idx);
      if (code >= 0xdc00 && code <= 0xdfff && start > 0) {
        start -= 1;
      } else if (code >= 0xd800 && code <= 0xdbff && end < rawText.length) {
        end += 1;
      }

      const ch = rawText.slice(start, end);
      if (/^[\r\n]+$/.test(ch)) {
        continue;
      }

      probeRange.setStart(textNode, start);
      probeRange.setEnd(textNode, end);

      const clientRects =
        typeof probeRange.getClientRects === 'function'
          ? Array.from(probeRange.getClientRects())
          : [];
      const rects =
        clientRects.length > 0
          ? clientRects
          : typeof probeRange.getBoundingClientRect === 'function'
            ? [probeRange.getBoundingClientRect()]
            : [];

      for (let r = 0; r < rects.length; r++) {
        const rect = rects[r];
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        if (
          clientX >= rect.left - GLYPH_HIT_TOLERANCE_X_PX &&
          clientX <= rect.right + GLYPH_HIT_TOLERANCE_X_PX &&
          clientY >= rect.top - GLYPH_HIT_TOLERANCE_Y_PX &&
          clientY <= rect.bottom + GLYPH_HIT_TOLERANCE_Y_PX
        ) {
          return true;
        }
      }
    }

    return false;
  }

  // Clean JSDOM fallback when caretRangeFromPoint / caretPositionFromPoint are unavailable:
  // only treat inline text elements or leaf text-bearing block elements with non-whitespace
  // text as selectable when (clientX, clientY) falls inside their tight content rect.
  if (!targetEl) return false;
  if (
    targetEl === articleEl ||
    targetEl.classList.contains('beread-reading-scroll') ||
    targetEl.classList.contains('beread-reading-column') ||
    targetEl.classList.contains('beread-prose') ||
    targetEl.classList.contains('beread-prose-chunk')
  ) {
    return false;
  }

  const tag = targetEl.tagName;
  if (
    !INLINE_TEXT_FALLBACK_TAGS.has(tag) &&
    !LEAF_TEXT_BLOCK_FALLBACK_TAGS.has(tag)
  ) {
    return false;
  }
  if (!/\S/.test(targetEl.textContent ?? '')) {
    return false;
  }

  const rect = targetEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return false;
  }

  const cs =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(targetEl)
      : null;
  const padLeft = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
  const padRight = cs ? parseFloat(cs.paddingRight) || 0 : 0;
  const padTop = cs ? parseFloat(cs.paddingTop) || 0 : 0;
  const padBottom = cs ? parseFloat(cs.paddingBottom) || 0 : 0;
  const left = rect.left + padLeft;
  const right = rect.right - padRight;
  const top = rect.top + padTop;
  const bottom = rect.bottom - padBottom;
  if (right <= left || bottom <= top) {
    return false;
  }

  return (
    clientX >= left - GLYPH_HIT_TOLERANCE_X_PX &&
    clientX <= right + GLYPH_HIT_TOLERANCE_X_PX &&
    clientY >= top - GLYPH_HIT_TOLERANCE_Y_PX &&
    clientY <= bottom + GLYPH_HIT_TOLERANCE_Y_PX
  );
}

function buildProseSpotlightTarget(
  proseEl: HTMLElement,
  blockEl: HTMLElement
): SpotlightTarget | null {
  const segStartLine = Number(proseEl.dataset.segStartLine);
  const bkStart = Number(blockEl.getAttribute('data-bk-start'));
  const bkEnd = Number(blockEl.getAttribute('data-bk-end'));
  if (
    !Number.isInteger(segStartLine) ||
    !Number.isInteger(bkStart) ||
    !Number.isInteger(bkEnd)
  ) {
    return null;
  }
  const proseKey = proseEl.dataset.proseKey ?? '';
  const textSnippet = (blockEl.textContent ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 36);
  return {
    id: `prose:${proseKey}:${bkStart}:${bkEnd}`,
    kind: 'prose',
    proseKey,
    segStartLine,
    bkStart,
    bkEnd,
    label: textSnippet || blockEl.tagName.toLowerCase(),
  };
}

function buildHtmlSpotlightTarget(
  htmlBlockEl: HTMLElement
): SpotlightTarget | null {
  const blockId = htmlBlockEl.getAttribute('data-block-id') ?? '';
  const startLine = Number(htmlBlockEl.getAttribute('data-start-line'));
  const endLine = Number(htmlBlockEl.getAttribute('data-end-line'));
  if (!blockId || !Number.isInteger(startLine) || !Number.isInteger(endLine)) {
    return null;
  }
  return {
    id: `html:${blockId}:${startLine}`,
    kind: 'html',
    blockId,
    startLine,
    endLine,
    label: `HTML 块 (L${startLine}-L${endLine})`,
  };
}

const activeSpotlightOwners = new Map<string, 'locked' | 'dragging'>();

function syncGlobalSpotlightDataset(
  ownerId: string,
  state: 'locked' | 'dragging' | null
): void {
  if (typeof document === 'undefined') return;
  if (state === null) {
    activeSpotlightOwners.delete(ownerId);
  } else {
    activeSpotlightOwners.set(ownerId, state);
  }

  let resolved: 'locked' | 'dragging' | null = null;
  for (const val of activeSpotlightOwners.values()) {
    if (val === 'locked') {
      resolved = 'locked';
      break;
    }
    if (val === 'dragging') {
      resolved = 'dragging';
    }
  }

  if (resolved) {
    document.documentElement.dataset.spotlightActive = resolved;
  } else {
    delete document.documentElement.dataset.spotlightActive;
  }
}

function getSelectableBlockElements(articleEl: HTMLElement): HTMLElement[] {
  return Array.from(
    articleEl.querySelectorAll<HTMLElement>(
      '.beread-prose > [data-bk-start][data-bk-end], .beread-html-block'
    )
  );
}

interface CachedBlockRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface ViewportBlockMeasurer {
  measureBand: (articleRect: DOMRect, scrollRect: DOMRect) => void;
  invalidateContainers: () => void;
}

/**
 * Container-first viewport block measurer for Lasso and Edge-Resize.
 * Measures top-level chunk containers (`.beread-prose` / `.beread-html-block`)
 * first and only measures inner `[data-bk-start][data-bk-end]` blocks for
 * containers intersecting `[viewportTop - viewportH, viewportBottom + viewportH]`,
 * extending measurement on demand as auto-scroll enters newly visible chunks.
 */
function createViewportBlockMeasurer(
  articleEl: HTMLElement,
  docRectCache: Map<HTMLElement, CachedBlockRect>
): ViewportBlockMeasurer {
  let containers: HTMLElement[] | null = null;
  const measuredContainers = new Set<HTMLElement>();
  const containerDocBounds = new Map<
    HTMLElement,
    { top: number; bottom: number }
  >();
  let maxDrift = 0;

  const ensureContainers = (): HTMLElement[] => {
    if (!containers) {
      containers = Array.from(
        articleEl.querySelectorAll<HTMLElement>(
          '.beread-prose, .beread-html-block'
        )
      );
    }
    return containers;
  };

  const measureBand = (articleRect: DOMRect, scrollRect: DOMRect): void => {
    const list = ensureContainers();
    const hasScrollHeight = scrollRect.height > 0;
    const viewportH = hasScrollHeight
      ? scrollRect.height
      : typeof window !== 'undefined' && window.innerHeight > 0
        ? window.innerHeight
        : 1000;
    const bandTop = hasScrollHeight ? scrollRect.top - viewportH : -viewportH;
    const bandBottom = hasScrollHeight
      ? scrollRect.bottom + viewportH
      : viewportH * 2;
    const bandDocTop = bandTop - articleRect.top;
    const bandDocBottom = bandBottom - articleRect.top;

    for (let i = 0; i < list.length; i++) {
      const container = list[i];
      if (measuredContainers.has(container)) continue;

      const prevBounds = containerDocBounds.get(container);
      const prefilterSlack = maxDrift + 200;
      if (
        prevBounds &&
        (prevBounds.bottom < bandDocTop - prefilterSlack ||
          prevBounds.top > bandDocBottom + prefilterSlack)
      ) {
        continue;
      }

      const cRect = container.getBoundingClientRect();
      const docTop = cRect.top - articleRect.top;
      const docBottom = cRect.bottom - articleRect.top;
      if (prevBounds) {
        const drift = Math.max(
          Math.abs(docTop - prevBounds.top),
          Math.abs(docBottom - prevBounds.bottom)
        );
        if (drift > maxDrift) {
          maxDrift = drift;
        }
      }
      containerDocBounds.set(container, { top: docTop, bottom: docBottom });

      if (cRect.bottom < bandTop || cRect.top > bandBottom) {
        continue;
      }

      measuredContainers.add(container);
      if (container.classList.contains('beread-html-block')) {
        if (cRect.width > 0 || cRect.height > 0) {
          docRectCache.set(container, {
            top: docTop,
            bottom: docBottom,
            left: cRect.left - articleRect.left,
            right: cRect.right - articleRect.left,
          });
        }
        continue;
      }

      const children = container.children;
      for (let j = 0; j < children.length; j++) {
        const child = children[j];
        if (
          !(child instanceof HTMLElement) ||
          !child.hasAttribute('data-bk-start') ||
          !child.hasAttribute('data-bk-end')
        ) {
          continue;
        }
        const r = child.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          docRectCache.set(child, {
            top: r.top - articleRect.top,
            bottom: r.bottom - articleRect.top,
            left: r.left - articleRect.left,
            right: r.right - articleRect.left,
          });
        }
      }
    }
  };

  const invalidateContainers = (): void => {
    containers = null;
    measuredContainers.clear();
  };

  return { measureBand, invalidateContainers };
}

function getSpotlightIdForElement(el: HTMLElement): string {
  if (el.classList.contains('beread-html-block')) {
    const blockId = el.getAttribute('data-block-id') ?? '';
    const startLine = el.getAttribute('data-start-line') ?? '';
    return `html:${blockId}:${startLine}`;
  }
  const proseKey = el.parentElement?.dataset.proseKey ?? '';
  const bkStart = el.getAttribute('data-bk-start') ?? '';
  const bkEnd = el.getAttribute('data-bk-end') ?? '';
  return `prose:${proseKey}:${bkStart}:${bkEnd}`;
}

function getValidSpotlightIdForElement(el: HTMLElement): string | null {
  if (el.classList.contains('beread-html-block')) {
    const blockId = el.getAttribute('data-block-id') ?? '';
    const startLine = Number(el.getAttribute('data-start-line'));
    const endLine = Number(el.getAttribute('data-end-line'));
    if (!blockId || !Number.isInteger(startLine) || !Number.isInteger(endLine)) {
      return null;
    }
    return `html:${blockId}:${startLine}`;
  }
  const proseEl = el.parentElement;
  if (!proseEl) return null;
  const segStartLine = Number(proseEl.dataset.segStartLine);
  const bkStart = Number(el.getAttribute('data-bk-start'));
  const bkEnd = Number(el.getAttribute('data-bk-end'));
  if (
    !Number.isInteger(segStartLine) ||
    !Number.isInteger(bkStart) ||
    !Number.isInteger(bkEnd)
  ) {
    return null;
  }
  const proseKey = proseEl.dataset.proseKey ?? '';
  return `prose:${proseKey}:${bkStart}:${bkEnd}`;
}

function buildSpotlightTargetForElement(
  el: HTMLElement
): SpotlightTarget | null {
  if (el.classList.contains('beread-html-block')) {
    return buildHtmlSpotlightTarget(el);
  }
  return el.parentElement
    ? buildProseSpotlightTarget(el.parentElement, el)
    : null;
}

function applySpotlightBoxToDom(
  plateEl: HTMLElement | null,
  frameEl: HTMLElement | null,
  box: SpotlightBox
): void {
  const leftPx = `${box.left}px`;
  const topPx = `${box.top}px`;
  const widthPx = `${box.width}px`;
  const heightPx = `${box.height}px`;
  if (plateEl) {
    plateEl.style.left = leftPx;
    plateEl.style.top = topPx;
    plateEl.style.width = widthPx;
    plateEl.style.height = heightPx;
  }
  if (frameEl) {
    frameEl.style.left = leftPx;
    frameEl.style.top = topPx;
    frameEl.style.width = widthPx;
    frameEl.style.height = heightPx;
  }
}

function measureSpotlightUnionBox(articleEl: HTMLElement): SpotlightBox | null {
  const hitEls = articleEl.querySelectorAll<HTMLElement>(
    '.beread-prose > [data-bk-start][data-bk-end][data-spotlight-hit="true"], .beread-html-block[data-spotlight-hit="true"]'
  );
  if (hitEls.length === 0) return null;

  const articleRect = articleEl.getBoundingClientRect();
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;

  for (let i = 0; i < hitEls.length; i++) {
    const r = hitEls[i].getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const relLeft = r.left - articleRect.left;
    const relTop = r.top - articleRect.top;
    const relRight = r.right - articleRect.left;
    const relBottom = r.bottom - articleRect.top;
    if (relLeft < minLeft) minLeft = relLeft;
    if (relTop < minTop) minTop = relTop;
    if (relRight > maxRight) maxRight = relRight;
    if (relBottom > maxBottom) maxBottom = relBottom;
  }

  if (!Number.isFinite(minLeft) || !Number.isFinite(minTop)) {
    return null;
  }

  const padX = 14;
  const padY = 10;
  const left = Math.max(-16, Math.round(minLeft - padX));
  const right = Math.round(maxRight + padX);
  const top = Math.max(0, Math.round(minTop - padY));
  const width = Math.max(40, right - left);
  const height = Math.max(24, Math.round(maxBottom + padY) - top);
  return { left, top, width, height };
}

function sameSpotlightBox(
  a: SpotlightBox | null,
  b: SpotlightBox | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.left === b.left &&
    a.top === b.top &&
    a.width === b.width &&
    a.height === b.height
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  );
}

interface SpotlightDomState {
  hitElsById: Map<string, HTMLElement[]>;
  chunkHitCount: Map<HTMLElement, number>;
  lastHitEl: HTMLElement | null;
}

const spotlightDomStateByArticle = new WeakMap<
  HTMLElement,
  SpotlightDomState
>();

function applySpotlightToDom(
  articleEl: HTMLElement,
  hitIds: ReadonlySet<string>,
  activeRef: { current: boolean },
  options?: {
    fullSync?: boolean;
    hitElements?: readonly HTMLElement[];
  }
): { lastHitEl: HTMLElement | null } {
  const active = hitIds.size > 0;
  if (!active && !activeRef.current) {
    return { lastHitEl: null };
  }
  activeRef.current = active;
  articleEl.classList.toggle('has-spotlight', active);

  const prevState = spotlightDomStateByArticle.get(articleEl);
  const useFullSync = Boolean(options?.fullSync) || !prevState;

  if (useFullSync) {
    const hitElsById = new Map<string, HTMLElement[]>();
    const chunkHitCount = new Map<HTMLElement, number>();
    let lastHitEl: HTMLElement | null = null;

    const blocks = articleEl.querySelectorAll<HTMLElement>(
      '.beread-prose > [data-bk-start][data-bk-end], .beread-html-block'
    );
    for (let i = 0; i < blocks.length; i++) {
      const el = blocks[i];
      const isHtml = el.classList.contains('beread-html-block');
      const parentProse = isHtml ? null : el.parentElement;
      const id = getSpotlightIdForElement(el);

      if (active && hitIds.has(id)) {
        if (el.getAttribute('data-spotlight-hit') !== 'true') {
          el.setAttribute('data-spotlight-hit', 'true');
        }
        const existing = hitElsById.get(id);
        if (existing) {
          existing.push(el);
        } else {
          hitElsById.set(id, [el]);
        }
        if (parentProse?.classList.contains('beread-prose-chunk')) {
          chunkHitCount.set(
            parentProse,
            (chunkHitCount.get(parentProse) ?? 0) + 1
          );
        }
        lastHitEl = el;
      } else if (el.hasAttribute('data-spotlight-hit')) {
        el.removeAttribute('data-spotlight-hit');
      }
    }

    const chunks = articleEl.querySelectorAll<HTMLElement>('.beread-prose-chunk');
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const shouldHit = (chunkHitCount.get(chunk) ?? 0) > 0;
      chunk.classList.toggle('has-spotlight-hit', shouldHit);
    }

    spotlightDomStateByArticle.set(articleEl, {
      hitElsById,
      chunkHitCount,
      lastHitEl,
    });
    return { lastHitEl };
  }

  // Incremental path: only mutate added and removed blocks & chunks.
  if (!active) {
    prevState.hitElsById.forEach((els) => {
      for (let i = 0; i < els.length; i++) {
        els[i].removeAttribute('data-spotlight-hit');
      }
    });
    prevState.chunkHitCount.forEach((_count, chunk) => {
      chunk.classList.remove('has-spotlight-hit');
    });
    prevState.hitElsById.clear();
    prevState.chunkHitCount.clear();
    prevState.lastHitEl = null;
    return { lastHitEl: null };
  }

  // Fast-path: identical hit set and all tracked elements still connected
  if (hitIds.size === prevState.hitElsById.size) {
    let unchanged = true;
    for (const id of hitIds) {
      const els = prevState.hitElsById.get(id);
      if (!els || els.length === 0) {
        unchanged = false;
        break;
      }
      for (let i = 0; i < els.length; i++) {
        if (!els[i].isConnected) {
          unchanged = false;
          break;
        }
      }
      if (!unchanged) break;
    }
    if (unchanged) {
      return { lastHitEl: prevState.lastHitEl };
    }
  }

  // 1. Remove blocks whose IDs left the hit set or became disconnected
  const removedIds: string[] = [];
  prevState.hitElsById.forEach((els, id) => {
    if (!hitIds.has(id)) {
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        el.removeAttribute('data-spotlight-hit');
        if (!el.classList.contains('beread-html-block')) {
          const parentProse = el.parentElement;
          if (parentProse?.classList.contains('beread-prose-chunk')) {
            const nextCount = (prevState.chunkHitCount.get(parentProse) ?? 1) - 1;
            if (nextCount <= 0) {
              prevState.chunkHitCount.delete(parentProse);
              parentProse.classList.remove('has-spotlight-hit');
            } else {
              prevState.chunkHitCount.set(parentProse, nextCount);
            }
          }
        }
      }
      removedIds.push(id);
      return;
    }

    // Prune any disconnected elements still under an active ID
    let hasDisconnected = false;
    for (let i = 0; i < els.length; i++) {
      if (!els[i].isConnected) {
        hasDisconnected = true;
        break;
      }
    }
    if (hasDisconnected) {
      const kept: HTMLElement[] = [];
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (el.isConnected) {
          kept.push(el);
        } else if (!el.classList.contains('beread-html-block')) {
          const parentProse = el.parentElement;
          if (parentProse?.classList.contains('beread-prose-chunk')) {
            const nextCount = (prevState.chunkHitCount.get(parentProse) ?? 1) - 1;
            if (nextCount <= 0) {
              prevState.chunkHitCount.delete(parentProse);
              parentProse.classList.remove('has-spotlight-hit');
            } else {
              prevState.chunkHitCount.set(parentProse, nextCount);
            }
          }
        }
      }
      if (kept.length === 0) {
        removedIds.push(id);
      } else {
        prevState.hitElsById.set(id, kept);
      }
    }
  });
  for (let i = 0; i < removedIds.length; i++) {
    prevState.hitElsById.delete(removedIds[i]);
  }

  // 2. Add newly hit IDs
  const addedIds = new Set<string>();
  hitIds.forEach((id) => {
    if (!prevState.hitElsById.has(id)) {
      addedIds.add(id);
    }
  });

  if (addedIds.size > 0) {
    const candidates =
      options?.hitElements ?? getSelectableBlockElements(articleEl);
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const id = getSpotlightIdForElement(el);
      if (!addedIds.has(id)) continue;
      let els = prevState.hitElsById.get(id);
      if (els && els.includes(el)) continue;
      if (el.getAttribute('data-spotlight-hit') !== 'true') {
        el.setAttribute('data-spotlight-hit', 'true');
      }
      if (els) {
        els.push(el);
      } else {
        els = [el];
        prevState.hitElsById.set(id, els);
      }
      if (!el.classList.contains('beread-html-block')) {
        const parentProse = el.parentElement;
        if (parentProse?.classList.contains('beread-prose-chunk')) {
          const prevCount = prevState.chunkHitCount.get(parentProse) ?? 0;
          prevState.chunkHitCount.set(parentProse, prevCount + 1);
          if (prevCount === 0) {
            parentProse.classList.add('has-spotlight-hit');
          }
        }
      }
    }
  }

  // 3. Resolve lastHitEl
  let lastHitEl: HTMLElement | null = null;
  if (options?.hitElements && options.hitElements.length > 0) {
    for (let i = options.hitElements.length - 1; i >= 0; i--) {
      const candidate = options.hitElements[i];
      if (candidate.isConnected && hitIds.has(getSpotlightIdForElement(candidate))) {
        lastHitEl = candidate;
        break;
      }
    }
  }
  if (!lastHitEl) {
    prevState.hitElsById.forEach((els) => {
      if (els.length > 0) {
        lastHitEl = els[els.length - 1];
      }
    });
  }
  prevState.lastHitEl = lastHitEl;
  return { lastHitEl };
}

function countLines(text: string): number {
  if (!text) return 1;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

function adjustPendingTargetForPatch(
  pending: PendingEditTarget,
  current: EditingBlockState,
  lineDelta: number
): PendingEditTarget {
  if (lineDelta === 0 || pending.kind !== 'prose') {
    return pending;
  }
  if (
    current.kind === 'prose' &&
    pending.proseKey === current.proseKey &&
    pending.segStartLine === current.segStartLine
  ) {
    if (pending.bkStart >= current.bkEnd) {
      return {
        ...pending,
        bkStart: pending.bkStart + lineDelta,
        bkEnd: pending.bkEnd + lineDelta,
      };
    }
    return pending;
  }
  if (pending.segStartLine > current.range.endLine) {
    return {
      ...pending,
      segStartLine: pending.segStartLine + lineDelta,
    };
  }
  return pending;
}

function resolveMountedProseTarget(
  articleEl: HTMLElement,
  target: Extract<PendingEditTarget, { kind: 'prose' }>
): {
  proseEl: HTMLElement;
  blockEl: HTMLElement;
  proseKey: string;
  segStartLine: number;
  bkStart: number;
  bkEnd: number;
} | null {
  const proseEls = articleEl.querySelectorAll<HTMLElement>('.beread-prose');
  const targetAbsStart = target.segStartLine + target.bkStart;
  const targetAbsEnd = target.segStartLine + target.bkEnd;

  type ResolvedTarget = {
    proseEl: HTMLElement;
    blockEl: HTMLElement;
    proseKey: string;
    segStartLine: number;
    bkStart: number;
    bkEnd: number;
  };

  let exactAbsMatch: ResolvedTarget | null = null;
  let startOnlyFallback: ResolvedTarget | null = null;

  for (let i = 0; i < proseEls.length; i++) {
    const proseEl = proseEls[i];
    const proseKey = proseEl.dataset.proseKey ?? '';
    const segStartLine = Number(proseEl.dataset.segStartLine);
    if (!Number.isInteger(segStartLine)) {
      continue;
    }
    const isSameContainer =
      proseKey === target.proseKey && segStartLine === target.segStartLine;
    const children = proseEl.children;
    for (let j = 0; j < children.length; j++) {
      const child = children[j];
      if (!(child instanceof HTMLElement)) continue;
      const bkStart = Number(child.getAttribute('data-bk-start'));
      const bkEnd = Number(child.getAttribute('data-bk-end'));
      if (!Number.isInteger(bkStart) || !Number.isInteger(bkEnd)) continue;

      if (
        isSameContainer &&
        bkStart === target.bkStart &&
        bkEnd === target.bkEnd
      ) {
        return {
          proseEl,
          blockEl: child,
          proseKey,
          segStartLine,
          bkStart,
          bkEnd,
        };
      }

      const absStart = segStartLine + bkStart;
      const absEnd = segStartLine + bkEnd;
      if (absStart === targetAbsStart && absEnd === targetAbsEnd && !exactAbsMatch) {
        exactAbsMatch = {
          proseEl,
          blockEl: child,
          proseKey,
          segStartLine,
          bkStart,
          bkEnd,
        };
      } else if (absStart === targetAbsStart && !startOnlyFallback) {
        startOnlyFallback = {
          proseEl,
          blockEl: child,
          proseKey,
          segStartLine,
          bkStart,
          bkEnd,
        };
      }
    }
  }
  return exactAbsMatch ?? startOnlyFallback;
}

function isErrorStatusMessage(message: string): boolean {
  return /失败|error|failed|cannot|CONFLICT|PATCH_MISMATCH|STALE_OFFSET/i.test(
    message
  );
}

function teardownEditorPortal(editing: EditingBlockState | null): void {
  if (!editing) return;
  if (editing.portalHost && editing.portalHost.parentNode) {
    editing.portalHost.parentNode.removeChild(editing.portalHost);
  }
  if (editing.blockEl) {
    editing.blockEl.classList.remove('beread-block-editing-hidden');
  }
}

interface MemoizedProseHtmlProps {
  html: string;
  segStartLine: number;
  proseKey: string;
  chunkKey?: string;
  className?: string;
  estimatedHeightPx?: number;
  frozen: boolean;
  docKey?: string;
  onHtmlApplied?: (el: HTMLElement) => void | (() => void);
}

/**
 * Keeps static `innerHTML` rendering for zero per-block React overhead while
 * freezing DOM replacement on the single segment that currently hosts an open
 * in-place BlockEditor portal.
 */
const MemoizedProseHtml = React.memo<MemoizedProseHtmlProps>(
  ({
    html,
    segStartLine,
    proseKey,
    chunkKey,
    className,
    estimatedHeightPx,
    frozen,
    docKey,
    onHtmlApplied,
  }) => {
    const ref = useRef<HTMLDivElement>(null);
    const appliedHtmlRef = useRef<string | null>(null);
    const appliedDocKeyRef = useRef<string | undefined>(undefined);
    const cleanupRef = useRef<(() => void) | null>(null);

    useLayoutEffect(() => {
      const el = ref.current;
      if (!el || frozen) return;
      const htmlChanged = appliedHtmlRef.current !== html;
      const docChanged = appliedDocKeyRef.current !== docKey;
      if (htmlChanged || docChanged) {
        cleanupRef.current?.();
        cleanupRef.current = null;
        if (htmlChanged) {
          el.innerHTML = html;
          appliedHtmlRef.current = html;
        }
        appliedDocKeyRef.current = docKey;
        const cleanup = onHtmlApplied?.(el);
        cleanupRef.current = typeof cleanup === 'function' ? cleanup : null;
      }
    }, [html, frozen, docKey, onHtmlApplied]);

    useEffect(() => {
      return () => {
        cleanupRef.current?.();
        cleanupRef.current = null;
        appliedDocKeyRef.current = undefined;
      };
    }, []);

    const style = useMemo<React.CSSProperties | undefined>(
      () =>
        estimatedHeightPx !== undefined
          ? ({
              '--beread-chunk-est-h': `${estimatedHeightPx}px`,
            } as React.CSSProperties)
          : undefined,
      [estimatedHeightPx]
    );

    return (
      <div
        ref={ref}
        className={className ?? 'beread-prose'}
        style={style}
        data-seg-start-line={segStartLine}
        data-prose-key={proseKey}
        data-chunk-key={chunkKey}
      />
    );
  }
);

const READING_CURSOR_SYNC_CSS = `
.beread-reading-scroll[data-surface-mode='read']:not(.is-lasso-dragging):not(.is-edge-resizing) .beread-prose :is(p, h1, h2, h3, h4, h5, h6, li, td, th, dt, dd, pre, code) {
  cursor: inherit;
}
`;

const READING_FIND_HIGHLIGHT_CSS = `
::highlight(beread-find) {
  background-color: var(--beread-accent-soft, rgba(59, 130, 246, 0.22));
  color: inherit;
}
::highlight(beread-find-current) {
  background-color: color-mix(in srgb, var(--beread-accent-primary, #3a85f7) 36%, transparent);
  color: inherit;
}
`;

const MAX_READING_FIND_MATCHES = 5000;

const READING_FIND_SKIP_SELECTOR = [
  '.beread-ai-diff-actions',
  '.beread-code-header',
  '.beread-code-copy-btn',
  '.beread-block-toolbar',
  '.beread-spotlight-frame',
  '.beread-spotlight-capsule',
  '.beread-text-sel-pill',
  '.beread-s1-margin-dot',
  '.beread-block-editor',
  'button',
  'script',
  'style',
].join(', ');

const FIND_BLOCK_BOUNDARY_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'TD',
  'TH',
  'TR',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'PRE',
  'BLOCKQUOTE',
  'SECTION',
  'ARTICLE',
  'DT',
  'DD',
  'SUMMARY',
  'FIGCAPTION',
  'CAPTION',
  'HR',
  'BR',
  'UL',
  'OL',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
]);

interface ReadingFindMatch {
  range: Range;
  rawFrom: number | null;
  rawTo: number | null;
}

interface RawLineCharSpan {
  startChar: number;
  contentEndChar: number;
  endChar: number;
  text: string;
}

function computeRawLineCharSpans(raw: string): RawLineCharSpan[] {
  const lines: RawLineCharSpan[] = [];
  const len = raw.length;
  let pos = 0;
  while (pos < len) {
    const nlIdx = raw.indexOf('\n', pos);
    if (nlIdx === -1) {
      const contentEndChar =
        len > pos && raw.charCodeAt(len - 1) === 13 ? len - 1 : len;
      lines.push({
        startChar: pos,
        contentEndChar,
        endChar: len,
        text: raw.slice(pos, contentEndChar),
      });
      break;
    }
    const contentEndChar =
      nlIdx > pos && raw.charCodeAt(nlIdx - 1) === 13 ? nlIdx - 1 : nlIdx;
    lines.push({
      startChar: pos,
      contentEndChar,
      endChar: nlIdx + 1,
      text: raw.slice(pos, contentEndChar),
    });
    pos = nlIdx + 1;
  }
  return lines;
}

function findYamlFrontmatterEndLineIdx(lines: readonly RawLineCharSpan[]): number {
  if (lines.length < 2) return -1;
  const first = lines[0].text.replace(/^\uFEFF/, '');
  if (!/^---[ \t]*$/.test(first)) return -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i].text)) {
      return i;
    }
  }
  return -1;
}

function findBalancedParenEnd(src: string, openParenIdx: number): number {
  let depth = 1;
  let i = openParenIdx + 1;
  let inAngle = false;
  let quote: string | null = null;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (inAngle) {
      if (ch === '>') inAngle = false;
      else if (ch === '\n' || ch === '\r') inAngle = false;
      i++;
      continue;
    }
    if (ch === '<' && i === openParenIdx + 1) {
      inAngle = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findLinkLabelCloseBracket(src: string, openBracketIdx: number): number {
  let depth = 1;
  let i = openBracketIdx + 1;
  while (i < src.length) {
    const ch = src.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 0x60 /* ` */) {
      let tickEnd = i + 1;
      while (tickEnd < src.length && src.charCodeAt(tickEnd) === 0x60) {
        tickEnd++;
      }
      const tickCount = tickEnd - i;
      let scan = tickEnd;
      let closed = -1;
      while (scan < src.length) {
        if (src.charCodeAt(scan) === 0x60) {
          let closeEnd = scan + 1;
          while (closeEnd < src.length && src.charCodeAt(closeEnd) === 0x60) {
            closeEnd++;
          }
          if (closeEnd - scan === tickCount) {
            closed = closeEnd;
            break;
          }
          scan = closeEnd;
          continue;
        }
        scan++;
      }
      i = closed !== -1 ? closed : tickEnd;
      continue;
    }
    if (ch === 0x5b /* [ */) {
      depth++;
    } else if (ch === 0x5d /* ] */) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

const FIND_LINK_REF_DEF_RE = /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*\S/;
const FIND_TABLE_SEP_ROW_RE =
  /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/;
const FIND_WIKILINK_IMG_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;
const FIND_ESCAPABLE_PUNCT_RE = /[\\`*_{}[\]()#+\-.!~|<>]/;
const FIND_WORD_CHAR_RE = /[\p{L}\p{N}]/u;

/**
 * Maps a raw Markdown block slice to its visible plain characters plus a
 * 1:1 UTF-16 char-offset table pointing back into `blockRawText`, skipping
 * Markdown link destinations, image syntax, reference definitions, and inline
 * formatting delimiters so Find/Replace targets the exact highlighted span.
 */
function mapRawMarkdownVisibleChars(
  blockRawText: string,
  isCodeBlock: boolean
): { visibleText: string; charMap: number[] } {
  const chars: string[] = [];
  const charMap: number[] = [];

  const pushChar = (ch: string, rawOffset: number) => {
    chars.push(ch);
    charMap.push(rawOffset);
  };

  if (isCodeBlock) {
    const lines = computeRawLineCharSpans(blockRawText);
    if (lines.length === 0) return { visibleText: '', charMap: [] };
    const openFence = parseFenceOpenLine(lines[0].text);
    let startLine = 0;
    let endLine = lines.length;
    if (openFence) {
      startLine = 1;
      if (
        endLine > startLine &&
        isFenceCloseLine(lines[endLine - 1].text, openFence.char, openFence.length)
      ) {
        endLine -= 1;
      }
    }
    for (let ln = startLine; ln < endLine; ln++) {
      const line = lines[ln];
      const indentSkip = openFence
        ? 0
        : line.text.startsWith('\t')
          ? 1
          : line.text.startsWith('    ')
            ? 4
            : 0;
      for (let p = line.startChar + indentSkip; p < line.contentEndChar; p++) {
        pushChar(blockRawText[p], p);
      }
      if (ln + 1 < endLine) {
        pushChar('\n', line.contentEndChar);
      }
    }
    return { visibleText: chars.join(''), charMap };
  }

  const lines = computeRawLineCharSpans(blockRawText);
  const isTableBlock =
    lines.length >= 2 &&
    lines[0].text.includes('|') &&
    FIND_TABLE_SEP_ROW_RE.test(lines[1].text);

  const emitInlineRange = (start: number, end: number) => {
    let i = start;
    while (i < end) {
      const ch = blockRawText[i];

      // Backslash escape
      if (
        ch === '\\' &&
        i + 1 < end &&
        FIND_ESCAPABLE_PUNCT_RE.test(blockRawText[i + 1])
      ) {
        pushChar(blockRawText[i + 1], i + 1);
        i += 2;
        continue;
      }

      // Inline code span
      if (ch === '`') {
        let tickEnd = i + 1;
        while (tickEnd < end && blockRawText[tickEnd] === '`') {
          tickEnd++;
        }
        const tickCount = tickEnd - i;
        let scan = tickEnd;
        let matchedClose = -1;
        while (scan < end) {
          if (blockRawText[scan] === '`') {
            let closeEnd = scan + 1;
            while (closeEnd < end && blockRawText[closeEnd] === '`') {
              closeEnd++;
            }
            if (closeEnd - scan === tickCount) {
              matchedClose = scan;
              break;
            }
            scan = closeEnd;
            continue;
          }
          scan++;
        }
        if (matchedClose !== -1) {
          let innerStart = tickEnd;
          let innerEnd = matchedClose;
          if (
            innerEnd - innerStart >= 2 &&
            blockRawText[innerStart] === ' ' &&
            blockRawText[innerEnd - 1] === ' ' &&
            /[^ ]/.test(blockRawText.slice(innerStart, innerEnd))
          ) {
            innerStart++;
            innerEnd--;
          }
          for (let p = innerStart; p < innerEnd; p++) {
            pushChar(blockRawText[p], p);
          }
          i = matchedClose + tickCount;
          continue;
        }
        for (let p = i; p < tickEnd; p++) {
          pushChar('`', p);
        }
        i = tickEnd;
        continue;
      }

      // HTML comment
      if (ch === '<' && blockRawText.startsWith('<!--', i)) {
        const closeComment = blockRawText.indexOf('-->', i + 4);
        if (closeComment !== -1 && closeComment + 3 <= end) {
          i = closeComment + 3;
          continue;
        }
      }

      // Inline HTML tag (skip markup, keep text inside)
      if (ch === '<') {
        const tagMatch = blockRawText
          .slice(i, end)
          .match(/^<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^<>]*?)?\/?>/);
        if (tagMatch) {
          i += tagMatch[0].length;
          continue;
        }
      }

      // Wikilink / embed: `![[...]]` or `[[...]]`
      if (
        (ch === '!' &&
          i + 2 < end &&
          blockRawText[i + 1] === '[' &&
          blockRawText[i + 2] === '[') ||
        (ch === '[' && i + 1 < end && blockRawText[i + 1] === '[')
      ) {
        const isEmbed = ch === '!';
        const contentStart = i + (isEmbed ? 3 : 2);
        const closeIdx = blockRawText.indexOf(']]', contentStart);
        if (closeIdx !== -1 && closeIdx + 2 <= end) {
          const inner = blockRawText.slice(contentStart, closeIdx);
          if (!inner.includes('[[') && !inner.includes('\n')) {
            const pipeIdx = inner.indexOf('|');
            const target = (
              pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)
            ).trim();
            if (isEmbed && FIND_WIKILINK_IMG_EXT_RE.test(target)) {
              i = closeIdx + 2;
              continue;
            }
            if (pipeIdx !== -1) {
              let aliasStart = contentStart + pipeIdx + 1;
              let aliasEnd = closeIdx;
              while (aliasStart < aliasEnd && blockRawText[aliasStart] === ' ') {
                aliasStart++;
              }
              while (aliasEnd > aliasStart && blockRawText[aliasEnd - 1] === ' ') {
                aliasEnd--;
              }
              for (let p = aliasStart; p < aliasEnd; p++) {
                pushChar(blockRawText[p], p);
              }
            } else {
              let dispStart = contentStart;
              let dispEnd = closeIdx;
              const slashIdx = inner.lastIndexOf('/');
              if (slashIdx !== -1) {
                dispStart = contentStart + slashIdx + 1;
              }
              for (let p = dispStart; p < dispEnd; p++) {
                pushChar(blockRawText[p], p);
              }
            }
            i = closeIdx + 2;
            continue;
          }
        }
      }

      // Markdown image `![alt](dest)` / `![alt][ref]` (renders as <img>, no text)
      if (ch === '!' && i + 1 < end && blockRawText[i + 1] === '[') {
        const closeBracket = findLinkLabelCloseBracket(blockRawText, i + 1);
        if (closeBracket !== -1 && closeBracket < end) {
          if (closeBracket + 1 < end && blockRawText[closeBracket + 1] === '(') {
            const closeParen = findBalancedParenEnd(
              blockRawText,
              closeBracket + 1
            );
            if (closeParen !== -1 && closeParen < end) {
              i = closeParen + 1;
              continue;
            }
          } else if (
            closeBracket + 1 < end &&
            blockRawText[closeBracket + 1] === '['
          ) {
            const closeRef = blockRawText.indexOf(']', closeBracket + 2);
            if (closeRef !== -1 && closeRef < end) {
              i = closeRef + 1;
              continue;
            }
          }
        }
      }

      // Markdown link `[label](dest)` / `[label][ref]` (emit label, skip destination)
      if (ch === '[') {
        const closeBracket = findLinkLabelCloseBracket(blockRawText, i);
        if (closeBracket !== -1 && closeBracket < end) {
          if (closeBracket + 1 < end && blockRawText[closeBracket + 1] === '(') {
            const closeParen = findBalancedParenEnd(
              blockRawText,
              closeBracket + 1
            );
            if (closeParen !== -1 && closeParen < end) {
              emitInlineRange(i + 1, closeBracket);
              i = closeParen + 1;
              continue;
            }
          } else if (
            closeBracket + 1 < end &&
            blockRawText[closeBracket + 1] === '['
          ) {
            const closeRef = blockRawText.indexOf(']', closeBracket + 2);
            if (closeRef !== -1 && closeRef < end) {
              emitInlineRange(i + 1, closeBracket);
              i = closeRef + 1;
              continue;
            }
          }
        }
      }

      // Emphasis, strikethrough, and highlight delimiters
      if (
        (ch === '*' && i + 1 < end && blockRawText[i + 1] === '*') ||
        (ch === '~' && i + 1 < end && blockRawText[i + 1] === '~') ||
        (ch === '=' && i + 1 < end && blockRawText[i + 1] === '=')
      ) {
        i += 2;
        continue;
      }
      if (ch === '*') {
        const prevWs = i === start || /\s/.test(blockRawText[i - 1]);
        const nextWs = i + 1 >= end || /\s/.test(blockRawText[i + 1]);
        if (!(prevWs && nextWs)) {
          i += 1;
          continue;
        }
      }
      if (ch === '_') {
        const prevWord = i > start && FIND_WORD_CHAR_RE.test(blockRawText[i - 1]);
        const nextWord =
          i + 1 < end && FIND_WORD_CHAR_RE.test(blockRawText[i + 1]);
        if (!(prevWord && nextWord)) {
          if (i + 1 < end && blockRawText[i + 1] === '_') {
            i += 2;
            continue;
          }
          i += 1;
          continue;
        }
      }

      if (isTableBlock && ch === '|') {
        pushChar('\u0000', i);
        i++;
        continue;
      }

      pushChar(ch, i);
      i++;
    }
  };

  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln];
    if (FIND_LINK_REF_DEF_RE.test(line.text)) {
      continue;
    }
    if (isTableBlock && ln === 1 && FIND_TABLE_SEP_ROW_RE.test(line.text)) {
      continue;
    }

    let lineStart = line.startChar;
    let lineEnd = line.contentEndChar;

    // Strip blockquote `> ` prefixes
    let hadBlockquote = false;
    while (lineStart < lineEnd) {
      const bqMatch = blockRawText
        .slice(lineStart, lineEnd)
        .match(/^ {0,3}>[ \t]?/);
      if (!bqMatch) break;
      hadBlockquote = true;
      lineStart += bqMatch[0].length;
    }

    // Strip callout header marker `[!TYPE][+-]? ` on first line of a callout
    if (hadBlockquote && ln === 0) {
      const calloutMatch = blockRawText
        .slice(lineStart, lineEnd)
        .match(/^\[![A-Za-z]+\][+-]?(?:[ \t]+|$)/);
      if (calloutMatch) {
        lineStart += calloutMatch[0].length;
      }
    }

    // Strip ATX heading prefix `# ` and optional closing ` ###`
    const atxMatch = blockRawText
      .slice(lineStart, lineEnd)
      .match(/^ {0,3}#{1,6}[ \t]+/);
    if (atxMatch) {
      lineStart += atxMatch[0].length;
      const trailHashMatch = blockRawText
        .slice(lineStart, lineEnd)
        .match(/[ \t]+#+[ \t]*$/);
      if (trailHashMatch) {
        lineEnd -= trailHashMatch[0].length;
      }
    } else {
      // Strip unordered/ordered list marker + optional GFM task marker
      const listMatch = blockRawText
        .slice(lineStart, lineEnd)
        .match(/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/);
      if (listMatch) {
        lineStart += listMatch[0].length;
        const taskMatch = blockRawText
          .slice(lineStart, lineEnd)
          .match(/^\[[ xX]\](?:[ \t]+|$)/);
        if (taskMatch) {
          lineStart += taskMatch[0].length;
        }
      }
    }

    if (isTableBlock) {
      // Trim outer pipes on table rows
      while (lineStart < lineEnd && (blockRawText[lineStart] === ' ' || blockRawText[lineStart] === '\t')) {
        lineStart++;
      }
      if (lineStart < lineEnd && blockRawText[lineStart] === '|') {
        lineStart++;
      }
      while (lineEnd > lineStart && (blockRawText[lineEnd - 1] === ' ' || blockRawText[lineEnd - 1] === '\t')) {
        lineEnd--;
      }
      if (lineEnd > lineStart && blockRawText[lineEnd - 1] === '|') {
        lineEnd--;
      }
    }

    emitInlineRange(lineStart, lineEnd);

    if (ln + 1 < lines.length) {
      pushChar(isTableBlock ? '\u0000' : '\n', line.contentEndChar);
    }
  }

  return { visibleText: chars.join(''), charMap };
}

/**
 * If a cross-inline match such as `hello **world` starts before an inline
 * delimiter and stops right before its matching closing delimiter, extend `to`
 * over the closing delimiter so replacing the match never leaves orphan syntax.
 */
function adjustUnbalancedClosingInlineMarker(
  raw: string,
  from: number,
  to: number
): { from: number; to: number } {
  const slice = raw.slice(from, to);
  let nextTo = to;
  for (const delim of ['**', '~~', '==', '__', '`', '*', '_']) {
    let count = 0;
    let idx = 0;
    while (idx < slice.length) {
      const found = slice.indexOf(delim, idx);
      if (found === -1) break;
      count++;
      idx = found + delim.length;
    }
    if ((count & 1) === 1 && raw.startsWith(delim, nextTo)) {
      nextTo += delim.length;
    }
  }
  return { from, to: nextTo };
}

function collectInlineRunRangesInElement(
  container: HTMLElement,
  query: string,
  caseSensitive: boolean,
  maxMatches: number
): Range[] {
  if (!query || maxMatches <= 0) return [];
  if (container.matches(READING_FIND_SKIP_SELECTOR)) return [];

  const ranges: Range[] = [];
  let runParts: string[] = [];
  let runNodes: Array<{ node: Text; start: number; end: number }> = [];
  let runLen = 0;

  const flushRun = () => {
    if (runLen === 0 || ranges.length >= maxMatches) {
      runParts = [];
      runNodes = [];
      runLen = 0;
      return;
    }
    const combined = runParts.join('');
    const spans = findRawUtf16Matches(
      combined,
      query,
      caseSensitive,
      maxMatches - ranges.length
    );
    if (spans.length > 0) {
      let nodeIdx = 0;
      for (let i = 0; i < spans.length; i++) {
        const span = spans[i];
        while (
          nodeIdx < runNodes.length - 1 &&
          runNodes[nodeIdx].end <= span.from
        ) {
          nodeIdx++;
        }
        const startSeg = runNodes[nodeIdx];
        let endIdx = nodeIdx;
        while (
          endIdx < runNodes.length - 1 &&
          runNodes[endIdx].end < span.to
        ) {
          endIdx++;
        }
        const endSeg = runNodes[endIdx];
        const range = document.createRange();
        range.setStart(
          startSeg.node,
          Math.max(0, Math.min(startSeg.node.data.length, span.from - startSeg.start))
        );
        range.setEnd(
          endSeg.node,
          Math.max(0, Math.min(endSeg.node.data.length, span.to - endSeg.start))
        );
        ranges.push(range);
      }
    }
    runParts = [];
    runNodes = [];
    runLen = 0;
  };

  const walk = (node: Node) => {
    if (ranges.length >= maxMatches) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const text = textNode.nodeValue ?? '';
      if (text.length > 0) {
        const start = runLen;
        runLen += text.length;
        runParts.push(text);
        runNodes.push({ node: textNode, start, end: runLen });
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (el !== container && el.matches(READING_FIND_SKIP_SELECTOR)) {
      return;
    }
    const isBoundary = el !== container && FIND_BLOCK_BOUNDARY_TAGS.has(el.tagName);
    if (isBoundary) {
      flushRun();
    }
    let child = el.firstChild;
    while (child && ranges.length < maxMatches) {
      walk(child);
      child = child.nextSibling;
    }
    if (isBoundary) {
      flushRun();
    }
  };

  walk(container);
  flushRun();
  return ranges;
}

function collectTextRangesInContainer(
  container: HTMLElement,
  query: string,
  caseSensitive: boolean,
  maxMatches = MAX_READING_FIND_MATCHES
): Range[] {
  return collectInlineRunRangesInElement(
    container,
    query,
    caseSensitive,
    maxMatches
  );
}

function collectReadingFindMatches(
  articleEl: HTMLElement,
  rawContent: string,
  query: string,
  caseSensitive: boolean,
  maxMatches = MAX_READING_FIND_MATCHES
): ReadingFindMatch[] {
  if (!query || maxMatches <= 0) return [];

  const lineSpans = computeRawLineCharSpans(rawContent);
  const fmEndLineIdx = findYamlFrontmatterEndLineIdx(lineSpans);
  const blockEls = articleEl.querySelectorAll<HTMLElement>(
    '.beread-prose > [data-bk-start][data-bk-end]'
  );

  if (blockEls.length === 0) {
    return collectInlineRunRangesInElement(
      articleEl,
      query,
      caseSensitive,
      maxMatches
    ).map((range) => ({ range, rawFrom: null, rawTo: null }));
  }

  const results: ReadingFindMatch[] = [];

  for (let b = 0; b < blockEls.length && results.length < maxMatches; b++) {
    const blockEl = blockEls[b];
    const remaining = maxMatches - results.length;
    const blockRanges = collectInlineRunRangesInElement(
      blockEl,
      query,
      caseSensitive,
      remaining
    );
    if (blockRanges.length === 0) {
      continue;
    }

    let rawBlockOffsets: Array<{ from: number; to: number }> | null = null;
    const proseEl = blockEl.parentElement;
    const segStartLine = proseEl ? Number(proseEl.dataset.segStartLine) : NaN;
    const bkStart = Number(blockEl.getAttribute('data-bk-start'));
    const bkEnd = Number(blockEl.getAttribute('data-bk-end'));

    if (
      Number.isInteger(segStartLine) &&
      Number.isInteger(bkStart) &&
      Number.isInteger(bkEnd) &&
      segStartLine >= 1 &&
      bkStart >= 0 &&
      bkEnd > bkStart
    ) {
      const absStartLine = segStartLine - 1 + bkStart;
      let absEndLine = Math.min(lineSpans.length, segStartLine - 1 + bkEnd);
      while (
        absEndLine > absStartLine + 1 &&
        lineSpans[absEndLine - 1]?.text.trim().length === 0
      ) {
        absEndLine--;
      }

      if (
        absStartLine > fmEndLineIdx &&
        absStartLine < lineSpans.length &&
        absEndLine > absStartLine
      ) {
        const blockRawStart = lineSpans[absStartLine].startChar;
        const blockRawEnd = lineSpans[absEndLine - 1].contentEndChar;
        const blockRawText = rawContent.slice(blockRawStart, blockRawEnd);
        const isCodeBlock =
          blockEl.classList.contains('beread-code-block') ||
          blockEl.tagName === 'PRE';
        const { visibleText, charMap } = mapRawMarkdownVisibleChars(
          blockRawText,
          isCodeBlock
        );
        const rawVisibleMatches = findRawUtf16Matches(
          visibleText,
          query,
          caseSensitive,
          blockRanges.length
        );
        rawBlockOffsets = rawVisibleMatches.map((m) => {
          const localFrom = charMap[m.from] ?? 0;
          const localTo = (charMap[m.to - 1] ?? localFrom) + 1;
          const adjusted = isCodeBlock
            ? { from: localFrom, to: localTo }
            : adjustUnbalancedClosingInlineMarker(
                blockRawText,
                localFrom,
                localTo
              );
          return {
            from: blockRawStart + adjusted.from,
            to: blockRawStart + adjusted.to,
          };
        });
      }
    }

    for (let i = 0; i < blockRanges.length; i++) {
      const mapped = rawBlockOffsets?.[i];
      results.push({
        range: blockRanges[i],
        rawFrom: mapped ? mapped.from : null,
        rawTo: mapped ? mapped.to : null,
      });
    }
  }

  return results;
}

function findReplaceableRawMatchesInDocument(
  rawContent: string,
  query: string,
  caseSensitive: boolean
): Array<{ rawFrom: number; rawTo: number }> {
  if (!query || !rawContent) return [];
  const lineSpans = computeRawLineCharSpans(rawContent);
  const fmEndLineIdx = findYamlFrontmatterEndLineIdx(lineSpans);
  const startChar =
    fmEndLineIdx >= 0 && fmEndLineIdx + 1 < lineSpans.length
      ? lineSpans[fmEndLineIdx + 1].startChar
      : fmEndLineIdx >= 0
        ? rawContent.length
        : 0;
  if (startChar >= rawContent.length) return [];

  const body = rawContent.slice(startChar);
  const bodyLines = computeRawLineCharSpans(body);
  const matches: Array<{ rawFrom: number; rawTo: number }> = [];

  let i = 0;
  while (i < bodyLines.length) {
    const openFence = parseFenceOpenLine(bodyLines[i].text);
    if (openFence) {
      let closeIdx = bodyLines.length - 1;
      for (let j = i + 1; j < bodyLines.length; j++) {
        if (
          isFenceCloseLine(bodyLines[j].text, openFence.char, openFence.length)
        ) {
          closeIdx = j;
          break;
        }
      }
      const chunkStart = bodyLines[i].startChar;
      const chunkEnd = bodyLines[closeIdx].contentEndChar;
      const chunkText = body.slice(chunkStart, chunkEnd);
      const { visibleText, charMap } = mapRawMarkdownVisibleChars(
        chunkText,
        true
      );
      const found = findRawUtf16Matches(
        visibleText,
        query,
        caseSensitive,
        Number.POSITIVE_INFINITY
      );
      for (let k = 0; k < found.length; k++) {
        const m = found[k];
        const localFrom = charMap[m.from] ?? 0;
        const localTo = (charMap[m.to - 1] ?? localFrom) + 1;
        matches.push({
          rawFrom: startChar + chunkStart + localFrom,
          rawTo: startChar + chunkStart + localTo,
        });
      }
      i = closeIdx + 1;
      continue;
    }

    const lineStart = bodyLines[i].startChar;
    const lineEnd = bodyLines[i].contentEndChar;
    const lineText = body.slice(lineStart, lineEnd);
    const { visibleText, charMap } = mapRawMarkdownVisibleChars(
      lineText,
      false
    );
    const found = findRawUtf16Matches(
      visibleText,
      query,
      caseSensitive,
      Number.POSITIVE_INFINITY
    );
    for (let k = 0; k < found.length; k++) {
      const m = found[k];
      const localFrom = charMap[m.from] ?? 0;
      const localTo = (charMap[m.to - 1] ?? localFrom) + 1;
      const adjusted = adjustUnbalancedClosingInlineMarker(
        lineText,
        localFrom,
        localTo
      );
      matches.push({
        rawFrom: startChar + lineStart + adjusted.from,
        rawTo: startChar + lineStart + adjusted.to,
      });
    }
    i++;
  }

  return matches;
}

interface CssHighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}

type CssHighlightCtorLike = new (...ranges: Range[]) => unknown;

function getCssHighlightApi(): {
  registry: CssHighlightRegistryLike;
  HighlightCtor: CssHighlightCtorLike;
} | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return null;
  const registry = (CSS as unknown as { highlights?: CssHighlightRegistryLike })
    .highlights;
  const HighlightCtor = (
    globalThis as unknown as { Highlight?: CssHighlightCtorLike }
  ).Highlight;
  if (
    !registry ||
    typeof registry.set !== 'function' ||
    typeof registry.delete !== 'function' ||
    typeof HighlightCtor !== 'function'
  ) {
    return null;
  }
  return { registry, HighlightCtor };
}

function clearCssFindHighlights(): void {
  const api = getCssHighlightApi();
  if (!api) return;
  api.registry.delete('beread-find');
  api.registry.delete('beread-find-current');
}

const readingFlashTimers = new WeakMap<HTMLElement, number>();

function flashReadingTargetElement(el: HTMLElement, durationMs = 1500): void {
  const prevTimer = readingFlashTimers.get(el);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
  }
  el.classList.remove('beread-line-flash');
  void el.offsetWidth;
  el.classList.add('beread-line-flash');
  const timerId = window.setTimeout(() => {
    el.classList.remove('beread-line-flash');
    readingFlashTimers.delete(el);
  }, durationMs);
  readingFlashTimers.set(el, timerId);
}

function findElementByIdInArticle(
  articleEl: HTMLElement,
  id: string
): HTMLElement | null {
  if (!id) return null;
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    const bySelector = articleEl.querySelector<HTMLElement>(
      `#${CSS.escape(id)}`
    );
    if (bySelector) return bySelector;
  }
  const candidates = articleEl.querySelectorAll<HTMLElement>('[id]');
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i].id === id) return candidates[i];
  }
  return null;
}

function findHeadingBySlugInArticle(
  articleEl: HTMLElement,
  slug: string
): HTMLElement | null {
  const trimmed = slug.trim();
  if (!trimmed) return null;
  const direct = findElementByIdInArticle(articleEl, trimmed);
  if (direct) return direct;
  const normalized = slugifyHeading(trimmed);
  if (normalized && normalized !== trimmed) {
    return findElementByIdInArticle(articleEl, normalized);
  }
  return null;
}

function findElementByLineInArticle(
  articleEl: HTMLElement,
  targetLine: number,
  allowClosestFallback: boolean
): HTMLElement | null {
  if (!Number.isFinite(targetLine) || targetLine < 1) return null;

  const best: {
    before: { el: HTMLElement; startLine: number } | null;
    overall: { el: HTMLElement; dist: number } | null;
  } = {
    before: null,
    overall: null,
  };

  const consider = (el: HTMLElement, startLine: number, endLine: number) => {
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return false;
    if (targetLine >= startLine && targetLine <= endLine) {
      return true;
    }
    if (startLine <= targetLine) {
      if (!best.before || startLine > best.before.startLine) {
        best.before = { el, startLine };
      }
    }
    const dist =
      targetLine < startLine ? startLine - targetLine : targetLine - endLine;
    if (!best.overall || dist < best.overall.dist) {
      best.overall = { el, dist };
    }
    return false;
  };

  // Check HTML blocks & prose blocks in document order
  const blockEls = articleEl.querySelectorAll<HTMLElement>(
    '.beread-html-block[data-start-line][data-end-line], .beread-prose > [data-bk-start][data-bk-end]'
  );
  for (let i = 0; i < blockEls.length; i++) {
    const el = blockEls[i];
    if (el.classList.contains('beread-html-block')) {
      const startLine = Number(el.getAttribute('data-start-line'));
      const endLine = Number(el.getAttribute('data-end-line'));
      if (consider(el, startLine, endLine)) {
        return el;
      }
    } else {
      const proseEl = el.parentElement;
      if (!proseEl) continue;
      const segStartLine = Number(proseEl.dataset.segStartLine);
      const bkStart = Number(el.getAttribute('data-bk-start'));
      const bkEnd = Number(el.getAttribute('data-bk-end'));
      if (
        !Number.isInteger(segStartLine) ||
        !Number.isInteger(bkStart) ||
        !Number.isInteger(bkEnd)
      ) {
        continue;
      }
      const startLine = segStartLine + bkStart;
      const endLine = Math.max(startLine, segStartLine + bkEnd - 1);
      if (consider(el, startLine, endLine)) {
        return el;
      }
    }
  }

  if (!allowClosestFallback) return null;
  if (best.before) return best.before.el;
  if (best.overall) return best.overall.el;
  return null;
}

function normalizeReplacementLineEndings(
  rawDoc: string,
  replacement: string
): string {
  if (!replacement.includes('\n') && !replacement.includes('\r')) {
    return replacement;
  }
  const hasCrlf = rawDoc.includes('\r\n');
  const lf = replacement.replace(/\r\n?/g, '\n');
  return hasCrlf ? lf.replace(/\n/g, '\r\n') : lf;
}

const EMPTY_RENDERED_BATCHES: ReadonlyArray<ReadonlyArray<RenderedItem>> = [];
const LARGE_FIND_DEBOUNCE_THRESHOLD = 20000;
const LARGE_FIND_DEBOUNCE_MS = 120;

interface ReadingDocumentBodyProps {
  itemBatches: ReadonlyArray<ReadonlyArray<RenderedItem>>;
  trailingRemoved: ActiveBlockDiffEntry[];
  isRenderComplete: boolean;
  activeFilePath: string;
  proseDocKey: string;
  surfaceMode: 'read' | 'edit';
  editingProseKey: string | null;
  editingNeighborClasses: {
    editingKeys: Set<string>;
    beforeKeys: Set<string>;
    afterKeys: Set<string>;
  };
  onProseHtmlApplied: (proseEl: HTMLElement) => void | (() => void);
  renderModifiedWrapper: (
    entry: ActiveBlockDiffEntry,
    body: React.ReactNode
  ) => React.ReactNode;
  resolveAssetUrl: (rawSrc: string) => string;
  onCommitTextEdit: (
    patch: SurgicalPatchRequest,
    label: string
  ) => void | Promise<void>;
  onAskAiForBlock: (
    slice: HtmlBlockSlice,
    focusedNodeText?: string | null
  ) => void;
  onOpenShadowLink: (href: string) => void;
}

const ReadingDocumentBody = React.memo<ReadingDocumentBodyProps>(
  ({
    itemBatches,
    trailingRemoved,
    isRenderComplete,
    activeFilePath,
    proseDocKey,
    surfaceMode,
    editingProseKey,
    editingNeighborClasses,
    onProseHtmlApplied,
    renderModifiedWrapper,
    resolveAssetUrl,
    onCommitTextEdit,
    onAskAiForBlock,
    onOpenShadowLink,
  }) => {
    const renderDocumentItem = (item: RenderedItem): React.ReactNode => {
      if (item.kind === 'prose-chunk') {
        const isEditingChunk = editingNeighborClasses.editingKeys.has(item.key);
        const isBeforeEditing = editingNeighborClasses.beforeKeys.has(item.key);
        const isAfterEditing = editingNeighborClasses.afterKeys.has(item.key);
        const chunkClasses = [
          'beread-prose',
          'beread-prose-chunk',
          item.isFirstChunk ? 'is-first-chunk' : 'is-continuation',
          item.isLastChunk ? 'is-last-chunk' : '',
          isEditingChunk ? 'is-editing' : '',
          isEditingChunk ? 'is-editing-chunk' : '',
          isBeforeEditing ? 'is-before-editing' : '',
          isAfterEditing ? 'is-after-editing' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const estimatedHeightPx = Math.max(
          48,
          item.blockCount * ESTIMATED_PX_PER_PROSE_BLOCK
        );

        return (
          <MemoizedProseHtml
            key={item.key}
            html={item.html}
            segStartLine={item.segStartLine}
            proseKey={item.proseKey}
            chunkKey={item.key}
            className={chunkClasses}
            estimatedHeightPx={estimatedHeightPx}
            frozen={isEditingChunk}
            docKey={proseDocKey}
            onHtmlApplied={onProseHtmlApplied}
          />
        );
      }

      if (item.kind === 'prose-split') {
        return (
          <React.Fragment key={item.key}>
            {item.parts.map((part) => {
              if (part.kind === 'removed') {
                return renderModifiedWrapper(
                  part.diffEntry,
                  <div className="beread-ai-removed-stub">已删除 1 段内容</div>
                );
              }
              if (part.kind === 'modified-prose') {
                return renderModifiedWrapper(
                  part.diffEntry,
                  <MemoizedProseHtml
                    html={part.html}
                    segStartLine={part.segStartLine}
                    proseKey={part.proseKey}
                    frozen={editingProseKey === part.proseKey}
                    docKey={proseDocKey}
                    onHtmlApplied={onProseHtmlApplied}
                  />
                );
              }
              const isEditingPart = editingNeighborClasses.editingKeys.has(part.key);
              const isBeforeEditing = editingNeighborClasses.beforeKeys.has(part.key);
              const isAfterEditing = editingNeighborClasses.afterKeys.has(part.key);
              const chunkClasses = [
                'beread-prose',
                'beread-prose-chunk',
                part.isFirstChunk ? 'is-first-chunk' : 'is-continuation',
                part.isLastChunk ? 'is-last-chunk' : '',
                isEditingPart ? 'is-editing' : '',
                isEditingPart ? 'is-editing-chunk' : '',
                isBeforeEditing ? 'is-before-editing' : '',
                isAfterEditing ? 'is-after-editing' : '',
              ]
                .filter(Boolean)
                .join(' ');
              const estimatedHeightPx = Math.max(
                48,
                part.blockCount * ESTIMATED_PX_PER_PROSE_BLOCK
              );
              return (
                <MemoizedProseHtml
                  key={part.key}
                  html={part.html}
                  segStartLine={part.segStartLine}
                  proseKey={part.proseKey}
                  chunkKey={part.key}
                  className={chunkClasses}
                  estimatedHeightPx={estimatedHeightPx}
                  frozen={isEditingPart}
                  docKey={proseDocKey}
                  onHtmlApplied={onProseHtmlApplied}
                />
              );
            })}
          </React.Fragment>
        );
      }

      const htmlEl = (
        <Suspense
          key={item.key}
          fallback={
            <div
              className="beread-html-block"
              data-block-id={item.slice.blockId}
              style={{ minHeight: 48 }}
            />
          }
        >
          <LazyHtmlBlockElement
            filePath={activeFilePath}
            slice={item.slice}
            editable={surfaceMode === 'edit'}
            bridgeCss={shadowBridgeCss}
            resolveAssetUrl={resolveAssetUrl}
            onCommitTextEdit={onCommitTextEdit}
            onAskAiForBlock={onAskAiForBlock}
            onOpenLink={onOpenShadowLink}
          />
        </Suspense>
      );

      if (item.matchingDiff) {
        return renderModifiedWrapper(item.matchingDiff, htmlEl);
      }
      return htmlEl;
    };

    // Emit one flat keyed array so items promoted from appended batches into
    // initialItems on same-file edits keep their DOM nodes mounted in place.
    const nodes: React.ReactNode[] = [];
    for (let b = 0; b < itemBatches.length; b++) {
      const batch = itemBatches[b];
      for (let i = 0; i < batch.length; i++) {
        nodes.push(renderDocumentItem(batch[i]));
      }
    }

    return (
      <>
        {nodes}
        {isRenderComplete &&
          trailingRemoved.map((entry) =>
            renderModifiedWrapper(
              entry,
              <div className="beread-ai-removed-stub">已删除 1 段内容</div>
            )
          )}
      </>
    );
  }
);
ReadingDocumentBody.displayName = 'ReadingDocumentBody';

const ReadingSurfaceInner: React.FC<ReadingSurfaceProps> = ({
  onOpenAiSidebar,
  surfaceMode = 'read',
  beforeModeChangeRef,
  previewDebounceMs,
}) => {
  const blockEditorCommitRef = useRef<(() => Promise<boolean>) | null>(null);
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const vaultTree = useVaultStore((s) => s.tree);
  const activeFilePath = useVaultStore((s) => s.activePath);
  const debounceMs =
    previewDebounceMs && previewDebounceMs > 0 ? previewDebounceMs : 0;
  // In debounced split-preview mode, avoid subscribing directly to store content so
  // SourceEditor keystrokes do not re-render ReadingSurface until the debounce settles.
  const directContent = useVaultStore((s) =>
    debounceMs > 0 ? null : s.content
  );
  const [debouncedPreview, setDebouncedPreview] = useState<{
    path: string | null;
    content: string;
  }>(() => ({
    path: activeFilePath,
    content: useVaultStore.getState().content,
  }));

  useEffect(() => {
    if (debounceMs <= 0) return;

    let timerId: number | null = null;
    const syncImmediate = (path: string | null, nextContent: string) => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      setDebouncedPreview((prev) =>
        prev.path === path && prev.content === nextContent
          ? prev
          : { path, content: nextContent }
      );
    };

    const initial = useVaultStore.getState();
    syncImmediate(initial.activePath, initial.content);

    const unsubscribe = useVaultStore.subscribe((state, prevState) => {
      if (state.activePath !== prevState.activePath) {
        syncImmediate(state.activePath, state.content);
        return;
      }
      if (state.content === prevState.content) {
        return;
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      const targetPath = state.activePath;
      const targetContent = state.content;
      timerId = window.setTimeout(() => {
        timerId = null;
        setDebouncedPreview((prev) =>
          prev.path === targetPath && prev.content === targetContent
            ? prev
            : { path: targetPath, content: targetContent }
        );
      }, debounceMs);
    });

    return () => {
      unsubscribe();
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [debounceMs, activeFilePath]);

  const renderContent =
    debounceMs > 0
      ? debouncedPreview.path === activeFilePath
        ? debouncedPreview.content
        : useVaultStore.getState().content
      : (directContent ?? '');
  const applyHtmlBlockPatch = useVaultStore((s) => s.applyHtmlBlockPatch);
  const applyBlockPatch = useVaultStore((s) => s.applyBlockPatch);
  const selectFile = useVaultStore((s) => s.selectFile);
  const colorMode = useVaultStore((s) => s.colorMode);
  const colorModeRef = useRef(colorMode);
  colorModeRef.current = colorMode;
  const openFolderPicker = useVaultStore((s) => s.openFolderPicker);
  const createNote = useVaultStore((s) => s.createNote);
  const pendingScrollTarget = useVaultStore((s) => s.pendingScrollTarget);
  const clearPendingScrollTarget = useVaultStore(
    (s) => s.clearPendingScrollTarget
  );
  const inPageFind = useVaultStore((s) => s.inPageFind);
  const setInPageFindReplace = useVaultStore((s) => s.setInPageFindReplace);
  const closeInPageFind = useVaultStore((s) => s.closeInPageFind);
  const lastEditStatus = useVaultStore((s) => s.statusMessage);
  const statusMessageSeq = useVaultStore((s) => s.statusMessageSeq);
  const addContextChip = useAgentStore((s) => s.addContextChip);
  const turnDiffsByTurnId = useAgentStore((s) => s.turnDiffsByTurnId);
  const rejectBlock = useAgentStore((s) => s.rejectBlock);
  const acceptBlock = useAgentStore((s) => s.acceptBlock);
  const capsuleOpen = useAgentStore((s) => s.capsuleOpen);
  const setCapsuleOpen = useAgentStore((s) => s.setCapsuleOpen);
  const capsuleActiveTurnId = useAgentStore((s) => s.capsuleActiveTurnId);

  // Outline TOC & In-Page Find state (primary Reading view when debounceMs === 0)
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const activeHeadingRafRef = useRef<number | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [findReplaceText, setFindReplaceText] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findActiveIndex, setFindActiveIndex] = useState(-1);
  const [findMatchCount, setFindMatchCount] = useState(0);
  const [findScrollSeq, setFindScrollSeq] = useState(0);
  const [findRangesVersion, setFindRangesVersion] = useState(0);
  const findMatchesRef = useRef<ReadingFindMatch[]>([]);
  const findRangesQueryKeyRef = useRef('');
  const pendingFindAdvanceAfterRawOffsetRef = useRef<number | null>(null);
  const prevFindMatchCountRef = useRef(0);
  const lastAppliedFindScrollKeyRef = useRef('');
  const shouldForceScrollOnMatchesRef = useRef(false);

  const [toastState, setToastState] = useState<ToastState | null>(null);
  const [comparingDiffKeys, setComparingDiffKeys] = useState<
    Record<string, boolean>
  >({});
  const [editingBlock, setEditingBlock] = useState<EditingBlockState | null>(
    null
  );
  const [editError, setEditError] = useState<string | null>(null);
  const editErrorRef = useRef<string | null>(null);
  editErrorRef.current = editError;
  const [isSavingBlock, setIsSavingBlock] = useState(false);
  const isSavingBlockRef = useRef(false);
  isSavingBlockRef.current = isSavingBlock;
  const [isBlockEditorDirty, setIsBlockEditorDirty] = useState(false);

  useEffect(() => {
    if (!editingBlock) {
      setIsBlockEditorDirty(false);
    }
  }, [editingBlock]);

  useEffect(() => {
    const hasPending =
      isSavingBlock || Boolean(editingBlock && (isBlockEditorDirty || editError));
    useAppMetaStore.getState().setHasPendingBlockEdit(hasPending);
  }, [isSavingBlock, editingBlock, isBlockEditorDirty, editError]);

  useEffect(() => {
    return () => {
      useAppMetaStore.getState().setHasPendingBlockEdit(false);
    };
  }, []);

  // Mode 1 (read) Scheme D spotlight state: targets, union box, pulse, edge resize, quote, capsule, pill, margin dot
  const rawUid = useId();
  const spotlightOwnerId = useMemo(
    () => rawUid.replace(/[^a-zA-Z0-9_-]/g, ''),
    [rawUid]
  );
  const [spotlightTargets, setSpotlightTargets] = useState<SpotlightTarget[]>(
    []
  );
  const [spotlightBox, setSpotlightBox] = useState<SpotlightBox | null>(null);
  const [lockPulseSeq, setLockPulseSeq] = useState(0);
  const [isLassoDragging, setIsLassoDragging] = useState(false);
  const [isSpotlightSnapping, setIsSpotlightSnapping] = useState(false);
  const [edgeResizeBox, setEdgeResizeBox] = useState<SpotlightBox | null>(null);
  const [edgeResizeEdge, setEdgeResizeEdge] = useState<'top' | 'bottom' | null>(
    null
  );
  const [edgeResizeCount, setEdgeResizeCount] = useState(0);
  const isEdgeResizing = edgeResizeEdge !== null;
  const [attachedQuote, setAttachedQuote] = useState<string>('');
  const [attachedQuoteRange, setAttachedQuoteRange] = useState<{
    startLine?: number;
    endLine?: number;
  } | null>(null);
  const [capsuleTop, setCapsuleTop] = useState<number>(24);
  const [quoteAnchorTop, setQuoteAnchorTop] = useState<number | null>(null);
  const [capsuleFocusSeq, setCapsuleFocusSeq] = useState(0);
  const [capsuleInputResetSeq, setCapsuleInputResetSeq] = useState(0);
  const [marginDot, setMarginDot] = useState<MarginDotState | null>(null);
  const [textSelPill, setTextSelPill] = useState<TextSelPillState | null>(null);
  const [isSpotlightAnimPaused, setIsSpotlightAnimPaused] = useState(false);

  // Mode 2 deferred block-to-block switch trigger
  const [deferredOpenSeq, setDeferredOpenSeq] = useState(0);

  const toastTimerRef = useRef<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const lassoMarqueeRef = useRef<HTMLDivElement>(null);
  const lassoBadgeRef = useRef<HTMLSpanElement>(null);
  const spotlightPlateRef = useRef<HTMLDivElement>(null);
  const spotlightFrameRef = useRef<HTMLDivElement>(null);
  const edgeResizeBadgeTextRef = useRef<HTMLSpanElement>(null);
  const liveEdgeBoxRef = useRef<SpotlightBox | null>(null);
  const liveEdgeCountRef = useRef<number>(0);
  const spotlightBoxRef = useRef<SpotlightBox | null>(spotlightBox);
  spotlightBoxRef.current = spotlightBox;
  const lassoCleanupRef = useRef<(() => void) | null>(null);
  const marqueeCandidateActiveRef = useRef(false);
  const edgeResizeCleanupRef = useRef<(() => void) | null>(null);
  const marqueeSnapTimerRef = useRef<number | null>(null);
  const spotlightSnapTimerRef = useRef<number | null>(null);
  const isLassoDraggingRef = useRef(false);
  const isEdgeResizingRef = useRef(false);
  isEdgeResizingRef.current = isEdgeResizing;
  const justFinishedEdgeDragRef = useRef(false);
  const capsuleOpenRef = useRef(capsuleOpen);
  capsuleOpenRef.current = capsuleOpen;
  const spotlightTargetsRef = useRef(spotlightTargets);
  spotlightTargetsRef.current = spotlightTargets;
  const textSelPillRef = useRef(textSelPill);
  textSelPillRef.current = textSelPill;
  const attachedQuoteRef = useRef(attachedQuote);
  attachedQuoteRef.current = attachedQuote;
  const hoverMoveRafRef = useRef<number | null>(null);
  const latestHoverPosRef = useRef<{
    clientX: number;
    clientY: number;
    target: EventTarget | null;
  } | null>(null);
  const lastHoveredBlockElRef = useRef<HTMLElement | null>(null);
  const isRestoringScrollRef = useRef(false);
  const pendingScrollRestoreRef = useRef<{ path: string; top: number } | null>(
    null
  );
  const pendingModeAnchorRef = useRef<ModeSwitchViewportAnchor | null>(null);
  const prevScrollRestoreContextRef = useRef<{
    path: string | null;
    hasContent: boolean;
  }>({
    path: null,
    hasContent: false,
  });
  const scrollRestoreBatchTickRef = useRef(0);
  const lastRenderedProgressRef = useRef<{
    path: string | null;
    renderedBlocks: number;
    renderedItemsCount: number;
  }>({
    path: null,
    renderedBlocks: 0,
    renderedItemsCount: 0,
  });
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const editingBlockRef = useRef<EditingBlockState | null>(null);
  editingBlockRef.current = editingBlock;
  const surfaceModeRef = useRef<'read' | 'edit'>(surfaceMode);
  surfaceModeRef.current = surfaceMode;
  const prevSurfaceModeRef = useRef<'read' | 'edit'>(surfaceMode);
  const hljsObserverRef = useRef<IntersectionObserver | null>(null);
  const pendingObservePreElsRef = useRef<Set<HTMLElement>>(new Set());
  const inFlightHljsElsRef = useRef<WeakSet<HTMLElement>>(new WeakSet());
  const richMediaObserverRef = useRef<IntersectionObserver | null>(null);
  const pendingObserveRichMediaElsRef = useRef<Set<HTMLElement>>(new Set());
  const visibleMermaidElsRef = useRef<Set<HTMLElement>>(new Set());
  const headingObserverRef = useRef<IntersectionObserver | null>(null);
  const pendingObserveHeadingElsRef = useRef<Set<HTMLElement>>(new Set());
  const observedHeadingsRef = useRef<HTMLElement[]>([]);
  const headingBandStateRef = useRef<Map<HTMLElement, 'above' | 'in' | 'below'>>(
    new Map()
  );

  // Nested list fold state per activePath (reset synchronously before child useLayoutEffect)
  const foldedListItemsRef = useRef<Set<string>>(new Set());
  const lastFoldPathRef = useRef<string | null>(activeFilePath);
  if (lastFoldPathRef.current !== activeFilePath) {
    lastFoldPathRef.current = activeFilePath;
    foldedListItemsRef.current.clear();
  }

  // Spotlight hit id set ref for syncing freshly mounted prose chunks
  const spotlightDomActiveRef = useRef(false);
  const spotlightHitIdsRef = useRef<Set<string>>(new Set());
  const spotlightHitIds = useMemo(
    () => new Set(spotlightTargets.map((t) => t.id)),
    [spotlightTargets]
  );
  spotlightHitIdsRef.current = spotlightHitIds;

  // Mode 2 safe block-to-block switching refs
  const pendingSwitchCandidateRef = useRef<{
    target: PendingEditTarget;
    startX: number;
    startY: number;
  } | null>(null);
  const pendingEditTargetRef = useRef<PendingEditTarget | null>(null);
  const deferredOpenTargetRef = useRef<PendingEditTarget | null>(null);
  const handledSwitchOnPointerUpRef = useRef(false);
  const switchPointerUpCleanupRef = useRef<(() => void) | null>(null);

  const getEffectiveRichMediaColorMode = useCallback((): 'light' | 'dark' => {
    if (typeof document !== 'undefined') {
      const attr = document.documentElement.getAttribute('data-color-mode');
      if (attr === 'dark' || attr === 'light') {
        return attr;
      }
    }
    return colorModeRef.current === 'dark' ? 'dark' : 'light';
  }, []);

  const recomputeActiveHeadingFromObserverState = useCallback(() => {
    const headings = observedHeadingsRef.current;
    const states = headingBandStateRef.current;
    let writeIdx = 0;
    let firstConnectedId: string | null = null;
    let currentId: string | null = null;

    for (let i = 0; i < headings.length; i++) {
      const h = headings[i];
      if (!h.isConnected) {
        headingObserverRef.current?.unobserve(h);
        states.delete(h);
        continue;
      }
      if (writeIdx !== i) {
        headings[writeIdx] = h;
      }
      writeIdx++;
      if (firstConnectedId === null && h.id) {
        firstConnectedId = h.id;
      }
      const bandState = states.get(h);
      if (bandState === 'above' || bandState === 'in') {
        currentId = h.id || currentId;
      }
    }
    headings.length = writeIdx;

    const resolvedId = currentId ?? firstConnectedId;
    setActiveHeadingId((prev) => (prev === resolvedId ? prev : resolvedId));
  }, []);

  const registerObservedHeading = useCallback(
    (observer: IntersectionObserver, el: HTMLElement) => {
      const list = observedHeadingsRef.current;
      if (list.length === 0) {
        list.push(el);
        observer.observe(el);
        return;
      }
      const last = list[list.length - 1];
      if (last === el) return;
      if (
        last.isConnected &&
        (last.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      ) {
        list.push(el);
        observer.observe(el);
        return;
      }

      // Prune disconnected entries and binary-search document insertion position
      // (only reached when a middle chunk re-renders in place).
      let writeIdx = 0;
      for (let i = 0; i < list.length; i++) {
        const cur = list[i];
        if (!cur.isConnected) {
          observer.unobserve(cur);
          headingBandStateRef.current.delete(cur);
          continue;
        }
        if (cur === el) {
          if (writeIdx !== i) {
            const origLen = list.length;
            for (let k = i; k < origLen; k++) {
              const tailEl = list[k];
              if (tailEl.isConnected) {
                list[writeIdx++] = tailEl;
              } else {
                observer.unobserve(tailEl);
                headingBandStateRef.current.delete(tailEl);
              }
            }
            list.length = writeIdx;
          }
          return;
        }
        if (writeIdx !== i) {
          list[writeIdx] = cur;
        }
        writeIdx++;
      }
      list.length = writeIdx;

      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (
          (list[mid].compareDocumentPosition(el) &
            Node.DOCUMENT_POSITION_FOLLOWING) !==
          0
        ) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      list.splice(lo, 0, el);
      observer.observe(el);
    },
    []
  );

  const triggerAsyncCodeHighlight = useCallback((preEl: HTMLElement) => {
    if (
      !preEl.isConnected ||
      !preEl.hasAttribute('data-hljs-lang') ||
      inFlightHljsElsRef.current.has(preEl)
    ) {
      return;
    }
    inFlightHljsElsRef.current.add(preEl);
    void highlightCodeBlockElementAsync(preEl).finally(() => {
      inFlightHljsElsRef.current.delete(preEl);
    });
  }, []);

  const observeProseCodeBlocks = useCallback(
    (proseEl: HTMLElement) => {
      const codeBlocks = proseEl.querySelectorAll<HTMLElement>(
        'pre[data-hljs-lang]'
      );
      if (codeBlocks.length === 0) return;

      if (typeof IntersectionObserver === 'undefined') {
        for (let i = 0; i < codeBlocks.length; i++) {
          triggerAsyncCodeHighlight(codeBlocks[i]);
        }
        return;
      }

      const observer = hljsObserverRef.current;
      if (observer) {
        for (let i = 0; i < codeBlocks.length; i++) {
          if (!inFlightHljsElsRef.current.has(codeBlocks[i])) {
            observer.observe(codeBlocks[i]);
          }
        }
        return;
      }

      for (let i = 0; i < codeBlocks.length; i++) {
        if (!inFlightHljsElsRef.current.has(codeBlocks[i])) {
          pendingObservePreElsRef.current.add(codeBlocks[i]);
        }
      }
    },
    [triggerAsyncCodeHighlight]
  );

  const observeProseRichMedia = useCallback(
    (proseEl: HTMLElement) => {
      const mediaNodes = proseEl.querySelectorAll<HTMLElement>(
        '.beread-math-pending[data-math-src], .beread-mermaid-pending[data-mermaid-src]'
      );
      if (mediaNodes.length === 0) return;

      if (typeof IntersectionObserver === 'undefined') {
        void hydrateRichMediaInContainer(
          proseEl,
          getEffectiveRichMediaColorMode()
        );
        return;
      }

      const observer = richMediaObserverRef.current;
      if (observer) {
        for (let i = 0; i < mediaNodes.length; i++) {
          observer.observe(mediaNodes[i]);
        }
        return;
      }

      for (let i = 0; i < mediaNodes.length; i++) {
        pendingObserveRichMediaElsRef.current.add(mediaNodes[i]);
      }
    },
    [getEffectiveRichMediaColorMode]
  );

  const observeProseHeadings = useCallback(
    (proseEl: HTMLElement) => {
      if (debounceMs > 0 || typeof IntersectionObserver === 'undefined') return;
      const headings = proseEl.querySelectorAll<HTMLElement>(
        'h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]'
      );
      const observer = headingObserverRef.current;
      if (headings.length === 0) {
        if (observer && observedHeadingsRef.current.length > 0) {
          recomputeActiveHeadingFromObserverState();
        }
        return;
      }

      if (observer) {
        for (let i = 0; i < headings.length; i++) {
          registerObservedHeading(observer, headings[i]);
        }
        return;
      }

      for (let i = 0; i < headings.length; i++) {
        pendingObserveHeadingElsRef.current.add(headings[i]);
      }
    },
    [
      debounceMs,
      registerObservedHeading,
      recomputeActiveHeadingFromObserverState,
    ]
  );

  const resolveAssetUrl = useCallback(
    (rawSrc: string) =>
      resolveLocalAssetUrl(rawSrc, activeFilePath ?? '', vaultPath),
    [activeFilePath, vaultPath]
  );

  const resolveWikilinkAsset = useCallback(
    (rawTarget: string) => {
      if (vaultTree.length > 0) {
        const resolved = resolveWikilinkTarget(
          rawTarget,
          '',
          vaultTree,
          activeFilePath ?? '',
          vaultPath
        );
        if (resolved.exists && resolved.path) {
          return resolveLocalAssetUrl(
            resolved.path,
            activeFilePath ?? '',
            vaultPath
          );
        }
      }
      return resolveLocalAssetUrl(rawTarget, activeFilePath ?? '', vaultPath);
    },
    [vaultTree, activeFilePath, vaultPath]
  );

  const isNoteResolved = useCallback(
    (rawTarget: string): boolean => {
      const trimmed = rawTarget.trim();
      if (!trimmed) return true;
      return resolveWikilinkTarget(
        trimmed,
        '',
        vaultTree,
        activeFilePath ?? '',
        vaultPath
      ).exists;
    },
    [vaultTree, activeFilePath, vaultPath]
  );

  const fileRevisionSeq = useVaultStore((s) => s.fileRevisionSeq);
  const wikilinkScope = getVaultTreeScopeId(vaultTree);
  const proseDocKey = `${activeFilePath ?? ''}\0${vaultPath}\0${wikilinkScope}`;
  const embedCacheScopeKey = `${proseDocKey}\0${fileRevisionSeq}`;

  const embedContentCacheRef = useRef<Map<string, Promise<string | null>>>(
    new Map()
  );
  const prevEmbedCacheKeyRef = useRef(embedCacheScopeKey);
  if (prevEmbedCacheKeyRef.current !== embedCacheScopeKey) {
    prevEmbedCacheKeyRef.current = embedCacheScopeKey;
    embedContentCacheRef.current = new Map();
  }

  const hydrateEmbedCardsInProse = useCallback(
    (proseEl: HTMLElement, tableDisposers: Array<() => void>): (() => void) => {
      const cards = proseEl.querySelectorAll<HTMLElement>('.beread-embed-card');
      if (cards.length === 0) {
        return () => {};
      }

      let cancelled = false;
      const cardTableDisposers = new Map<HTMLElement, Array<() => void>>();

      const clearCardTables = (cardEl: HTMLElement) => {
        const prev = cardTableDisposers.get(cardEl);
        if (prev) {
          for (let i = 0; i < prev.length; i++) {
            prev[i]();
          }
          cardTableDisposers.delete(cardEl);
        }
      };

      const renderMissingState = (
        cardEl: HTMLElement,
        bodyEl: HTMLElement,
        message: string
      ) => {
        clearCardTables(cardEl);
        cardEl.classList.add('is-missing');
        cardEl.removeAttribute('data-embed-truncated');
        const missingEl = document.createElement('div');
        missingEl.className = 'beread-embed-missing';
        missingEl.textContent = message;
        bodyEl.replaceChildren(missingEl);
      };

      const renderResolvedContent = (
        cardEl: HTMLElement,
        bodyEl: HTMLElement,
        targetPath: string,
        targetLabel: string,
        heading: string,
        rawContent: string | null,
        expandFull = cardEl.getAttribute('data-embed-expanded') === 'true'
      ) => {
        if (cancelled || !cardEl.isConnected || !bodyEl.isConnected) {
          return;
        }
        if (rawContent === null) {
          renderMissingState(
            cardEl,
            bodyEl,
            targetLabel ? `未找到笔记「${targetLabel}」` : '无法加载目标笔记'
          );
          return;
        }

        cardEl.setAttribute('data-embed-resolved-path', targetPath);

        const extracted = extractEmbedMarkdownExcerpt(rawContent, heading);
        if (extracted.missingHeading) {
          renderMissingState(cardEl, bodyEl, `未找到章节「#${heading}」`);
          return;
        }

        const sourceMd = expandFull ? extracted.fullMarkdown : extracted.markdown;
        const flattened = flattenNestedNoteEmbeds(sourceMd);
        if (!flattened.trim()) {
          clearCardTables(cardEl);
          cardEl.classList.remove('is-missing');
          cardEl.removeAttribute('data-embed-truncated');
          bodyEl.innerHTML = '';
          return;
        }

        const embedResolveWikilinkAsset = (rawTarget: string): string => {
          if (vaultTree.length > 0) {
            const resolvedAsset = resolveWikilinkTarget(
              rawTarget,
              '',
              vaultTree,
              targetPath,
              vaultPath
            );
            if (resolvedAsset.exists && resolvedAsset.path) {
              return resolveLocalAssetUrl(
                resolvedAsset.path,
                targetPath,
                vaultPath
              );
            }
          }
          return resolveLocalAssetUrl(rawTarget, targetPath, vaultPath);
        };

        const embedIsNoteResolved = (rawTarget: string): boolean => {
          const trimmedTarget = rawTarget.trim();
          if (!trimmedTarget) return true;
          return resolveWikilinkTarget(
            trimmedTarget,
            '',
            vaultTree,
            targetPath,
            vaultPath
          ).exists;
        };

        const renderedHtml = renderMarkdownProse(flattened, {
          resolveAssetUrl: (rawSrc: string) =>
            resolveLocalAssetUrl(rawSrc, targetPath, vaultPath),
          resolveWikilinkAsset: embedResolveWikilinkAsset,
          isNoteResolved: embedIsNoteResolved,
          stripFrontmatter: true,
          deferCodeHighlight: false,
        });

        if (cancelled || !cardEl.isConnected || !bodyEl.isConnected) {
          return;
        }

        clearCardTables(cardEl);
        cardEl.classList.remove('is-missing');
        cardEl.setAttribute(
          'data-embed-truncated',
          extracted.truncated && !expandFull ? 'true' : 'false'
        );
        bodyEl.innerHTML = renderedHtml;

        if (extracted.truncated) {
          const footerEl = document.createElement('div');
          footerEl.className = 'beread-embed-truncation';
          const hintEl = document.createElement('span');
          hintEl.className = 'beread-embed-truncation-hint';
          hintEl.textContent = expandFull
            ? '正在展示完整嵌入内容'
            : '内容较长，已折叠后续段落';
          const toggleBtn = document.createElement('button');
          toggleBtn.type = 'button';
          toggleBtn.className = 'beread-embed-expand-btn';
          toggleBtn.textContent = expandFull ? '收起预览' : '展开完整内容';
          toggleBtn.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const nextExpanded = !expandFull;
            cardEl.setAttribute('data-embed-expanded', String(nextExpanded));
            renderResolvedContent(
              cardEl,
              bodyEl,
              targetPath,
              targetLabel,
              heading,
              rawContent,
              nextExpanded
            );
          });
          footerEl.append(hintEl, toggleBtn);
          bodyEl.appendChild(footerEl);
        }

        const nestedTables = bodyEl.querySelectorAll<HTMLElement>(
          '.beread-table-frame'
        );
        const disposers: Array<() => void> = [];
        for (let t = 0; t < nestedTables.length; t++) {
          disposers.push(attachSmartTableFrame(nestedTables[t]));
        }
        if (disposers.length > 0) {
          cardTableDisposers.set(cardEl, disposers);
        }
      };

      const storeState = useVaultStore.getState();
      for (let i = 0; i < cards.length; i++) {
        const cardEl = cards[i];
        // Single-level depth guard: never hydrate nested embed cards.
        if (cardEl.parentElement?.closest('.beread-embed-card')) {
          continue;
        }
        const bodyEl =
          cardEl.querySelector<HTMLElement>(':scope > .beread-embed-body') ??
          cardEl.querySelector<HTMLElement>('.beread-embed-body');
        if (!bodyEl) continue;

        const target = (cardEl.getAttribute('data-embed-target') ?? '').trim();
        const heading = (cardEl.getAttribute('data-embed-heading') ?? '').trim();

        const resolved = resolveWikilinkTarget(
          target,
          heading,
          vaultTree,
          activeFilePath ?? '',
          vaultPath
        );

        if (!resolved.exists || !resolved.path) {
          renderMissingState(
            cardEl,
            bodyEl,
            target ? `未找到笔记「${target}」` : '未找到目标笔记'
          );
          continue;
        }

        const targetPath = resolved.path;
        if (targetPath === activeFilePath) {
          renderResolvedContent(
            cardEl,
            bodyEl,
            targetPath,
            target,
            heading,
            storeState.content
          );
          continue;
        }

        const openBgTab = storeState.tabDocs[targetPath];
        if (openBgTab?.loaded) {
          renderResolvedContent(
            cardEl,
            bodyEl,
            targetPath,
            target,
            heading,
            openBgTab.content
          );
          continue;
        }

        const cache = embedContentCacheRef.current;
        let loadPromise = cache.get(targetPath);
        if (!loadPromise) {
          loadPromise = readDocument(targetPath)
            .then((doc) => doc.content)
            .catch(() => null);
          cache.set(targetPath, loadPromise);
        }

        void loadPromise.then((rawContent) => {
          renderResolvedContent(
            cardEl,
            bodyEl,
            targetPath,
            target,
            heading,
            rawContent
          );
        });
      }

      return () => {
        cancelled = true;
        cardTableDisposers.forEach((disposers) => {
          for (let i = 0; i < disposers.length; i++) {
            disposers[i]();
          }
        });
        cardTableDisposers.clear();
        void tableDisposers;
      };
    },
    [vaultTree, activeFilePath, vaultPath]
  );

  // Refresh mounted note embed cards immediately when external or background files change.
  const prevAppliedRevSeqRef = useRef(fileRevisionSeq);
  useEffect(() => {
    if (prevAppliedRevSeqRef.current === fileRevisionSeq) {
      return;
    }
    prevAppliedRevSeqRef.current = fileRevisionSeq;
    embedContentCacheRef.current = new Map();
    const articleEl = articleRef.current;
    if (!articleEl) return;
    if (!articleEl.querySelector('.beread-embed-card')) return;
    const dispose = hydrateEmbedCardsInProse(articleEl, []);
    return dispose;
  }, [fileRevisionSeq, hydrateEmbedCardsInProse]);

  const handleProseHtmlApplied = useCallback(
    (proseEl: HTMLElement) => {
      observeProseCodeBlocks(proseEl);
      observeProseRichMedia(proseEl);
      observeProseHeadings(proseEl);
      restoreFoldedListItemsInProse(proseEl, foldedListItemsRef.current);

      const tableDisposers: Array<() => void> = [];
      const tableFrames = proseEl.querySelectorAll<HTMLElement>(
        '.beread-table-frame'
      );
      for (let i = 0; i < tableFrames.length; i++) {
        tableDisposers.push(attachSmartTableFrame(tableFrames[i]));
      }

      const disposeEmbeds = hydrateEmbedCardsInProse(proseEl, tableDisposers);

      const hitIds = spotlightHitIdsRef.current;
      if (surfaceModeRef.current === 'read' && hitIds.size > 0) {
        spotlightDomActiveRef.current = true;
        const articleElForSync = articleRef.current;
        const trackedState = articleElForSync
          ? spotlightDomStateByArticle.get(articleElForSync)
          : undefined;
        const isChunkEl = proseEl.classList.contains('beread-prose-chunk');
        const proseKey = proseEl.dataset.proseKey ?? '';
        let chunkHitCount = 0;
        const children = proseEl.children;
        for (let i = 0; i < children.length; i++) {
          const child = children[i];
          if (!(child instanceof HTMLElement)) continue;
          const bkStart = child.getAttribute('data-bk-start');
          const bkEnd = child.getAttribute('data-bk-end');
          if (bkStart === null || bkEnd === null) continue;
          const id = `prose:${proseKey}:${bkStart}:${bkEnd}`;
          if (hitIds.has(id)) {
            child.setAttribute('data-spotlight-hit', 'true');
            chunkHitCount++;
            if (trackedState) {
              const existing = trackedState.hitElsById.get(id);
              if (existing) {
                if (!existing.includes(child)) existing.push(child);
              } else {
                trackedState.hitElsById.set(id, [child]);
              }
            }
          } else {
            child.removeAttribute('data-spotlight-hit');
          }
        }
        if (isChunkEl) {
          proseEl.classList.toggle('has-spotlight-hit', chunkHitCount > 0);
          if (trackedState) {
            if (chunkHitCount > 0) {
              trackedState.chunkHitCount.set(proseEl, chunkHitCount);
            } else {
              trackedState.chunkHitCount.delete(proseEl);
            }
          }
        }
        if (!isEdgeResizingRef.current && !isLassoDraggingRef.current) {
          const articleEl = articleElForSync;
          if (articleEl) {
            const union = measureSpotlightUnionBox(articleEl);
            setSpotlightBox((prev) =>
              sameSpotlightBox(prev, union) ? prev : union
            );
            if (union && capsuleOpenRef.current) {
              const nextTop = Math.max(
                12,
                Math.round(union.top + union.height + 16)
              );
              setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
            }
          }
        }
      }

      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        disposeEmbeds();
        for (let i = 0; i < tableDisposers.length; i++) {
          tableDisposers[i]();
        }
        tableDisposers.length = 0;
      };
    },
    [
      observeProseCodeBlocks,
      observeProseRichMedia,
      observeProseHeadings,
      hydrateEmbedCardsInProse,
    ]
  );

  // Lazily syntax-highlight fenced code blocks as they approach the reading viewport.
  useEffect(() => {
    if (!activeFilePath) {
      pendingObservePreElsRef.current.clear();
      return;
    }

    if (typeof IntersectionObserver === 'undefined') {
      pendingObservePreElsRef.current.forEach((preEl) => {
        triggerAsyncCodeHighlight(preEl);
      });
      pendingObservePreElsRef.current.clear();
      return;
    }

    const queue: HTMLElement[] = [];
    const queuedSet = new Set<HTMLElement>();
    let queueHead = 0;
    let rafId: number | null = null;
    let disposed = false;

    const flushHighlightQueue = () => {
      rafId = null;
      if (disposed) return;

      const sliceStart = performance.now();
      while (queueHead < queue.length) {
        const preEl = queue[queueHead++];
        queuedSet.delete(preEl);
        if (
          preEl.isConnected &&
          preEl.hasAttribute('data-hljs-lang') &&
          !inFlightHljsElsRef.current.has(preEl)
        ) {
          triggerAsyncCodeHighlight(preEl);
        }
        if (performance.now() - sliceStart >= HLJS_SLICE_BUDGET_MS) {
          break;
        }
      }

      if (queueHead < queue.length) {
        if (queueHead > 64) {
          queue.splice(0, queueHead);
          queueHead = 0;
        }
        rafId = window.requestAnimationFrame(flushHighlightQueue);
      } else {
        queue.length = 0;
        queueHead = 0;
      }
    };

    const scheduleFlush = () => {
      if (disposed || rafId !== null) return;
      rafId = window.requestAnimationFrame(flushHighlightQueue);
    };

    const observer = new IntersectionObserver(
      (entries) => {
        let added = false;
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (!entry.isIntersecting) continue;
          const target = entry.target;
          observer.unobserve(target);
          if (
            target instanceof HTMLElement &&
            target.hasAttribute('data-hljs-lang') &&
            !queuedSet.has(target) &&
            !inFlightHljsElsRef.current.has(target)
          ) {
            queuedSet.add(target);
            queue.push(target);
            added = true;
          }
        }
        if (added) {
          scheduleFlush();
        }
      },
      {
        root: scrollContainerRef.current,
        rootMargin: '1000px 0px',
      }
    );

    hljsObserverRef.current = observer;
    // Scan already-mounted prose blocks too, in case child useLayoutEffects ran
    // before the previous file's observer disconnected.
    const existingPreEls = articleRef.current?.querySelectorAll<HTMLElement>(
      'pre[data-hljs-lang]'
    );
    if (existingPreEls) {
      for (let i = 0; i < existingPreEls.length; i++) {
        if (!inFlightHljsElsRef.current.has(existingPreEls[i])) {
          observer.observe(existingPreEls[i]);
        }
      }
    }
    pendingObservePreElsRef.current.forEach((preEl) => {
      if (preEl.isConnected && !inFlightHljsElsRef.current.has(preEl)) {
        observer.observe(preEl);
      }
    });
    pendingObservePreElsRef.current.clear();

    return () => {
      disposed = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      queue.length = 0;
      queuedSet.clear();
      observer.disconnect();
      if (hljsObserverRef.current === observer) {
        hljsObserverRef.current = null;
      }
      pendingObservePreElsRef.current.clear();
    };
  }, [activeFilePath, triggerAsyncCodeHighlight]);

  // Lazily hydrate pending KaTeX and Mermaid placeholders as they approach the reading viewport.
  useEffect(() => {
    if (!activeFilePath) {
      pendingObserveRichMediaElsRef.current.clear();
      visibleMermaidElsRef.current.clear();
      return;
    }

    if (typeof IntersectionObserver === 'undefined') {
      const effectiveMode = getEffectiveRichMediaColorMode();
      pendingObserveRichMediaElsRef.current.forEach((el) => {
        if (el.isConnected) {
          void hydrateRichMediaElement(el, effectiveMode);
        }
      });
      pendingObserveRichMediaElsRef.current.clear();
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const effectiveMode = getEffectiveRichMediaColorMode();
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const target = entry.target;
          if (!(target instanceof HTMLElement)) continue;
          if (!target.isConnected) {
            observer.unobserve(target);
            visibleMermaidElsRef.current.delete(target);
            continue;
          }

          if (target.hasAttribute('data-mermaid-src')) {
            if (entry.isIntersecting) {
              visibleMermaidElsRef.current.add(target);
              const needsThemeUpdate =
                target.classList.contains('beread-mermaid-rendered') &&
                target.getAttribute('data-mermaid-theme') !== effectiveMode;
              if (
                target.classList.contains('beread-mermaid-pending') ||
                target.hasAttribute('data-mermaid-stale') ||
                needsThemeUpdate
              ) {
                target.removeAttribute('data-mermaid-stale');
                target.classList.add('beread-mermaid-pending');
                void hydrateRichMediaElement(target, effectiveMode);
              }
            } else {
              visibleMermaidElsRef.current.delete(target);
            }
            continue;
          }

          if (entry.isIntersecting && target.hasAttribute('data-math-src')) {
            observer.unobserve(target);
            if (target.classList.contains('beread-math-pending')) {
              void hydrateRichMediaElement(target, effectiveMode);
            }
          }
        }
      },
      {
        root: scrollContainerRef.current,
        rootMargin: '800px 0px',
      }
    );

    richMediaObserverRef.current = observer;
    const existingMediaEls = articleRef.current?.querySelectorAll<HTMLElement>(
      '.beread-math-pending[data-math-src], .beread-mermaid-block[data-mermaid-src]'
    );
    if (existingMediaEls) {
      for (let i = 0; i < existingMediaEls.length; i++) {
        observer.observe(existingMediaEls[i]);
      }
    }
    pendingObserveRichMediaElsRef.current.forEach((el) => {
      if (el.isConnected) {
        observer.observe(el);
      }
    });
    pendingObserveRichMediaElsRef.current.clear();

    return () => {
      observer.disconnect();
      if (richMediaObserverRef.current === observer) {
        richMediaObserverRef.current = null;
      }
      pendingObserveRichMediaElsRef.current.clear();
      visibleMermaidElsRef.current.clear();
    };
  }, [activeFilePath, getEffectiveRichMediaColorMode]);

  // Re-theme visible rendered or in-flight Mermaid diagrams when colorMode or
  // `<html data-color-mode>` flips, and mark offscreen diagrams stale for lazy re-render.
  useEffect(() => {
    if (!activeFilePath) return;

    const applyMermaidTheme = () => {
      const articleEl = articleRef.current;
      if (!articleEl) return;

      const effectiveColorMode = getEffectiveRichMediaColorMode();
      const mermaidEls = articleEl.querySelectorAll<HTMLElement>(
        '.beread-mermaid-block[data-mermaid-src]'
      );
      if (mermaidEls.length === 0) return;

      if (typeof IntersectionObserver === 'undefined') {
        let needsHydrate = false;
        for (let i = 0; i < mermaidEls.length; i++) {
          const el = mermaidEls[i];
          const upToDate =
            el.classList.contains('beread-mermaid-rendered') &&
            !el.classList.contains('beread-mermaid-pending') &&
            el.getAttribute('data-mermaid-theme') === effectiveColorMode;
          if (upToDate) {
            el.removeAttribute('data-mermaid-stale');
            continue;
          }
          el.removeAttribute('data-mermaid-stale');
          el.classList.add('beread-mermaid-pending');
          needsHydrate = true;
        }
        if (
          needsHydrate ||
          articleEl.querySelector('.beread-math-pending, .beread-mermaid-pending')
        ) {
          void hydrateRichMediaInContainer(articleEl, effectiveColorMode);
        }
        return;
      }

      for (let i = 0; i < mermaidEls.length; i++) {
        const el = mermaidEls[i];
        const upToDate =
          el.classList.contains('beread-mermaid-rendered') &&
          !el.classList.contains('beread-mermaid-pending') &&
          el.getAttribute('data-mermaid-theme') === effectiveColorMode;
        if (upToDate) {
          el.removeAttribute('data-mermaid-stale');
          continue;
        }
        if (visibleMermaidElsRef.current.has(el)) {
          el.removeAttribute('data-mermaid-stale');
          el.classList.add('beread-mermaid-pending');
          // hydrateRichMediaElement bumps mermaidElementRenderSeq so any stale
          // in-flight render from the previous theme is ignored on completion.
          void hydrateRichMediaElement(el, effectiveColorMode);
        } else if (
          el.classList.contains('beread-mermaid-rendered') ||
          el.classList.contains('beread-mermaid-pending')
        ) {
          el.setAttribute('data-mermaid-stale', 'true');
          richMediaObserverRef.current?.observe(el);
        }
      }
    };

    applyMermaidTheme();

    if (
      typeof MutationObserver === 'undefined' ||
      typeof document === 'undefined' ||
      !document.documentElement
    ) {
      return;
    }

    const themeObserver = new MutationObserver(() => {
      applyMermaidTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-color-mode'],
    });

    return () => {
      themeObserver.disconnect();
    };
  }, [activeFilePath, colorMode, getEffectiveRichMediaColorMode]);

  // Track active TOC heading via IntersectionObserver without calling getBoundingClientRect on offscreen chunks.
  useEffect(() => {
    if (debounceMs > 0 || !activeFilePath) {
      pendingObserveHeadingElsRef.current.clear();
      observedHeadingsRef.current = [];
      headingBandStateRef.current.clear();
      setActiveHeadingId((prev) => (prev === null ? prev : null));
      return;
    }

    if (typeof IntersectionObserver === 'undefined') {
      return;
    }

    observedHeadingsRef.current = [];
    headingBandStateRef.current.clear();

    const observer = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const target = entry.target;
          if (!(target instanceof HTMLElement)) continue;
          if (!target.isConnected) {
            observer.unobserve(target);
            headingBandStateRef.current.delete(target);
            continue;
          }
          if (entry.isIntersecting) {
            headingBandStateRef.current.set(target, 'in');
          } else {
            const rootTop = entry.rootBounds?.top ?? 0;
            const state =
              entry.boundingClientRect.top <= rootTop ? 'above' : 'below';
            headingBandStateRef.current.set(target, state);
          }
        }
        recomputeActiveHeadingFromObserverState();
      },
      {
        root: scrollContainerRef.current,
        rootMargin: '0px 0px -80% 0px',
        threshold: 0,
      }
    );

    headingObserverRef.current = observer;
    const existingHeadings = articleRef.current?.querySelectorAll<HTMLElement>(
      'h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]'
    );
    if (existingHeadings) {
      for (let i = 0; i < existingHeadings.length; i++) {
        registerObservedHeading(observer, existingHeadings[i]);
      }
    }
    pendingObserveHeadingElsRef.current.forEach((h) => {
      if (h.isConnected) {
        registerObservedHeading(observer, h);
      }
    });
    pendingObserveHeadingElsRef.current.clear();

    if (observedHeadingsRef.current.length === 0) {
      setActiveHeadingId((prev) => (prev === null ? prev : null));
    }

    return () => {
      observer.disconnect();
      if (headingObserverRef.current === observer) {
        headingObserverRef.current = null;
      }
      pendingObserveHeadingElsRef.current.clear();
      observedHeadingsRef.current = [];
      headingBandStateRef.current.clear();
    };
  }, [
    activeFilePath,
    debounceMs,
    registerObservedHeading,
    recomputeActiveHeadingFromObserverState,
  ]);

  const showToast = useCallback(
    (message: string, tone: 'info' | 'error' = 'info') => {
      setToastState({ message, tone });
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = window.setTimeout(
        () => {
          setToastState(null);
          toastTimerRef.current = null;
        },
        tone === 'error' ? 4500 : 2400
      );
    },
    []
  );

  useEffect(() => {
    if (lastEditStatus) {
      showToast(
        lastEditStatus,
        isErrorStatusMessage(lastEditStatus) ? 'error' : 'info'
      );
    }
  }, [lastEditStatus, statusMessageSeq, showToast]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (marqueeSnapTimerRef.current !== null) {
        window.clearTimeout(marqueeSnapTimerRef.current);
      }
      if (spotlightSnapTimerRef.current !== null) {
        window.clearTimeout(spotlightSnapTimerRef.current);
      }
      if (hoverMoveRafRef.current !== null) {
        window.cancelAnimationFrame(hoverMoveRafRef.current);
        hoverMoveRafRef.current = null;
      }
      latestHoverPosRef.current = null;
      lassoCleanupRef.current?.();
      edgeResizeCleanupRef.current?.();
      switchPointerUpCleanupRef.current?.();
      syncGlobalSpotlightDataset(spotlightOwnerId, null);
      teardownEditorPortal(editingBlockRef.current);
    };
  }, [spotlightOwnerId]);

  const assetScope = useMemo(() => {
    const path = activeFilePath ?? '';
    if (path.startsWith('demo://')) {
      return `${vaultPath ?? ''}\0demo://`;
    }
    const lastSlash = path.lastIndexOf('/');
    const dir = lastSlash > 0 ? path.slice(0, lastSlash) : path;
    return `${vaultPath ?? ''}\0${dir}`;
  }, [activeFilePath, vaultPath]);

  const segments = useMemo(() => {
    if (activeFilePath) {
      const cached = documentSegmentsCache.get(activeFilePath);
      if (cached && cached.content === renderContent) {
        return cached.segments;
      }
    }
    const parsed = segmentMarkdownDocument(renderContent);
    if (activeFilePath) {
      documentSegmentsCache.set(activeFilePath, {
        content: renderContent,
        segments: parsed,
      });
    }
    return parsed;
  }, [activeFilePath, renderContent]);

  // Lazily compute UTF-8 line byte spans for the rendered snapshot (AI diffs, renderPlan).
  const getRenderLineByteIndex = useMemo(() => {
    let localCached: LineByteIndex | null = null;
    return (): LineByteIndex => {
      if (localCached) return localCached;
      if (activeFilePath) {
        const hit = documentLineByteIndexCache.get(activeFilePath);
        if (hit && hit.content === renderContent) {
          localCached = hit.index;
          return localCached;
        }
      }
      const computed = computeLineByteSpans(renderContent);
      if (activeFilePath) {
        documentLineByteIndexCache.set(activeFilePath, {
          content: renderContent,
          index: computed,
        });
      }
      localCached = computed;
      return computed;
    };
  }, [activeFilePath, renderContent]);

  // Always compute byte spans against the latest live store content for edits, saves,
  // and Ask AI range resolution so debounced preview content can never produce stale offsets.
  const getLiveLineByteIndex = useCallback((): LineByteIndex => {
    const state = useVaultStore.getState();
    const livePath = state.activePath;
    const liveContent = state.content;
    if (livePath) {
      const hit = documentLineByteIndexCache.get(livePath);
      if (hit && hit.content === liveContent) {
        return hit.index;
      }
    }
    const computed = computeLineByteSpans(liveContent);
    if (livePath) {
      documentLineByteIndexCache.set(livePath, {
        content: liveContent,
        index: computed,
      });
    }
    return computed;
  }, []);

  // Pick the latest turn's block diffs that match the active document and still align with its bytes.
  const activeFileDiffs = useMemo<ActiveBlockDiffEntry[]>(() => {
    if (!activeFilePath) return [];
    const entries = Object.entries(turnDiffsByTurnId);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [turnId, fileDiffs] = entries[i];
      const matched = fileDiffs.find((fd) =>
        matchesDiffPath(fd.path, fd.relPath, activeFilePath, vaultPath ?? '')
      );
      if (matched && matched.diffs.length > 0) {
        const { bytes: contentBytes } = getRenderLineByteIndex();
        const aligned: ActiveBlockDiffEntry[] = [];
        matched.diffs.forEach((rawDiff, arrayIndex) => {
          const diff = rawDiff as DiffItemWithLines;
          if (isDiffAlignedWithBytes(diff, contentBytes)) {
            aligned.push({
              key: `${turnId}:${diff.blockId ?? arrayIndex}`,
              turnId,
              filePath: matched.path,
              arrayIndex,
              diff,
            });
          }
        });
        if (aligned.length > 0) {
          return aligned;
        }
      }
    }
    return [];
  }, [activeFilePath, vaultPath, turnDiffsByTurnId, getRenderLineByteIndex]);

  // Build the initial synchronous slice (~1-2 screens / ~60 top-level blocks on file switch,
  // or preserving the previously rendered progress on same-file content updates) and queue
  // remaining segments/chunks for time-sliced background rendering so large documents
  // reach first paint quickly without blocking WKWebView or collapsing on edits.
  const latestRenderPlan = useMemo<DocumentRenderPlan>(() => {
    const consumedDiffKeys = new Set<string>();
    const initialItems: RenderedItem[] = [];
    const pendingTasks: PendingRenderTask[] = [];
    const keyCounts = new Map<string, number>();
    const docHeadingSlugger = createHeadingSlugger();

    const prevProgress = lastRenderedProgressRef.current;
    const isSameFile = Boolean(
      activeFilePath && prevProgress.path === activeFilePath
    );
    const syncBlockBudget = isSameFile
      ? Math.max(INITIAL_SYNC_BLOCK_BUDGET, prevProgress.renderedBlocks)
      : INITIAL_SYNC_BLOCK_BUDGET;
    const minSyncItemCount = isSameFile ? prevProgress.renderedItemsCount : 0;

    let syncBlocks = 0;

    const withinSyncBudget = () =>
      syncBlocks < syncBlockBudget || initialItems.length < minSyncItemCount;
    const canRenderSync = () =>
      pendingTasks.length === 0 && withinSyncBudget();

    const lineByteIndexForDiffs =
      activeFileDiffs.length > 0 ? getRenderLineByteIndex() : null;

    segments.forEach((segment, idx) => {
      if (isFrontmatterSegment(segment)) {
        // Silently hide YAML frontmatter in Read Mode while keeping
        // subsequent segments' startLine/endLine & byte offsets intact.
        return;
      }

      if (segment.kind === 'markdown') {
        let segStartByte = 0;
        let segEndByte = 0;
        let segDiffs: ActiveBlockDiffEntry[] = [];

        if (lineByteIndexForDiffs) {
          const { bytes: contentBytes, lines: lineByteSpans } =
            lineByteIndexForDiffs;
          segStartByte =
            lineByteSpans[segment.startLine - 1]?.startByte ?? 0;
          segEndByte =
            lineByteSpans[segment.endLine - 1]?.endByte ?? contentBytes.length;
          const segNextStartByte =
            segment.endLine < lineByteSpans.length
              ? lineByteSpans[segment.endLine].startByte
              : contentBytes.length;
          const maxSegEndByte = Math.max(segEndByte, segNextStartByte);

          segDiffs = activeFileDiffs
            .filter((entry) => {
              const { newStartByte, newEndByte, kind } = entry.diff;
              if (kind === 'removed') {
                return (
                  newStartByte >= segStartByte && newStartByte <= maxSegEndByte
                );
              }
              const trimmedEndByte = trimTrailingNewlineBytes(
                contentBytes,
                newStartByte,
                newEndByte
              );
              return (
                newStartByte >= segStartByte &&
                newStartByte < maxSegEndByte &&
                trimmedEndByte <= maxSegEndByte
              );
            })
            .sort((a, b) => a.diff.newStartByte - b.diff.newStartByte);
        }

        if (segDiffs.length === 0) {
          if (canRenderSync()) {
            const {
              references,
              refDefsHash,
              footnotes,
              footnoteDefsHash,
              slices,
            } = analyzeAndSliceMarkdownSegment(segment.content);

            let sliceIndex = 0;
            let chunkSeq = 0;
            let hasEmittedChunk = false;

            while (sliceIndex < slices.length && withinSyncBudget()) {
              const slice = slices[sliceIndex];
              const chunks = renderProseSourceSliceCached(
                slice.content,
                resolveAssetUrl,
                assetScope,
                {
                  deferCodeHighlight: true,
                  stripFrontmatter: false,
                  maxBlocksPerChunk: PROSE_BLOCKS_PER_CHUNK,
                  references,
                  refDefsHash,
                  footnotes,
                  footnoteDefsHash,
                  resolveWikilinkAsset,
                  isNoteResolved,
                  wikilinkScope,
                  headingSlugger: docHeadingSlugger,
                }
              );
              const sliceStartLine = segment.startLine + slice.startLineOffset;
              for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
                const chunk = chunks[cIdx];
                const keyBase =
                  chunks.length === 1
                    ? `pc-${hashString(slice.content)}`
                    : `pc-${hashString(chunk.html)}`;
                const chunkKey = allocateStableKey(keyCounts, keyBase);
                initialItems.push({
                  kind: 'prose-chunk',
                  key: chunkKey,
                  proseKey: chunkKey,
                  segStartLine: sliceStartLine,
                  chunkIndex: chunkSeq++,
                  isFirstChunk: !hasEmittedChunk,
                  isLastChunk:
                    sliceIndex === slices.length - 1 &&
                    cIdx === chunks.length - 1,
                  blockCount: chunk.blockCount,
                  html: chunk.html,
                });
                hasEmittedChunk = true;
                syncBlocks += chunk.blockCount;
              }
              sliceIndex++;
            }

            if (sliceIndex < slices.length) {
              pendingTasks.push({
                kind: 'prose-slices-remaining',
                segStartLine: segment.startLine,
                slices,
                references,
                refDefsHash,
                footnotes,
                footnoteDefsHash,
                nextSliceIndex: sliceIndex,
                hasEmittedChunk,
              });
            }
          } else {
            pendingTasks.push({
              kind: 'prose-unparsed',
              segStartLine: segment.startLine,
              content: segment.content,
            });
          }
          return;
        }

        segDiffs.forEach((entry) => {
          consumedDiffKeys.add(entry.key);
        });

        if (canRenderSync() && lineByteIndexForDiffs) {
          const { parts, blockCount } = renderDiffSplitParts(
            idx,
            segStartByte,
            segEndByte,
            segment.content,
            segDiffs,
            lineByteIndexForDiffs.bytes,
            lineByteIndexForDiffs.lines,
            resolveAssetUrl,
            resolveWikilinkAsset,
            isNoteResolved,
            assetScope,
            wikilinkScope,
            docHeadingSlugger,
            keyCounts
          );
          const splitKey = allocateStableKey(
            keyCounts,
            `ps-${hashString(segment.content)}`
          );
          initialItems.push({
            kind: 'prose-split',
            key: splitKey,
            blockCount,
            parts,
          });
          syncBlocks += blockCount;
        } else {
          pendingTasks.push({
            kind: 'prose-split',
            segIdx: idx,
            segStartByte,
            segEndByte,
            segContent: segment.content,
            segDiffs,
          });
        }
        return;
      }

      const matchingHtmlDiff = activeFileDiffs.find((entry) => {
        if (entry.diff.kind === 'removed') return false;
        return (
          entry.diff.newStartByte < segment.slice.fileEndByte &&
          entry.diff.newEndByte > segment.slice.fileStartByte
        );
      });
      if (matchingHtmlDiff) {
        consumedDiffKeys.add(matchingHtmlDiff.key);
      }

      if (canRenderSync()) {
        const htmlKey = allocateStableKey(
          keyCounts,
          `html-${hashString(segment.slice.rawHtml)}`
        );
        initialItems.push({
          kind: 'html',
          key: htmlKey,
          slice: segment.slice,
          matchingDiff: matchingHtmlDiff,
        });
        syncBlocks += HTML_BLOCK_WEIGHT;
      } else {
        pendingTasks.push({
          kind: 'html',
          slice: segment.slice,
          matchingDiff: matchingHtmlDiff,
        });
      }
    });

    const trailingRemoved = activeFileDiffs.filter(
      (entry) =>
        entry.diff.kind === 'removed' && !consumedDiffKeys.has(entry.key)
    );

    return {
      initialItems,
      pendingTasks,
      trailingRemoved,
      initialKeyCounts: keyCounts,
      initialHeadingSlugger: docHeadingSlugger.clone(),
    };
  }, [
    activeFilePath,
    segments,
    activeFileDiffs,
    getRenderLineByteIndex,
    resolveAssetUrl,
    resolveWikilinkAsset,
    isNoteResolved,
    assetScope,
    wikilinkScope,
  ]);

  // While a block editor is open, keep rendering the plan it was opened in.
  // Rebuilding (external file update, AI diff refresh) would unmount the chunk
  // hosting the editor portal and strand the draft. The editor's own save path
  // detects the conflict (hash check) and keeps the draft for retry.
  const lockedPlanRef = useRef<DocumentRenderPlan>(latestRenderPlan);
  if (!editingBlock) lockedPlanRef.current = latestRenderPlan;
  const renderPlan = editingBlock ? lockedPlanRef.current : latestRenderPlan;

  const [appendedState, setAppendedState] = useState<{
    plan: DocumentRenderPlan;
    batches: ReadonlyArray<ReadonlyArray<RenderedItem>>;
    itemCount: number;
    complete: boolean;
  }>(() => ({
    plan: renderPlan,
    batches: EMPTY_RENDERED_BATCHES,
    itemCount: 0,
    complete: renderPlan.pendingTasks.length === 0,
  }));

  const isCurrentPlanState = appendedState.plan === renderPlan;
  const appendedBatches = isCurrentPlanState
    ? appendedState.batches
    : EMPTY_RENDERED_BATCHES;
  const appendedItemCount = isCurrentPlanState ? appendedState.itemCount : 0;
  const isRenderComplete = isCurrentPlanState
    ? appendedState.complete
    : renderPlan.pendingTasks.length === 0;

  // Store initial and progressively appended batches without O(K^2) flat array copies.
  const itemBatches = useMemo<ReadonlyArray<ReadonlyArray<RenderedItem>>>(
    () =>
      appendedBatches.length === 0
        ? [renderPlan.initialItems]
        : [renderPlan.initialItems, ...appendedBatches],
    [renderPlan.initialItems, appendedBatches]
  );
  const renderedItemsCount = renderPlan.initialItems.length + appendedItemCount;

  useLayoutEffect(() => {
    if (!activeFilePath) {
      lastRenderedProgressRef.current = {
        path: null,
        renderedBlocks: 0,
        renderedItemsCount: 0,
      };
      return;
    }
    let renderedBlocks = 0;
    for (let b = 0; b < itemBatches.length; b++) {
      const batch = itemBatches[b];
      for (let i = 0; i < batch.length; i++) {
        renderedBlocks += getRenderedItemBlockWeight(batch[i]);
      }
    }
    lastRenderedProgressRef.current = {
      path: activeFilePath,
      renderedBlocks,
      renderedItemsCount,
    };
  }, [activeFilePath, itemBatches, renderedItemsCount]);

  // Stream remaining chunks & segments in ~8ms slices (max 3 HTML blocks per batch),
  // yielding an animation frame between batches. Clears stale appendedState when done
  // with no pending tasks so previous long documents are not retained in memory.
  useEffect(() => {
    if (renderPlan.pendingTasks.length === 0) {
      setAppendedState((prev) =>
        prev.plan === renderPlan && prev.itemCount === 0 && prev.complete
          ? prev
          : {
              plan: renderPlan,
              batches: EMPTY_RENDERED_BATCHES,
              itemCount: 0,
              complete: true,
            }
      );
      return;
    }

    const tasks = renderPlan.pendingTasks;
    const scheduler = createBatchScheduler();
    const batchKeyCounts = new Map(renderPlan.initialKeyCounts);
    const batchHeadingSlugger = renderPlan.initialHeadingSlugger.clone();
    let cancelled = false;
    let taskIdx = 0;
    let activeSlices: {
      segStartLine: number;
      slices: ProseSourceSlice[];
      references?: MarkdownReferenceMap;
      refDefsHash: string;
      footnotes?: MarkdownFootnoteMap;
      footnoteDefsHash: string;
      nextSliceIdx: number;
      hasEmittedChunk: boolean;
      chunkSeq: number;
    } | null = null;
    const batches: RenderedItem[][] = [];
    let appendedCount = 0;

    const runBatch = () => {
      if (cancelled) return;

      const batchStart = performance.now();
      const batchProduced: RenderedItem[] = [];
      let htmlBlocksInBatch = 0;

      while (taskIdx < tasks.length || activeSlices !== null) {
        if (activeSlices !== null) {
          const slice = activeSlices.slices[activeSlices.nextSliceIdx];
          const chunks = renderProseSourceSliceCached(
            slice.content,
            resolveAssetUrl,
            assetScope,
            {
              deferCodeHighlight: true,
              stripFrontmatter: false,
              maxBlocksPerChunk: PROSE_BLOCKS_PER_CHUNK,
              references: activeSlices.references,
              refDefsHash: activeSlices.refDefsHash,
              footnotes: activeSlices.footnotes,
              footnoteDefsHash: activeSlices.footnoteDefsHash,
              resolveWikilinkAsset,
              isNoteResolved,
              wikilinkScope,
              headingSlugger: batchHeadingSlugger,
            }
          );
          const sliceStartLine =
            activeSlices.segStartLine + slice.startLineOffset;
          const isLastSlice =
            activeSlices.nextSliceIdx === activeSlices.slices.length - 1;
          for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
            const chunk = chunks[cIdx];
            const keyBase =
              chunks.length === 1
                ? `pc-${hashString(slice.content)}`
                : `pc-${hashString(chunk.html)}`;
            const chunkKey = allocateStableKey(batchKeyCounts, keyBase);
            batchProduced.push({
              kind: 'prose-chunk',
              key: chunkKey,
              proseKey: chunkKey,
              segStartLine: sliceStartLine,
              chunkIndex: activeSlices.chunkSeq++,
              isFirstChunk: !activeSlices.hasEmittedChunk,
              isLastChunk: isLastSlice && cIdx === chunks.length - 1,
              blockCount: chunk.blockCount,
              html: chunk.html,
            });
            activeSlices.hasEmittedChunk = true;
          }
          activeSlices.nextSliceIdx++;
          if (activeSlices.nextSliceIdx >= activeSlices.slices.length) {
            activeSlices = null;
          }
        } else {
          const task = tasks[taskIdx];
          taskIdx++;

          if (task.kind === 'html') {
            const key = allocateStableKey(
              batchKeyCounts,
              `html-${hashString(task.slice.rawHtml)}`
            );
            batchProduced.push({
              kind: 'html',
              key,
              slice: task.slice,
              matchingDiff: task.matchingDiff,
            });
            htmlBlocksInBatch++;
          } else if (task.kind === 'prose-split') {
            const { bytes: contentBytes, lines: lineByteSpans } =
              getRenderLineByteIndex();
            const { parts, blockCount } = renderDiffSplitParts(
              task.segIdx,
              task.segStartByte,
              task.segEndByte,
              task.segContent,
              task.segDiffs,
              contentBytes,
              lineByteSpans,
              resolveAssetUrl,
              resolveWikilinkAsset,
              isNoteResolved,
              assetScope,
              wikilinkScope,
              batchHeadingSlugger,
              batchKeyCounts
            );
            const splitKey = allocateStableKey(
              batchKeyCounts,
              `ps-${hashString(task.segContent)}`
            );
            batchProduced.push({
              kind: 'prose-split',
              key: splitKey,
              blockCount,
              parts,
            });
          } else if (task.kind === 'prose-slices-remaining') {
            if (task.nextSliceIndex < task.slices.length) {
              activeSlices = {
                segStartLine: task.segStartLine,
                slices: task.slices,
                references: task.references,
                refDefsHash: task.refDefsHash,
                footnotes: task.footnotes,
                footnoteDefsHash: task.footnoteDefsHash,
                nextSliceIdx: task.nextSliceIndex,
                hasEmittedChunk: task.hasEmittedChunk,
                chunkSeq: task.nextSliceIndex,
              };
            }
          } else if (task.kind === 'prose-unparsed') {
            const {
              references,
              refDefsHash,
              footnotes,
              footnoteDefsHash,
              slices,
            } = analyzeAndSliceMarkdownSegment(task.content);
            if (slices.length > 0) {
              activeSlices = {
                segStartLine: task.segStartLine,
                slices,
                references,
                refDefsHash,
                footnotes,
                footnoteDefsHash,
                nextSliceIdx: 0,
                hasEmittedChunk: false,
                chunkSeq: 0,
              };
            }
          }
        }

        if (
          htmlBlocksInBatch >= MAX_HTML_BLOCKS_PER_BATCH ||
          performance.now() - batchStart >= BATCH_TIME_BUDGET_MS
        ) {
          break;
        }
      }

      if (cancelled) return;

      const done = taskIdx >= tasks.length && activeSlices === null;
      if (batchProduced.length > 0) {
        batches.push(batchProduced);
        appendedCount += batchProduced.length;
        setAppendedState({
          plan: renderPlan,
          batches: batches.slice(),
          itemCount: appendedCount,
          complete: done,
        });
      } else if (done) {
        setAppendedState({
          plan: renderPlan,
          batches: batches.slice(),
          itemCount: appendedCount,
          complete: true,
        });
      }

      if (!done) {
        scheduler.schedule(runBatch);
      }
    };

    scheduler.schedule(runBatch);

    return () => {
      cancelled = true;
      scheduler.cancel();
    };
  }, [
    renderPlan,
    getRenderLineByteIndex,
    resolveAssetUrl,
    resolveWikilinkAsset,
    isNoteResolved,
    assetScope,
    wikilinkScope,
  ]);

  const activeHtmlSlicesById = useMemo(() => {
    const map = new Map<string, HtmlBlockSlice>();
    for (const seg of segments) {
      if (seg.kind === 'html') {
        map.set(`${seg.slice.blockId}:${seg.slice.startLine}`, seg.slice);
        if (!map.has(seg.slice.blockId)) {
          map.set(seg.slice.blockId, seg.slice);
        }
      }
    }
    return map;
  }, [segments]);

  const clearSpotlightFrameOnly = useCallback(() => {
    if (marqueeSnapTimerRef.current !== null) {
      window.clearTimeout(marqueeSnapTimerRef.current);
      marqueeSnapTimerRef.current = null;
    }
    if (lassoMarqueeRef.current) {
      lassoMarqueeRef.current.classList.remove('is-snapping');
      lassoMarqueeRef.current.style.opacity = '';
      lassoMarqueeRef.current.style.display = 'none';
    }
    if (spotlightSnapTimerRef.current !== null) {
      window.clearTimeout(spotlightSnapTimerRef.current);
      spotlightSnapTimerRef.current = null;
    }
    setIsSpotlightSnapping(false);
    setSpotlightTargets((prev) => (prev.length === 0 ? prev : []));
    setSpotlightBox(null);
    setEdgeResizeBox(null);
    setEdgeResizeEdge(null);
    setAttachedQuote('');
    setAttachedQuoteRange(null);
    setQuoteAnchorTop(null);
    syncGlobalSpotlightDataset(spotlightOwnerId, null);
  }, [spotlightOwnerId]);

  const clearSpotlightAndCapsule = useCallback(() => {
    clearSpotlightFrameOnly();
    setCapsuleOpen(false);
  }, [clearSpotlightFrameOnly, setCapsuleOpen]);

  const openCapsuleForSelection = useCallback(() => {
    const agentState = useAgentStore.getState();
    if (!agentState.isStreaming && agentState.capsuleActiveTurnId) {
      useAgentStore.setState({ capsuleActiveTurnId: null });
    }
    setCapsuleOpen(true);
  }, [setCapsuleOpen]);

  const handleOpenCapsuleInFullPanel = useCallback(() => {
    const agentState = useAgentStore.getState();
    const turnId = agentState.capsuleActiveTurnId;
    if (
      turnId &&
      typeof agentState.promoteCapsuleTurnToSidebar === 'function'
    ) {
      agentState.promoteCapsuleTurnToSidebar(turnId);
    }
    clearSpotlightFrameOnly();
    useAgentStore.getState().openAssistant();
  }, [clearSpotlightFrameOnly]);

  const prevCapsuleOpenRef = useRef(capsuleOpen);
  useEffect(() => {
    const wasOpen = prevCapsuleOpenRef.current;
    prevCapsuleOpenRef.current = capsuleOpen;
    if (wasOpen && !capsuleOpen) {
      clearSpotlightFrameOnly();
    }
  }, [capsuleOpen, clearSpotlightFrameOnly]);

  useEffect(() => {
    return () => {
      if (useAgentStore.getState().capsuleOpen) {
        useAgentStore.getState().setCapsuleOpen(false);
      }
    };
  }, []);

  const closeBlockEditor = useCallback(() => {
    teardownEditorPortal(editingBlockRef.current);
    setEditingBlock(null);
    setEditError(null);
    setIsSavingBlock(false);
  }, []);

  const handleCancelBlockEditor = useCallback(() => {
    if (pendingEditTargetRef.current && !editErrorRef.current) {
      deferredOpenTargetRef.current = pendingEditTargetRef.current;
      pendingEditTargetRef.current = null;
      setDeferredOpenSeq((n) => n + 1);
    }
    closeBlockEditor();
  }, [closeBlockEditor]);

  // Reset UI states when switching files
  const prevActiveFilePathForResetRef = useRef<string | null>(activeFilePath);
  useEffect(() => {
    const prevPath = prevActiveFilePathForResetRef.current;
    prevActiveFilePathForResetRef.current = activeFilePath;
    setComparingDiffKeys((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    if (hoverMoveRafRef.current !== null) {
      window.cancelAnimationFrame(hoverMoveRafRef.current);
      hoverMoveRafRef.current = null;
    }
    latestHoverPosRef.current = null;
    setMarginDot(null);
    setTextSelPill(null);
    lastHoveredBlockElRef.current = null;
    lassoCleanupRef.current?.();
    edgeResizeCleanupRef.current?.();
    switchPointerUpCleanupRef.current?.();
    pendingSwitchCandidateRef.current = null;
    pendingEditTargetRef.current = null;
    deferredOpenTargetRef.current = null;
    if (prevPath !== activeFilePath) {
      clearSpotlightAndCapsule();
    }
    closeBlockEditor();
  }, [activeFilePath, clearSpotlightAndCapsule, closeBlockEditor]);

  // Clean transitions between Mode 1 ('read') and Mode 2 ('edit')
  useEffect(() => {
    const prevMode = prevSurfaceModeRef.current;
    prevSurfaceModeRef.current = surfaceMode;
    if (prevMode === surfaceMode) return;

    if (surfaceMode === 'edit') {
      if (hoverMoveRafRef.current !== null) {
        window.cancelAnimationFrame(hoverMoveRafRef.current);
        hoverMoveRafRef.current = null;
      }
      latestHoverPosRef.current = null;
      lassoCleanupRef.current?.();
      edgeResizeCleanupRef.current?.();
      if (articleRef.current?.style.cursor) {
        articleRef.current.style.cursor = '';
      }
      clearSpotlightAndCapsule();
      setTextSelPill(null);
      setMarginDot(null);
      lastHoveredBlockElRef.current = null;
    } else if (surfaceMode === 'read') {
      switchPointerUpCleanupRef.current?.();
      pendingSwitchCandidateRef.current = null;
      pendingEditTargetRef.current = null;
      deferredOpenTargetRef.current = null;

      if (editingBlockRef.current) {
        if (editErrorRef.current) {
          // A failed save still holds an unsaved draft; keep the editor open until retried or dismissed.
          showToast('当前块的修改还没保存成功，请先保存或按 Esc 放弃', 'error');
          return;
        }
        const commitFn = blockEditorCommitRef.current;
        if (commitFn) {
          // Commit/flush any active draft (including active IME composition or an
          // in-flight save) cleanly before closing the BlockEditor on mode change.
          void commitFn().then((ok) => {
            if (
              ok &&
              surfaceModeRef.current === 'read' &&
              editingBlockRef.current &&
              !isSavingBlockRef.current &&
              !editErrorRef.current
            ) {
              closeBlockEditor();
            } else if (
              !ok &&
              surfaceModeRef.current === 'read' &&
              editingBlockRef.current
            ) {
              showToast(
                '当前块的修改还没保存成功，请先保存或按 Esc 放弃',
                'error'
              );
            }
          });
          return;
        }
        const activeEl = document.activeElement;
        if (
          activeEl instanceof HTMLElement &&
          activeEl.closest('.beread-block-editor')
        ) {
          // Trigger BlockEditor's own blur-commit path so edits persist cleanly.
          activeEl.blur();
        }
        if (
          editingBlockRef.current &&
          !isSavingBlockRef.current &&
          !editErrorRef.current
        ) {
          closeBlockEditor();
        }
      }
    }
  }, [surfaceMode, clearSpotlightAndCapsule, closeBlockEditor, showToast]);

  useEffect(() => {
    if (!beforeModeChangeRef) return;
    beforeModeChangeRef.current = async () => {
      if (!editingBlockRef.current) return true;
      if (editErrorRef.current) {
        showToast('当前块的修改还没保存成功，请先保存或按 Esc 放弃', 'error');
        return false;
      }
      const commitFn = blockEditorCommitRef.current;
      if (!commitFn) {
        return !isSavingBlockRef.current;
      }
      const ok = await commitFn();
      if (!ok) {
        showToast('当前块的修改还没保存成功，请先保存或按 Esc 放弃', 'error');
      }
      return ok;
    };
    return () => {
      beforeModeChangeRef.current = null;
    };
  }, [beforeModeChangeRef, showToast]);

  useEffect(() => {
    const register = useVaultStore.getState().registerPreAiFlush;
    if (typeof register !== 'function') return;
    return register(`reading-surface-${spotlightOwnerId}`, async () => {
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement) {
        if (activeEl.shadowRoot?.activeElement instanceof HTMLElement) {
          activeEl.shadowRoot.activeElement.blur();
        } else if (activeEl.closest('.beread-html-block')) {
          activeEl.blur();
        }
      }
      if (editErrorRef.current) {
        throw new Error(editErrorRef.current);
      }
      if (editingBlockRef.current && !isSavingBlockRef.current) {
        const commitFn = blockEditorCommitRef.current;
        if (commitFn) {
          const ok = await commitFn();
          if (!ok || editErrorRef.current) {
            throw new Error(
              editErrorRef.current ||
                '当前块的修改尚未保存成功，请先保存或按 Esc 放弃后再发送给 AI'
            );
          }
        } else if (
          document.activeElement instanceof HTMLElement &&
          document.activeElement.closest('.beread-block-editor')
        ) {
          document.activeElement.blur();
        }
      }
    });
  }, [spotlightOwnerId]);

  const isCapsuleTurnStreaming = useAgentStore((s) =>
    Boolean(
      s.isStreaming &&
        s.capsuleActiveTurnId &&
        s.activeTurnId === s.capsuleActiveTurnId
    )
  );
  const isCapsuleTurnStreamingRef = useRef(isCapsuleTurnStreaming);
  isCapsuleTurnStreamingRef.current = isCapsuleTurnStreaming;

  // Sync Mode 1 spotlight DOM attributes, global dataset, union box, and capsule position.
  const hasSpotlight = spotlightTargets.length > 0;

  useLayoutEffect(() => {
    const articleEl = articleRef.current;
    if (!articleEl) return;

    if (surfaceMode !== 'read') {
      applySpotlightToDom(articleEl, new Set(), spotlightDomActiveRef, {
        fullSync: true,
      });
      setSpotlightBox(null);
      syncGlobalSpotlightDataset(spotlightOwnerId, null);
      return;
    }

    if (isLassoDraggingRef.current) {
      return;
    }

    if (isEdgeResizingRef.current) {
      syncGlobalSpotlightDataset(
        spotlightOwnerId,
        hasSpotlight ? 'locked' : null
      );
      return;
    }

    const { lastHitEl } = applySpotlightToDom(
      articleEl,
      spotlightHitIds,
      spotlightDomActiveRef,
      { fullSync: true }
    );
    syncGlobalSpotlightDataset(
      spotlightOwnerId,
      hasSpotlight ? 'locked' : null
    );

    if (hasSpotlight) {
      const union = measureSpotlightUnionBox(articleEl);
      if (union) {
        applySpotlightBoxToDom(
          spotlightPlateRef.current,
          spotlightFrameRef.current,
          union
        );
      }
      setSpotlightBox((prev) => (sameSpotlightBox(prev, union) ? prev : union));
      if (capsuleOpen) {
        if (union) {
          const nextTop = Math.max(
            12,
            Math.round(union.top + union.height + 16)
          );
          setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
        } else if (lastHitEl) {
          const articleRect = articleEl.getBoundingClientRect();
          const hitRect = lastHitEl.getBoundingClientRect();
          const nextTop = Math.max(
            12,
            Math.round(hitRect.bottom - articleRect.top + 16)
          );
          setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
        } else if (quoteAnchorTop !== null) {
          const nextTop = Math.max(12, Math.round(quoteAnchorTop));
          setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
        }
      }
    } else {
      setSpotlightBox(null);
      if (capsuleOpen && quoteAnchorTop !== null) {
        const nextTop = Math.max(12, Math.round(quoteAnchorTop));
        setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
      }
    }
  }, [
    surfaceMode,
    spotlightOwnerId,
    hasSpotlight,
    spotlightHitIds,
    capsuleOpen,
    quoteAnchorTop,
    renderContent,
    appendedItemCount,
    isRenderComplete,
  ]);

  // Keep spotlight union box & capsule anchored on window resize and article layout changes
  useEffect(() => {
    if (surfaceMode !== 'read' || !hasSpotlight) {
      return;
    }
    let rafId: number | null = null;
    const runRecomputeUnion = () => {
      rafId = null;
      if (isEdgeResizingRef.current || isLassoDraggingRef.current) return;
      const articleEl = articleRef.current;
      if (!articleEl) return;
      const union = measureSpotlightUnionBox(articleEl);
      setSpotlightBox((prev) => (sameSpotlightBox(prev, union) ? prev : union));
      if (capsuleOpenRef.current) {
        if (union) {
          const nextTop = Math.max(
            12,
            Math.round(union.top + union.height + 16)
          );
          setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
        } else {
          const hitEls = articleEl.querySelectorAll<HTMLElement>(
            '.beread-prose > [data-bk-start][data-bk-end][data-spotlight-hit="true"], .beread-html-block[data-spotlight-hit="true"]'
          );
          const lastHitEl =
            hitEls.length > 0 ? hitEls[hitEls.length - 1] : null;
          if (lastHitEl) {
            const articleRect = articleEl.getBoundingClientRect();
            const hitRect = lastHitEl.getBoundingClientRect();
            const nextTop = Math.max(
              12,
              Math.round(hitRect.bottom - articleRect.top + 16)
            );
            setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
          }
        }
      }
    };

    const scheduleRecomputeUnion = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(runRecomputeUnion);
    };

    window.addEventListener('resize', scheduleRecomputeUnion);
    const articleEl = articleRef.current;
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' && articleEl
        ? new ResizeObserver(scheduleRecomputeUnion)
        : null;
    if (resizeObserver && articleEl) {
      resizeObserver.observe(articleEl);
    }

    return () => {
      window.removeEventListener('resize', scheduleRecomputeUnion);
      resizeObserver?.disconnect();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [surfaceMode, hasSpotlight]);

  // Pause locked-state dual-orbit SVG animations when window blurs or document hides
  useEffect(() => {
    if (surfaceMode !== 'read' || !hasSpotlight) {
      setIsSpotlightAnimPaused(false);
      return;
    }

    let isBlurred =
      typeof document !== 'undefined' &&
      typeof document.hasFocus === 'function' &&
      !document.hasFocus();

    const syncPaused = () => {
      const hidden = typeof document !== 'undefined' && document.hidden;
      setIsSpotlightAnimPaused(hidden || isBlurred);
    };

    const handleBlur = () => {
      isBlurred = true;
      syncPaused();
    };
    const handleFocus = () => {
      isBlurred = false;
      syncPaused();
    };

    syncPaused();
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', syncPaused);

    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', syncPaused);
    };
  }, [surfaceMode, hasSpotlight]);

  // Hide text-selection pill when selection clears or user presses Escape in Mode 1
  useEffect(() => {
    if (surfaceMode !== 'read') return;

    const handleSelectionChange = () => {
      if (surfaceModeRef.current !== 'read' || !textSelPillRef.current) {
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.toString().trim().length === 0) {
        setTextSelPill((prev) => (prev ? null : prev));
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.key !== 'Escape') return;
      if (textSelPillRef.current) {
        e.preventDefault();
        setTextSelPill(null);
        return;
      }
      if (
        capsuleOpenRef.current ||
        spotlightTargetsRef.current.length > 0 ||
        attachedQuoteRef.current
      ) {
        e.preventDefault();
        clearSpotlightAndCapsule();
      }
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [surfaceMode, clearSpotlightAndCapsule]);

  // Capture-phase outside-click & window-blur auto-dismissal for SpotlightCapsule and textSelPill
  const hasDismissibleOverlay =
    surfaceMode === 'read' &&
    (hasSpotlight || capsuleOpen || Boolean(attachedQuote) || textSelPill !== null);

  useEffect(() => {
    if (!hasDismissibleOverlay) return;

    const matchesSelectorInEvent = (
      event: PointerEvent,
      selector: string
    ): boolean => {
      const target = event.target;
      const targetEl =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (targetEl?.closest(selector)) {
        return true;
      }
      if (typeof event.composedPath === 'function') {
        const path = event.composedPath();
        for (let i = 0; i < path.length; i += 1) {
          const item = path[i];
          if (item instanceof Element && item.matches(selector)) {
            return true;
          }
        }
      }
      return false;
    };

    const handleOutsidePointerDownCapture = (e: PointerEvent) => {
      if (surfaceModeRef.current !== 'read') return;
      if (isLassoDraggingRef.current || isEdgeResizingRef.current) return;

      const insideTextSelPill = matchesSelectorInEvent(
        e,
        '.beread-text-sel-pill, .beread-text-ask-ai-pill'
      );
      if (textSelPillRef.current && !insideTextSelPill) {
        setTextSelPill(null);
      }

      const hasSpotlightOrCapsule =
        capsuleOpenRef.current ||
        spotlightTargetsRef.current.length > 0 ||
        Boolean(attachedQuoteRef.current);
      if (!hasSpotlightOrCapsule) return;

      const insideSpotlightUi =
        insideTextSelPill ||
        matchesSelectorInEvent(
          e,
          '.beread-s1-capsule, .beread-spotlight-capsule, .beread-spotlight-edge-handle, .beread-s1-margin-dot'
        );
      if (!insideSpotlightUi && !isCapsuleTurnStreamingRef.current) {
        clearSpotlightAndCapsule();
      }
    };

    const handleWindowBlur = () => {
      if (textSelPillRef.current) {
        setTextSelPill(null);
      }
      if (
        (capsuleOpenRef.current ||
          spotlightTargetsRef.current.length > 0 ||
          Boolean(attachedQuoteRef.current)) &&
        !isCapsuleTurnStreamingRef.current
      ) {
        clearSpotlightAndCapsule();
      }
    };

    document.addEventListener(
      'pointerdown',
      handleOutsidePointerDownCapture,
      true
    );
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener(
        'pointerdown',
        handleOutsidePointerDownCapture,
        true
      );
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [hasDismissibleOverlay, clearSpotlightAndCapsule]);

  const openProseBlockEditor = useCallback(
    (
      proseEl: HTMLElement,
      blockEl: HTMLElement,
      proseKey: string,
      segStartLine: number,
      bkStart: number,
      bkEnd: number,
      clickCoords?: { x: number; y: number } | null
    ) => {
      if (editingBlockRef.current && editErrorRef.current) {
        // A failed save still holds an unsaved draft; don't discard it.
        showToast('当前块的修改还没保存成功，请先保存或按 Esc 放弃', 'error');
        return;
      }
      const liveContent = useVaultStore.getState().content;
      const range = resolveBlockByteRange(
        liveContent,
        segStartLine,
        bkStart,
        bkEnd,
        { index: getLiveLineByteIndex() }
      );
      if (!range) return;

      teardownEditorPortal(editingBlockRef.current);

      const minHeight = Math.max(
        24,
        Math.round(blockEl.getBoundingClientRect().height)
      );
      const blockKind = detectBlockVisualKind(blockEl);

      const portalHost = document.createElement('div');
      portalHost.className = 'beread-block-editor-host';
      if (blockEl.parentNode) {
        blockEl.parentNode.insertBefore(portalHost, blockEl);
      } else {
        proseEl.appendChild(portalHost);
      }
      blockEl.classList.add('beread-block-editing-hidden');

      setEditError(null);
      setIsSavingBlock(false);
      setEditingBlock({
        kind: 'prose',
        proseKey,
        chunkKey: proseEl.dataset.chunkKey ?? null,
        segStartLine,
        bkStart,
        bkEnd,
        blockEl,
        portalHost,
        range,
        blockKind,
        minHeight,
        clickCoords: clickCoords ?? null,
      });
    },
    [getLiveLineByteIndex, showToast]
  );

  // Open a queued Mode 2 Block B target on the next animation frame after Block A closes & DOM re-renders.
  useEffect(() => {
    if (editingBlock !== null) return;
    if (!deferredOpenTargetRef.current) return;

    const rafId = window.requestAnimationFrame(() => {
      const target = deferredOpenTargetRef.current;
      deferredOpenTargetRef.current = null;
      if (!target) return;
      if (
        surfaceModeRef.current !== 'edit' ||
        editingBlockRef.current ||
        editErrorRef.current
      ) {
        return;
      }
      const articleEl = articleRef.current;
      if (!articleEl) return;
      const mounted = resolveMountedProseTarget(articleEl, target);
      if (!mounted) return;
      openProseBlockEditor(
        mounted.proseEl,
        mounted.blockEl,
        mounted.proseKey,
        mounted.segStartLine,
        mounted.bkStart,
        mounted.bkEnd,
        target.clickCoords
      );
    });

    return () => window.cancelAnimationFrame(rafId);
  }, [editingBlock, deferredOpenSeq, openProseBlockEditor]);

  const handleCommitBlockEdit = useCallback(
    async (nextText: string): Promise<boolean> => {
      const current = editingBlockRef.current;
      if (!current) return true;
      // Completion must only affect the editor instance that started the save.
      const stillCurrent = () => editingBlockRef.current === current;

      if (nextText === current.range.rawText) {
        if (pendingEditTargetRef.current) {
          deferredOpenTargetRef.current = pendingEditTargetRef.current;
          pendingEditTargetRef.current = null;
          setDeferredOpenSeq((n) => n + 1);
        }
        closeBlockEditor();
        return true;
      }

      isSavingBlockRef.current = true;
      setIsSavingBlock(true);
      setEditError(null);
      try {
        await applyBlockPatch({
          startByte: current.range.startByte,
          endByte: current.range.endByte,
          oldText: current.range.rawText,
          newText: nextText,
          label: '已保存块修改',
        });

        const lineDelta =
          countLines(nextText) - countLines(current.range.rawText);

        // If user is mid-click switching to Block B (before pointerup), shift candidate coordinates now.
        if (pendingSwitchCandidateRef.current) {
          pendingSwitchCandidateRef.current = {
            ...pendingSwitchCandidateRef.current,
            target: adjustPendingTargetForPatch(
              pendingSwitchCandidateRef.current.target,
              current,
              lineDelta
            ),
          };
        }

        // If Block B was already confirmed on pointerup while Block A was saving, schedule it for next rAF.
        if (pendingEditTargetRef.current) {
          deferredOpenTargetRef.current = adjustPendingTargetForPatch(
            pendingEditTargetRef.current,
            current,
            lineDelta
          );
          pendingEditTargetRef.current = null;
          setDeferredOpenSeq((n) => n + 1);
        }

        isSavingBlockRef.current = false;
        if (stillCurrent()) closeBlockEditor();
        return true;
      } catch (err) {
        const msg = formatSurgicalPatchError(err);
        // Save failed: never switch to Block B; preserve Block A's draft & error.
        pendingSwitchCandidateRef.current = null;
        pendingEditTargetRef.current = null;
        deferredOpenTargetRef.current = null;
        isSavingBlockRef.current = false;
        if (stillCurrent()) {
          setIsSavingBlock(false);
          setEditError(msg);
        }
        showToast(msg, 'error');
        return false;
      }
    },
    [applyBlockPatch, closeBlockEditor, showToast]
  );

  const dispatchCapsulePrompt = useCallback(
    (
      rawPrompt: string,
      explicitTargets?: SpotlightTarget[],
      explicitQuote?: string,
      explicitQuoteRange?: { startLine?: number; endLine?: number } | null
    ): boolean => {
      const trimmed = rawPrompt.trim();
      if (!trimmed || !activeFilePath) return false;
      if (useAgentStore.getState().isStreaming) {
        showToast('AI 正在回复中，请稍候或先停止当前任务', 'info');
        return false;
      }

      const targets = explicitTargets ?? spotlightTargets;
      const quote = explicitQuote ?? attachedQuote;
      const quoteRange =
        explicitQuoteRange !== undefined ? explicitQuoteRange : attachedQuoteRange;
      const fileName = activeFilePath.split('/').pop() ?? activeFilePath;
      const overrideChips: ContextChip[] = [];

      const liveContent = useVaultStore.getState().content;
      targets.forEach((target) => {
        if (target.kind === 'prose') {
          const range = resolveBlockByteRange(
            liveContent,
            target.segStartLine,
            target.bkStart,
            target.bkEnd,
            { index: getLiveLineByteIndex() }
          );
          if (range) {
            overrideChips.push({
              id: `selection:${activeFilePath}:${range.startLine}-${range.endLine}`,
              kind: 'selection',
              label:
                range.startLine === range.endLine
                  ? `${fileName} L${range.startLine}`
                  : `${fileName} L${range.startLine}-${range.endLine}`,
              path: activeFilePath,
              startLine: range.startLine,
              endLine: range.endLine,
              excerpt: range.rawText.slice(0, 1200),
            });
          }
        } else {
          const slice =
            activeHtmlSlicesById.get(`${target.blockId}:${target.startLine}`) ??
            activeHtmlSlicesById.get(target.blockId);
          if (slice) {
            overrideChips.push({
              id: `html_block:${activeFilePath}:${slice.startLine}-${slice.endLine}:${slice.blockId}`,
              kind: 'html_block',
              label: `${fileName} L${slice.startLine}-${slice.endLine}`,
              path: activeFilePath,
              startLine: slice.startLine,
              endLine: slice.endLine,
              excerpt: formatHtmlBlockExcerpt(slice.rawHtml),
              rawHtmlByteLen: utf8ByteLength(slice.rawHtml),
            });
          }
        }
      });

      const trimmedQuote = quote.trim();
      if (trimmedQuote) {
        const hasLines =
          quoteRange?.startLine !== undefined && quoteRange?.endLine !== undefined;
        overrideChips.push({
          id: hasLines
            ? `selection:${activeFilePath}:${quoteRange!.startLine}-${quoteRange!.endLine}`
            : `selection:${activeFilePath}:quote:${trimmedQuote.slice(0, 80)}`,
          kind: 'selection',
          label: hasLines
            ? quoteRange!.startLine === quoteRange!.endLine
              ? `${fileName} L${quoteRange!.startLine}`
              : `${fileName} L${quoteRange!.startLine}-${quoteRange!.endLine}`
            : `${fileName} 划选文字`,
          path: activeFilePath,
          ...(hasLines
            ? { startLine: quoteRange!.startLine, endLine: quoteRange!.endLine }
            : {}),
          excerpt: trimmedQuote.slice(0, 1200),
        });
      }

      void useAgentStore
        .getState()
        .sendPrompt(trimmed, { overrideChips, surface: 'capsule' });
      return true;
    },
    [
      activeFilePath,
      spotlightTargets,
      attachedQuote,
      attachedQuoteRange,
      getLiveLineByteIndex,
      activeHtmlSlicesById,
      showToast,
    ]
  );

  // Mode 1 AI Marquee Box-Selection (glyph-tight: starts anywhere outside selectable text glyphs & excluded controls)
  const startMarqueeDragCandidate = useCallback(
    (
      startX: number,
      startClientY: number,
      articleEl: HTMLElement,
      scrollEl: HTMLElement,
      inputMode: 'pointer' | 'mouse'
    ) => {
      if (hoverMoveRafRef.current !== null) {
        window.cancelAnimationFrame(hoverMoveRafRef.current);
        hoverMoveRafRef.current = null;
      }
      latestHoverPosRef.current = null;

      const colRect = articleEl.getBoundingClientRect();
      const colStyle =
        typeof window !== 'undefined' &&
        typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(articleEl)
          : null;
      const colPadLeft = colStyle ? parseFloat(colStyle.paddingLeft) || 0 : 0;
      const colPadRight = colStyle ? parseFloat(colStyle.paddingRight) || 0 : 0;
      const contentLeft = colRect.left + colPadLeft;
      const contentRight = colRect.right - colPadRight;
      const startedInMargin =
        contentRight > contentLeft
          ? startX < contentLeft - 4 || startX > contentRight + 4
          : startX < colRect.left - 8 || startX > colRect.right + 8;

      // Batch initial DOM reads before any DOM writes: measure top-level chunk
      // containers first and only measure inner blocks for containers intersecting
      // [viewportTop - viewportH, viewportBottom + viewportH].
      const initialScrollRect = scrollEl.getBoundingClientRect();
      let allBlocks = getSelectableBlockElements(articleEl);
      const docRectCache = new Map<HTMLElement, CachedBlockRect>();
      const blockMeasurer = createViewportBlockMeasurer(articleEl, docRectCache);
      blockMeasurer.measureBand(colRect, initialScrollRect);

      window.getSelection()?.removeAllRanges();
      setTextSelPill(null);
      setMarginDot(null);
      lastHoveredBlockElRef.current = null;
      lassoCleanupRef.current?.();

      if (marqueeSnapTimerRef.current !== null) {
        window.clearTimeout(marqueeSnapTimerRef.current);
        marqueeSnapTimerRef.current = null;
      }
      if (lassoMarqueeRef.current) {
        lassoMarqueeRef.current.classList.remove('is-snapping');
        lassoMarqueeRef.current.style.opacity = '';
        lassoMarqueeRef.current.style.display = 'none';
      }

      marqueeCandidateActiveRef.current = true;
      const startDocY = startClientY - colRect.top;
      let curClientX = startX;
      let curClientY = startClientY;
      let moved = false;
      let rafId: number | null = null;
      let pendingAllowAutoScroll = false;
      let blocksDirty = false;
      let needsUncachedProbe = false;
      let currentSelectedEls: HTMLElement[] = [];
      let currentHitIds = new Set<string>();
      let lastBadgeCount = -1;

      const mutationObserver =
        typeof MutationObserver !== 'undefined'
          ? new MutationObserver(() => {
              blocksDirty = true;
            })
          : null;
      mutationObserver?.observe(articleEl, { childList: true, subtree: true });

      const runFrame = (allowAutoScroll: boolean): boolean => {
        const justMoved =
          !moved && Math.hypot(curClientX - startX, curClientY - startClientY) > 5;
        if (justMoved) {
          moved = true;
        }
        if (!moved) return false;

        // === Phase 1: READ (no DOM writes before all measurements complete) ===
        const scrollRect = scrollEl.getBoundingClientRect();
        const prevScrollTop = scrollEl.scrollTop;
        let nextScrollTop = prevScrollTop;
        let actualScrollDelta = 0;
        let didScroll = false;

        if (allowAutoScroll) {
          const EDGE_ZONE = 60;
          const MAX_SPEED = 14;
          let scrollDelta = 0;
          if (curClientY < scrollRect.top + EDGE_ZONE) {
            const ratio = Math.min(
              1,
              Math.max(0, (scrollRect.top + EDGE_ZONE - curClientY) / EDGE_ZONE)
            );
            scrollDelta = -Math.max(2, Math.ceil(ratio * MAX_SPEED));
          } else if (curClientY > scrollRect.bottom - EDGE_ZONE) {
            const ratio = Math.min(
              1,
              Math.max(0, (curClientY - (scrollRect.bottom - EDGE_ZONE)) / EDGE_ZONE)
            );
            scrollDelta = Math.max(2, Math.ceil(ratio * MAX_SPEED));
          }
          if (scrollDelta !== 0) {
            const maxScrollTop = Math.max(
              0,
              scrollEl.scrollHeight - scrollEl.clientHeight
            );
            nextScrollTop = Math.max(
              0,
              Math.min(maxScrollTop, prevScrollTop + scrollDelta)
            );
            actualScrollDelta = nextScrollTop - prevScrollTop;
            didScroll = actualScrollDelta !== 0;
          }
        }

        const articleRect = articleEl.getBoundingClientRect();

        if (mutationObserver && mutationObserver.takeRecords().length > 0) {
          blocksDirty = true;
        }
        if (blocksDirty) {
          allBlocks = getSelectableBlockElements(articleEl);
          blockMeasurer.invalidateContainers();
          blocksDirty = false;
          needsUncachedProbe = true;
        }

        if (needsUncachedProbe) {
          blockMeasurer.measureBand(articleRect, scrollRect);
          needsUncachedProbe = false;
        }

        const effectiveArticleTop = articleRect.top - actualScrollDelta;
        const anchorViewportY = effectiveArticleTop + startDocY;
        const curDocY = curClientY - effectiveArticleTop;

        const left = Math.min(startX, curClientX);
        const width = Math.max(1, Math.abs(curClientX - startX));
        const right = left + width;
        const relLeft = left - articleRect.left;
        const relRight = right - articleRect.left;

        const rawVisTop = Math.min(anchorViewportY, curClientY);
        const rawVisBottom = Math.max(anchorViewportY, curClientY);
        const visTop = Math.max(
          scrollRect.top - 4,
          Math.min(scrollRect.bottom, rawVisTop)
        );
        const visBottom = Math.min(
          scrollRect.bottom + 4,
          Math.max(scrollRect.top, rawVisBottom)
        );
        const visHeight = Math.max(2, visBottom - visTop);

        const docTop = Math.min(startDocY, curDocY);
        const docBottom = Math.max(startDocY, curDocY);
        const docHeight = docBottom - docTop;

        let minIdx = -1;
        let maxIdx = -1;
        const directHitEls: HTMLElement[] = [];

        for (let i = 0; i < allBlocks.length; i++) {
          const el = allBlocks[i];
          const box = docRectCache.get(el);
          if (!box) continue;

          const vOverlap = docBottom >= box.top && docTop <= box.bottom;
          const hOverlap = relRight >= box.left && relLeft <= box.right;
          const isHit = startedInMargin
            ? vOverlap && (docHeight >= 6 || hOverlap)
            : vOverlap && hOverlap;
          if (isHit) {
            if (startedInMargin) {
              if (minIdx === -1) minIdx = i;
              maxIdx = i;
            } else {
              directHitEls.push(el);
            }
          }
        }

        const selectedEls = startedInMargin
          ? minIdx !== -1 && maxIdx !== -1
            ? allBlocks.slice(minIdx, maxIdx + 1)
            : []
          : directHitEls;
        const hitIds = new Set<string>();
        const validSelectedEls: HTMLElement[] = [];
        for (let i = 0; i < selectedEls.length; i++) {
          const el = selectedEls[i];
          const id = getValidSpotlightIdForElement(el);
          if (id && !hitIds.has(id)) {
            hitIds.add(id);
            validSelectedEls.push(el);
          }
        }

        currentSelectedEls = validSelectedEls;
        currentHitIds = hitIds;

        // === Phase 2: WRITE (all DOM mutations batched after reads) ===
        if (justMoved) {
          isLassoDraggingRef.current = true;
          setIsLassoDragging(true);
          if (articleEl.style.cursor) {
            articleEl.style.cursor = '';
          }
          scrollEl.classList.add('is-lasso-dragging');
          const marqueeEl = lassoMarqueeRef.current;
          if (marqueeEl) {
            marqueeEl.classList.remove('is-snapping');
            marqueeEl.style.opacity = '';
            marqueeEl.style.display = 'block';
          }
        }

        if (didScroll) {
          scrollEl.scrollTop = nextScrollTop;
          needsUncachedProbe = true;
        }

        const marqueeEl = lassoMarqueeRef.current;
        if (marqueeEl) {
          marqueeEl.style.left = `${left}px`;
          marqueeEl.style.top = `${visTop}px`;
          marqueeEl.style.width = `${width}px`;
          marqueeEl.style.height = `${visHeight}px`;
          marqueeEl.style.setProperty('--glint-x', `${curClientX - left}px`);
          marqueeEl.style.setProperty('--glint-y', `${curClientY - visTop}px`);
        }

        if (lassoBadgeRef.current && hitIds.size !== lastBadgeCount) {
          lastBadgeCount = hitIds.size;
          lassoBadgeRef.current.textContent =
            hitIds.size > 0 ? `已命中 ${hitIds.size} 个块` : '已命中 0 个块';
        }
        syncGlobalSpotlightDataset(
          spotlightOwnerId,
          hitIds.size > 0 ? 'dragging' : null
        );
        applySpotlightToDom(articleEl, hitIds, spotlightDomActiveRef, {
          hitElements: validSelectedEls,
        });

        return didScroll;
      };

      const scheduleTick = (allowAutoScroll: boolean) => {
        pendingAllowAutoScroll = pendingAllowAutoScroll || allowAutoScroll;
        if (rafId !== null) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          const allow = pendingAllowAutoScroll;
          pendingAllowAutoScroll = false;
          const didScroll = runFrame(allow);
          if (didScroll) {
            scheduleTick(true);
          }
        });
      };

      const onMove = (ev: MouseEvent) => {
        curClientX = ev.clientX;
        curClientY = ev.clientY;
        scheduleTick(true);
      };

      const onScrollDuringDrag = () => {
        if (moved) {
          needsUncachedProbe = true;
          scheduleTick(false);
        }
      };

      const cleanupListeners = (hideMarquee = true) => {
        marqueeCandidateActiveRef.current = false;
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        mutationObserver?.disconnect();
        if (inputMode === 'pointer') {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
        } else {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          window.removeEventListener('blur', onCancel);
        }
        scrollEl.removeEventListener('scroll', onScrollDuringDrag);
        isLassoDraggingRef.current = false;
        setIsLassoDragging(false);
        scrollEl.classList.remove('is-lasso-dragging');
        if (hideMarquee && lassoMarqueeRef.current) {
          lassoMarqueeRef.current.classList.remove('is-snapping');
          lassoMarqueeRef.current.style.opacity = '';
          lassoMarqueeRef.current.style.display = 'none';
        }
        if (lassoCleanupRef.current === cleanupListeners) {
          lassoCleanupRef.current = null;
        }
      };

      const onUp = (ev: MouseEvent) => {
        curClientX = ev.clientX;
        curClientY = ev.clientY;
        runFrame(false);

        // Defer textContent summary extraction to pointerup when finalizing targets
        const currentHits: SpotlightTarget[] = [];
        const finalHitIds = new Set<string>();
        for (let i = 0; i < currentSelectedEls.length; i++) {
          const descriptor = buildSpotlightTargetForElement(currentSelectedEls[i]);
          if (descriptor && !finalHitIds.has(descriptor.id)) {
            finalHitIds.add(descriptor.id);
            currentHits.push(descriptor);
          }
        }
        currentHitIds = finalHitIds;

        const keepMarqueeForSnap = moved && currentHits.length > 0;
        cleanupListeners(!keepMarqueeForSnap);

        if (!moved) {
          clearSpotlightAndCapsule();
          return;
        }

        if (currentHits.length > 0) {
          applySpotlightToDom(articleEl, currentHitIds, spotlightDomActiveRef, {
            fullSync: true,
          });
          const union = measureSpotlightUnionBox(articleEl);
          const marqueeEl = lassoMarqueeRef.current;

          if (marqueeEl && union && !prefersReducedMotion()) {
            const freshArticleRect = articleEl.getBoundingClientRect();
            marqueeEl.classList.add('is-snapping');
            void marqueeEl.offsetWidth;
            marqueeEl.style.left = `${Math.round(freshArticleRect.left + union.left)}px`;
            marqueeEl.style.top = `${Math.round(freshArticleRect.top + union.top)}px`;
            marqueeEl.style.width = `${union.width}px`;
            marqueeEl.style.height = `${union.height}px`;
            marqueeEl.style.opacity = '0';
            marqueeSnapTimerRef.current = window.setTimeout(() => {
              marqueeSnapTimerRef.current = null;
              marqueeEl.style.display = 'none';
              marqueeEl.classList.remove('is-snapping');
              marqueeEl.style.opacity = '';
            }, 210);
          } else if (marqueeEl) {
            marqueeEl.style.display = 'none';
          }

          syncGlobalSpotlightDataset(spotlightOwnerId, 'locked');
          setSpotlightTargets(currentHits);
          setLockPulseSeq((n) => n + 1);
          setAttachedQuote('');
          setAttachedQuoteRange(null);
          setQuoteAnchorTop(null);
          setCapsuleInputResetSeq((n) => n + 1);
          openCapsuleForSelection();
          setCapsuleFocusSeq((n) => n + 1);
        } else {
          clearSpotlightAndCapsule();
          applySpotlightToDom(articleEl, new Set(), spotlightDomActiveRef, {
            fullSync: true,
          });
        }
      };

      const onCancel = () => {
        cleanupListeners(true);
        applySpotlightToDom(
          articleEl,
          spotlightHitIdsRef.current,
          spotlightDomActiveRef,
          { fullSync: true }
        );
        syncGlobalSpotlightDataset(
          spotlightOwnerId,
          spotlightTargetsRef.current.length > 0 ? 'locked' : null
        );
      };

      lassoCleanupRef.current = () => cleanupListeners(true);
      if (inputMode === 'pointer') {
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
      } else {
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        window.addEventListener('blur', onCancel);
      }
      scrollEl.addEventListener('scroll', onScrollDuringDrag, { passive: true });
    },
    [clearSpotlightAndCapsule, openCapsuleForSelection, spotlightOwnerId]
  );

  const handleScrollPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (
        surfaceModeRef.current !== 'read' ||
        e.button !== 0 ||
        !activeFilePath ||
        isEdgeResizingRef.current
      ) {
        return;
      }

      const articleEl = articleRef.current;
      const scrollEl = scrollContainerRef.current;
      if (!articleEl || !scrollEl) return;

      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      if (
        isMarqueeExcludedControlTarget(targetEl, articleEl, e.clientX, e.clientY)
      ) {
        return;
      }

      const isOverGlyph = isPointOverSelectableTextGlyph(
        e.clientX,
        e.clientY,
        e.target
      );
      if (isOverGlyph && !e.shiftKey) {
        return;
      }

      e.preventDefault();
      startMarqueeDragCandidate(
        e.clientX,
        e.clientY,
        articleEl,
        scrollEl,
        'pointer'
      );
    },
    [activeFilePath, startMarqueeDragCandidate]
  );

  const handleScrollMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (
        surfaceModeRef.current !== 'read' ||
        e.button !== 0 ||
        !activeFilePath ||
        isEdgeResizingRef.current
      ) {
        return;
      }

      // Suppress WebKit native text-selection initiation on mousedown when
      // pointerdown has already entered the AI marquee drag candidate state.
      if (marqueeCandidateActiveRef.current) {
        e.preventDefault();
        return;
      }

      const articleEl = articleRef.current;
      const scrollEl = scrollContainerRef.current;
      if (!articleEl || !scrollEl) return;

      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      if (
        isMarqueeExcludedControlTarget(targetEl, articleEl, e.clientX, e.clientY)
      ) {
        return;
      }

      const isOverGlyph = isPointOverSelectableTextGlyph(
        e.clientX,
        e.clientY,
        e.target
      );
      if (isOverGlyph && !e.shiftKey) {
        return;
      }

      e.preventDefault();
      startMarqueeDragCandidate(
        e.clientX,
        e.clientY,
        articleEl,
        scrollEl,
        'mouse'
      );
    },
    [activeFilePath, startMarqueeDragCandidate]
  );

  // Locked-state top/bottom edge dragging to expand or trim spotlight selection
  const handleSpotlightEdgePointerDown = useCallback(
    (edge: 'top' | 'bottom', e: React.PointerEvent<HTMLDivElement>) => {
      if (surfaceModeRef.current !== 'read' || e.button !== 0 || !activeFilePath) {
        return;
      }
      e.stopPropagation();
      e.preventDefault();
      justFinishedEdgeDragRef.current = true;

      const articleEl = articleRef.current;
      const scrollEl = scrollContainerRef.current;
      if (!articleEl || !scrollEl) {
        window.requestAnimationFrame(() => {
          justFinishedEdgeDragRef.current = false;
        });
        return;
      }
      if (articleEl.style.cursor) {
        articleEl.style.cursor = '';
      }

      const initialBlocks = getSelectableBlockElements(articleEl);
      const currentIds = spotlightHitIdsRef.current;
      let initialFirstIdx = -1;
      let initialLastIdx = -1;
      for (let i = 0; i < initialBlocks.length; i++) {
        const id = getSpotlightIdForElement(initialBlocks[i]);
        if (currentIds.has(id)) {
          if (initialFirstIdx === -1) initialFirstIdx = i;
          initialLastIdx = i;
        }
      }
      if (initialFirstIdx === -1 || initialLastIdx === -1) {
        window.requestAnimationFrame(() => {
          justFinishedEdgeDragRef.current = false;
        });
        return;
      }

      const anchorFirstId = getSpotlightIdForElement(
        initialBlocks[initialFirstIdx]
      );
      const anchorLastId = getSpotlightIdForElement(
        initialBlocks[initialLastIdx]
      );
      const previousTargets = spotlightTargetsRef.current;
      const previousHitIds = new Set(previousTargets.map((t) => t.id));
      const initialArticleRect = articleEl.getBoundingClientRect();
      const initialScrollRect = scrollEl.getBoundingClientRect();
      const docRectCache = new Map<HTMLElement, CachedBlockRect>();
      const blockMeasurer = createViewportBlockMeasurer(articleEl, docRectCache);
      blockMeasurer.measureBand(initialArticleRect, initialScrollRect);
      for (const anchorIdx of [initialFirstIdx, initialLastIdx]) {
        const anchorEl = initialBlocks[anchorIdx];
        if (anchorEl && !docRectCache.has(anchorEl)) {
          const r = anchorEl.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) {
            docRectCache.set(anchorEl, {
              top: r.top - initialArticleRect.top,
              bottom: r.bottom - initialArticleRect.top,
              left: r.left - initialArticleRect.left,
              right: r.right - initialArticleRect.left,
            });
          }
        }
      }

      if (spotlightSnapTimerRef.current !== null) {
        window.clearTimeout(spotlightSnapTimerRef.current);
        spotlightSnapTimerRef.current = null;
      }
      if (hoverMoveRafRef.current !== null) {
        window.cancelAnimationFrame(hoverMoveRafRef.current);
        hoverMoveRafRef.current = null;
      }
      latestHoverPosRef.current = null;
      setIsSpotlightSnapping(false);
      edgeResizeCleanupRef.current?.();

      const initialCount = initialLastIdx - initialFirstIdx + 1;
      isEdgeResizingRef.current = true;
      liveEdgeBoxRef.current = spotlightBoxRef.current;
      liveEdgeCountRef.current = initialCount;
      scrollEl.classList.add('is-edge-resizing');
      setEdgeResizeEdge(edge);
      setEdgeResizeCount(initialCount);
      setMarginDot(null);
      setTextSelPill(null);

      let curClientY = e.clientY;
      let rafId: number | null = null;
      let pendingAllowAutoScroll = false;
      let lastAnchorFirstIdx = initialFirstIdx;
      let lastAnchorLastIdx = initialLastIdx;
      let lastRangeStart = initialFirstIdx;
      let lastRangeEnd = initialLastIdx;
      let lastStartEl: HTMLElement | null = initialBlocks[initialFirstIdx] ?? null;
      let lastEndEl: HTMLElement | null = initialBlocks[initialLastIdx] ?? null;
      let lastSelectedEls: HTMLElement[] = initialBlocks.slice(
        initialFirstIdx,
        initialLastIdx + 1
      );
      let lastLiveHitIds = new Set<string>(previousHitIds);
      let lastLiveCount = initialCount;
      let lastAppliedBox: SpotlightBox | null = spotlightBoxRef.current;
      let lastAllBlocksLen = initialBlocks.length;
      let needsContainerProbe = false;

      const measureBlockIntoCache = (
        el: HTMLElement,
        articleRect: DOMRect
      ): { top: number; bottom: number; left: number; right: number } | undefined => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          const entry = {
            top: r.top - articleRect.top,
            bottom: r.bottom - articleRect.top,
            left: r.left - articleRect.left,
            right: r.right - articleRect.left,
          };
          docRectCache.set(el, entry);
          return entry;
        }
        return docRectCache.get(el);
      };

      const findCenterBlockIndex = (
        allBlocks: HTMLElement[],
        curDocY: number,
        articleRect: DOMRect,
        fallbackIdx: number
      ): number => {
        let lo = 0;
        let hi = allBlocks.length - 1;
        let bestIdx = Math.max(0, Math.min(allBlocks.length - 1, fallbackIdx));

        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          let probeIdx = mid;
          let rect =
            docRectCache.get(allBlocks[mid]) ??
            measureBlockIntoCache(allBlocks[mid], articleRect);

          if (!rect) {
            // If midpoint is off-screen 0x0, scan outward within [lo, hi] for a cached neighbor
            let step = 1;
            while (mid - step >= lo || mid + step <= hi) {
              if (mid - step >= lo) {
                const leftRect = docRectCache.get(allBlocks[mid - step]);
                if (leftRect) {
                  probeIdx = mid - step;
                  rect = leftRect;
                  break;
                }
              }
              if (mid + step <= hi) {
                const rightRect = docRectCache.get(allBlocks[mid + step]);
                if (rightRect) {
                  probeIdx = mid + step;
                  rect = rightRect;
                  break;
                }
              }
              step++;
            }
          }

          if (!rect) {
            break;
          }

          bestIdx = probeIdx;
          if (rect.bottom < curDocY) {
            lo = probeIdx + 1;
          } else if (rect.top > curDocY) {
            hi = probeIdx - 1;
          } else {
            return probeIdx;
          }
        }
        return bestIdx;
      };

      const runEdgeFrame = (allowAutoScroll: boolean): boolean => {
        // === Phase 1: READ ===
        const scrollRect = scrollEl.getBoundingClientRect();
        const prevScrollTop = scrollEl.scrollTop;
        let nextScrollTop = prevScrollTop;
        let actualScrollDelta = 0;
        let didScroll = false;

        if (allowAutoScroll) {
          const EDGE_ZONE = 64;
          const MAX_SPEED = 15;
          let scrollDelta = 0;
          if (curClientY < scrollRect.top + EDGE_ZONE) {
            const ratio = Math.min(
              1,
              Math.max(0, (scrollRect.top + EDGE_ZONE - curClientY) / EDGE_ZONE)
            );
            scrollDelta = -Math.max(2, Math.ceil(ratio * MAX_SPEED));
          } else if (curClientY > scrollRect.bottom - EDGE_ZONE) {
            const ratio = Math.min(
              1,
              Math.max(0, (curClientY - (scrollRect.bottom - EDGE_ZONE)) / EDGE_ZONE)
            );
            scrollDelta = Math.max(2, Math.ceil(ratio * MAX_SPEED));
          }
          if (scrollDelta !== 0) {
            const maxScrollTop = Math.max(
              0,
              scrollEl.scrollHeight - scrollEl.clientHeight
            );
            nextScrollTop = Math.max(
              0,
              Math.min(maxScrollTop, prevScrollTop + scrollDelta)
            );
            actualScrollDelta = nextScrollTop - prevScrollTop;
            didScroll = actualScrollDelta !== 0;
          }
        }

        const articleRect = articleEl.getBoundingClientRect();
        const curDocY = curClientY - (articleRect.top - actualScrollDelta);
        // Refresh selectable blocks every frame so newly mounted blocks are discovered
        const allBlocks = getSelectableBlockElements(articleEl);
        if (allBlocks.length === 0) {
          if (didScroll) {
            scrollEl.scrollTop = nextScrollTop;
            needsContainerProbe = true;
          }
          return didScroll;
        }
        if (allBlocks.length !== lastAllBlocksLen) {
          lastAllBlocksLen = allBlocks.length;
          blockMeasurer.invalidateContainers();
          needsContainerProbe = true;
        }
        if (needsContainerProbe) {
          blockMeasurer.measureBand(articleRect, scrollRect);
          needsContainerProbe = false;
        }

        // Resolve fixed anchors by spotlight ID (O(1) fast check, scan fallback)
        let anchorFirstIdx = -1;
        if (
          lastAnchorFirstIdx >= 0 &&
          lastAnchorFirstIdx < allBlocks.length &&
          getSpotlightIdForElement(allBlocks[lastAnchorFirstIdx]) === anchorFirstId
        ) {
          anchorFirstIdx = lastAnchorFirstIdx;
        }
        let anchorLastIdx = -1;
        if (
          lastAnchorLastIdx >= 0 &&
          lastAnchorLastIdx < allBlocks.length &&
          getSpotlightIdForElement(allBlocks[lastAnchorLastIdx]) === anchorLastId
        ) {
          anchorLastIdx = lastAnchorLastIdx;
        }
        if (anchorFirstIdx === -1 || anchorLastIdx === -1) {
          for (let i = 0; i < allBlocks.length; i++) {
            const id = getSpotlightIdForElement(allBlocks[i]);
            if (anchorFirstIdx === -1 && id === anchorFirstId) {
              anchorFirstIdx = i;
            }
            if (id === anchorLastId) {
              anchorLastIdx = i;
            }
          }
        }
        if (anchorFirstIdx === -1) {
          anchorFirstIdx = Math.min(initialFirstIdx, allBlocks.length - 1);
        }
        if (anchorLastIdx === -1) {
          anchorLastIdx = Math.min(initialLastIdx, allBlocks.length - 1);
        }
        lastAnchorFirstIdx = anchorFirstIdx;
        lastAnchorLastIdx = anchorLastIdx;

        // Locate pointer region via binary search and refresh only ~40 blocks around the edge
        const EDGE_MEASURE_RADIUS = 40;
        const centerIdx = findCenterBlockIndex(
          allBlocks,
          curDocY,
          articleRect,
          edge === 'bottom' ? lastRangeEnd : lastRangeStart
        );
        const winStart = Math.max(0, centerIdx - EDGE_MEASURE_RADIUS);
        const winEnd = Math.min(
          allBlocks.length - 1,
          centerIdx + EDGE_MEASURE_RADIUS
        );
        for (let i = winStart; i <= winEnd; i++) {
          measureBlockIntoCache(allBlocks[i], articleRect);
        }
        // Ensure anchor and tail blocks have entries if outside the local window
        if (
          (anchorFirstIdx < winStart || anchorFirstIdx > winEnd) &&
          !docRectCache.has(allBlocks[anchorFirstIdx])
        ) {
          measureBlockIntoCache(allBlocks[anchorFirstIdx], articleRect);
        }
        if (
          (anchorLastIdx < winStart || anchorLastIdx > winEnd) &&
          !docRectCache.has(allBlocks[anchorLastIdx])
        ) {
          measureBlockIntoCache(allBlocks[anchorLastIdx], articleRect);
        }
        const tailIdx = allBlocks.length - 1;
        if (
          (tailIdx < winStart || tailIdx > winEnd) &&
          !docRectCache.has(allBlocks[tailIdx])
        ) {
          measureBlockIntoCache(allBlocks[tailIdx], articleRect);
        }

        let startIdx = anchorFirstIdx;
        let endIdx = anchorLastIdx;

        if (edge === 'bottom') {
          startIdx = anchorFirstIdx;
          const startRect = docRectCache.get(allBlocks[startIdx]);
          endIdx = startIdx;
          if (!startRect || curDocY >= startRect.bottom) {
            for (let i = startIdx; i < allBlocks.length; i++) {
              const r = docRectCache.get(allBlocks[i]);
              if (r && r.top <= curDocY) {
                endIdx = i;
              }
            }
          }
        } else {
          endIdx = anchorLastIdx;
          const endRect = docRectCache.get(allBlocks[endIdx]);
          startIdx = endIdx;
          if (!endRect || curDocY <= endRect.top) {
            for (let i = 0; i <= endIdx; i++) {
              const r = docRectCache.get(allBlocks[i]);
              if (r && r.bottom >= curDocY) {
                startIdx = i;
                break;
              }
            }
          }
        }

        const rangeChanged =
          startIdx !== lastRangeStart ||
          endIdx !== lastRangeEnd ||
          allBlocks[startIdx] !== lastStartEl ||
          allBlocks[endIdx] !== lastEndEl;

        if (rangeChanged) {
          const nextHitIds = new Set<string>();
          const nextSelectedEls: HTMLElement[] = [];
          for (let i = startIdx; i <= endIdx; i++) {
            const el = allBlocks[i];
            const id = getValidSpotlightIdForElement(el);
            if (id && !nextHitIds.has(id)) {
              nextHitIds.add(id);
              nextSelectedEls.push(el);
            }
          }
          lastRangeStart = startIdx;
          lastRangeEnd = endIdx;
          lastStartEl = allBlocks[startIdx] ?? null;
          lastEndEl = allBlocks[endIdx] ?? null;
          if (nextHitIds.size > 0) {
            lastLiveHitIds = nextHitIds;
            lastSelectedEls = nextSelectedEls;
          }
        }

        let minLeft = Infinity;
        let minTop = Infinity;
        let maxRight = -Infinity;
        let maxBottom = -Infinity;
        for (let i = startIdx; i <= endIdx; i++) {
          const el = allBlocks[i];
          const r =
            docRectCache.get(el) ?? measureBlockIntoCache(el, articleRect);
          if (!r) continue;
          if (r.left < minLeft) minLeft = r.left;
          if (r.top < minTop) minTop = r.top;
          if (r.right > maxRight) maxRight = r.right;
          if (r.bottom > maxBottom) maxBottom = r.bottom;
        }

        let nextBox: SpotlightBox | null = null;
        if (Number.isFinite(minLeft) && Number.isFinite(minTop)) {
          const padX = 14;
          const padY = 10;
          const unionLeft = Math.max(-16, Math.round(minLeft - padX));
          const unionWidth = Math.max(40, Math.round(maxRight + padX) - unionLeft);
          const unionTop = Math.max(0, Math.round(minTop - padY));
          const unionBottom = Math.round(maxBottom + padY);
          const lastDocRect = docRectCache.get(allBlocks[tailIdx]);
          const maxAllowedBottom = Math.round(
            (lastDocRect ? lastDocRect.bottom + padY : unionBottom) + 14
          );

          let liveTop = unionTop;
          let liveBottom = unionBottom;
          if (edge === 'bottom') {
            liveBottom = Math.min(
              Math.max(unionBottom, Math.round(curDocY + 6)),
              Math.max(unionBottom, maxAllowedBottom)
            );
          } else {
            liveTop = Math.max(
              0,
              Math.min(unionTop, Math.round(curDocY - 6), unionBottom - 28)
            );
          }
          const liveHeight = Math.max(28, liveBottom - liveTop);
          nextBox = {
            left: unionLeft,
            top: liveTop,
            width: unionWidth,
            height: liveHeight,
          };
        }

        // === Phase 2: WRITE (imperative DOM writes only; no React state updates per frame) ===
        if (didScroll) {
          scrollEl.scrollTop = nextScrollTop;
          needsContainerProbe = true;
        }

        if (rangeChanged && lastLiveHitIds.size > 0) {
          applySpotlightToDom(articleEl, lastLiveHitIds, spotlightDomActiveRef, {
            hitElements: lastSelectedEls,
          });
          if (lastLiveHitIds.size !== lastLiveCount) {
            lastLiveCount = lastLiveHitIds.size;
            liveEdgeCountRef.current = lastLiveCount;
            if (edgeResizeBadgeTextRef.current) {
              edgeResizeBadgeTextRef.current.textContent = `已覆盖 ${lastLiveCount} 个块`;
            }
          }
        }

        if (nextBox && !sameSpotlightBox(lastAppliedBox, nextBox)) {
          lastAppliedBox = nextBox;
          liveEdgeBoxRef.current = nextBox;
          applySpotlightBoxToDom(
            spotlightPlateRef.current,
            spotlightFrameRef.current,
            nextBox
          );
        }

        return didScroll;
      };

      const scheduleEdgeTick = (allowAutoScroll: boolean) => {
        pendingAllowAutoScroll = pendingAllowAutoScroll || allowAutoScroll;
        if (rafId !== null) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          const allow = pendingAllowAutoScroll;
          pendingAllowAutoScroll = false;
          const didScroll = runEdgeFrame(allow);
          if (didScroll) {
            scheduleEdgeTick(true);
          }
        });
      };

      const onPointerMove = (ev: PointerEvent) => {
        curClientY = ev.clientY;
        scheduleEdgeTick(true);
      };

      const onScrollDuringEdgeResize = () => {
        needsContainerProbe = true;
        scheduleEdgeTick(false);
      };

      const cleanupListeners = (restorePrevious: boolean) => {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        scrollEl.removeEventListener('scroll', onScrollDuringEdgeResize);
        scrollEl.classList.remove('is-edge-resizing');
        isEdgeResizingRef.current = false;
        liveEdgeBoxRef.current = null;
        liveEdgeCountRef.current = 0;
        setEdgeResizeEdge(null);
        setEdgeResizeBox(null);
        window.requestAnimationFrame(() => {
          justFinishedEdgeDragRef.current = false;
        });
        if (restorePrevious) {
          if (spotlightBoxRef.current) {
            applySpotlightBoxToDom(
              spotlightPlateRef.current,
              spotlightFrameRef.current,
              spotlightBoxRef.current
            );
          }
          applySpotlightToDom(articleEl, previousHitIds, spotlightDomActiveRef, {
            fullSync: true,
          });
          setSpotlightTargets(previousTargets);
        }
        if (edgeResizeCleanupRef.current === cancelAndRestore) {
          edgeResizeCleanupRef.current = null;
        }
      };

      const onPointerUp = (ev: PointerEvent) => {
        curClientY = ev.clientY;
        runEdgeFrame(false);

        const builtHits: SpotlightTarget[] = [];
        const builtIds = new Set<string>();
        for (let i = 0; i < lastSelectedEls.length; i++) {
          const descriptor = buildSpotlightTargetForElement(lastSelectedEls[i]);
          if (descriptor && !builtIds.has(descriptor.id)) {
            builtIds.add(descriptor.id);
            builtHits.push(descriptor);
          }
        }
        const committedHits =
          builtHits.length > 0 ? builtHits : [...previousTargets];

        cleanupListeners(false);

        if (!prefersReducedMotion()) {
          setIsSpotlightSnapping(true);
          spotlightSnapTimerRef.current = window.setTimeout(() => {
            spotlightSnapTimerRef.current = null;
            setIsSpotlightSnapping(false);
          }, 190);
        }
        setSpotlightTargets(committedHits);
        setLockPulseSeq((n) => n + 1);
      };

      const onPointerCancel = () => {
        cleanupListeners(true);
      };

      const cancelAndRestore = () => {
        cleanupListeners(true);
      };

      edgeResizeCleanupRef.current = cancelAndRestore;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      scrollEl.addEventListener('scroll', onScrollDuringEdgeResize, {
        passive: true,
      });
    },
    [activeFilePath]
  );

  // Mode 1 glyph-tight cursor sync: I-beam ONLY directly over selectable text glyph ink,
  // Arrow ('default') over margins, column padding, inter-paragraph gaps, and empty line tails.
  const handleArticlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (
        surfaceModeRef.current !== 'read' ||
        isLassoDraggingRef.current ||
        isEdgeResizingRef.current
      ) {
        return;
      }
      const articleEl = articleRef.current;
      if (!articleEl) return;

      const nextCursor = isPointOverSelectableTextGlyph(
        e.clientX,
        e.clientY,
        e.target
      )
        ? 'text'
        : 'default';
      if (articleEl.style.cursor !== nextCursor) {
        articleEl.style.cursor = nextCursor;
      }
    },
    []
  );

  const handleArticlePointerLeave = useCallback(() => {
    const articleEl = articleRef.current;
    if (articleEl && articleEl.style.cursor) {
      articleEl.style.cursor = '';
    }
  }, []);

  // Mode 1 single-block quiet margin dot hover tracking (rAF-throttled)
  const handleArticleMouseMove = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (
        surfaceModeRef.current !== 'read' ||
        isLassoDraggingRef.current ||
        isEdgeResizingRef.current
      ) {
        return;
      }
      latestHoverPosRef.current = {
        clientX: e.clientX,
        clientY: e.clientY,
        target: e.target,
      };
      if (hoverMoveRafRef.current !== null) {
        return;
      }
      hoverMoveRafRef.current = window.requestAnimationFrame(() => {
        hoverMoveRafRef.current = null;
        const latest = latestHoverPosRef.current;
        latestHoverPosRef.current = null;
        if (
          !latest ||
          surfaceModeRef.current !== 'read' ||
          isLassoDraggingRef.current ||
          isEdgeResizingRef.current
        ) {
          return;
        }

        let targetEl: Element | null = null;
        if (latest.target instanceof Element && latest.target.isConnected) {
          targetEl = latest.target;
        } else if (
          latest.target instanceof Node &&
          latest.target.isConnected &&
          latest.target.parentElement
        ) {
          targetEl = latest.target.parentElement;
        } else if (typeof document.elementFromPoint === 'function') {
          targetEl = document.elementFromPoint(latest.clientX, latest.clientY);
        }
        if (!targetEl) return;

        if (targetEl.closest('.beread-s1-margin-dot')) {
          return;
        }
        if (
          targetEl.closest(
            '.beread-s1-capsule, .beread-text-sel-pill, .beread-ai-mod-gutter, .beread-spotlight-edge-handle, .beread-edge-resize-badge'
          )
        ) {
          if (lastHoveredBlockElRef.current) {
            lastHoveredBlockElRef.current = null;
            setMarginDot(null);
          }
          return;
        }

        const articleEl = articleRef.current;
        if (!articleEl) return;

        const htmlEl = targetEl.closest('.beread-html-block');
        if (htmlEl instanceof HTMLElement && articleEl.contains(htmlEl)) {
          if (lastHoveredBlockElRef.current === htmlEl) return;
          if (!getValidSpotlightIdForElement(htmlEl)) return;
          lastHoveredBlockElRef.current = htmlEl;
          const articleRect = articleEl.getBoundingClientRect();
          const blockRect = htmlEl.getBoundingClientRect();
          setMarginDot({
            blockEl: htmlEl,
            proseEl: null,
            top: Math.round(blockRect.top - articleRect.top + 8),
            left: Math.max(6, Math.round(blockRect.left - articleRect.left - 38)),
          });
          return;
        }

        const hit = findProseBlockTarget(targetEl);
        if (hit) {
          if (lastHoveredBlockElRef.current === hit.blockEl) return;
          if (!getValidSpotlightIdForElement(hit.blockEl)) return;
          lastHoveredBlockElRef.current = hit.blockEl;
          const articleRect = articleEl.getBoundingClientRect();
          const blockRect = hit.blockEl.getBoundingClientRect();
          setMarginDot({
            blockEl: hit.blockEl,
            proseEl: hit.proseEl,
            top: Math.round(
              blockRect.top -
                articleRect.top +
                Math.min(4, Math.max(0, blockRect.height / 2 - 9))
            ),
            left: Math.max(6, Math.round(blockRect.left - articleRect.left - 38)),
          });
        }
      });
    },
    []
  );

  const handleArticleMouseLeave = useCallback(() => {
    if (hoverMoveRafRef.current !== null) {
      window.cancelAnimationFrame(hoverMoveRafRef.current);
      hoverMoveRafRef.current = null;
    }
    latestHoverPosRef.current = null;
    lastHoveredBlockElRef.current = null;
    setMarginDot(null);
  }, []);

  // Mode 1 text selection floating pill
  const handleArticleMouseUp = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (
        surfaceModeRef.current !== 'read' ||
        isLassoDraggingRef.current ||
        isEdgeResizingRef.current
      ) {
        return;
      }
      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      if (
        targetEl?.closest(
          '.beread-text-sel-pill, .beread-s1-capsule, .beread-s1-margin-dot, .beread-spotlight-edge-handle, button, input, textarea'
        )
      ) {
        return;
      }

      window.requestAnimationFrame(() => {
        if (surfaceModeRef.current !== 'read' || isLassoDraggingRef.current) {
          return;
        }
        const articleEl = articleRef.current;
        if (!articleEl) return;
        const sel = window.getSelection();
        const trimmed = sel?.toString().trim() ?? '';
        if (!sel || sel.isCollapsed || !trimmed || sel.rangeCount === 0) {
          setTextSelPill(null);
          return;
        }
        const inArticle =
          isNodeInsideContainer(sel.anchorNode, articleEl) &&
          isNodeInsideContainer(sel.focusNode, articleEl);
        if (!inArticle) {
          setTextSelPill(null);
          return;
        }

        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          setTextSelPill(null);
          return;
        }

        const liveContent = useVaultStore.getState().content;
        const lineRange = resolveSelectionLineRange(
          range,
          liveContent,
          getLiveLineByteIndex()
        );
        const articleRect = articleEl.getBoundingClientRect();
        const relTop = rect.top - articleRect.top;
        const pillTop = relTop >= 44 ? relTop - 38 : rect.bottom - articleRect.top + 8;
        const centerX = rect.left + rect.width / 2 - articleRect.left;
        const clampedLeft = Math.max(
          84,
          Math.min(articleRect.width - 84, centerX)
        );
        setTextSelPill({
          text: trimmed,
          startLine: lineRange?.startLine,
          endLine: lineRange?.endLine,
          top: Math.round(pillTop),
          left: Math.round(clampedLeft),
          anchorBottom: Math.round(rect.bottom - articleRect.top + 12),
        });
      });
    },
    [getLiveLineByteIndex]
  );

  const toggleCompareDiff = useCallback((diffKey: string) => {
    setComparingDiffKeys((prev) => ({
      ...prev,
      [diffKey]: !prev[diffKey],
    }));
  }, []);

  const handleInlineDiffAction = useCallback(
    async (action: 'accept' | 'reject', entry: ActiveBlockDiffEntry) => {
      const prevError = useAgentStore.getState().lastError;
      try {
        const result: unknown =
          action === 'accept'
            ? await acceptBlock(entry.turnId, entry.filePath, entry.arrayIndex)
            : await rejectBlock(entry.turnId, entry.filePath, entry.arrayIndex);
        const nextState = useAgentStore.getState();
        if (!nextState.assistantOpen) {
          if (nextState.lastError && nextState.lastError !== prevError) {
            showToast(nextState.lastError.message, 'error');
          } else if (result === false) {
            showToast(
              action === 'accept' ? '接受修改失败' : '撤回修改失败',
              'error'
            );
          }
        }
      } catch (err) {
        if (!useAgentStore.getState().assistantOpen) {
          const message =
            err instanceof Error && err.message
              ? err.message
              : action === 'accept'
                ? '接受修改失败'
                : '撤回修改失败';
          showToast(message, 'error');
        }
      }
    },
    [acceptBlock, rejectBlock, showToast]
  );

  const renderModifiedWrapper = useCallback(
    (entry: ActiveBlockDiffEntry, body: React.ReactNode) => {
      const hasOldText = entry.diff.oldText.trim().length > 0;
      const isComparing = Boolean(comparingDiffKeys[entry.key]);
      return (
        <div
          key={`mod-${entry.key}`}
          className={`beread-ai-mod-block is-modified${isComparing ? ' is-comparing' : ''}`}
        >
          <div className="beread-ai-mod-gutter" aria-label="段落修改操作">
            <button
              type="button"
              className="beread-ai-mod-btn is-accept"
              onClick={() => {
                void handleInlineDiffAction('accept', entry);
              }}
            >
              接受
            </button>
            {hasOldText && (
              <button
                type="button"
                className={`beread-ai-mod-btn${isComparing ? ' is-active' : ''}`}
                onClick={() => toggleCompareDiff(entry.key)}
              >
                {isComparing ? '收起' : '对比'}
              </button>
            )}
            <button
              type="button"
              className="beread-ai-mod-btn is-undo"
              onClick={() => {
                void handleInlineDiffAction('reject', entry);
              }}
            >
              撤回
            </button>
          </div>
          {body}
          {isComparing && hasOldText && (
            <div className="beread-ai-old-version" aria-label="修改前内容">
              <span className="beread-ai-old-tag">修改前</span>
              <span className="beread-ai-old-text">
                {entry.diff.oldText.trim()}
              </span>
            </div>
          )}
        </div>
      );
    },
    [comparingDiffKeys, toggleCompareDiff, handleInlineDiffAction]
  );

  // Restore exact reading scroll position after file switches, initial content load,
  // or Read <-> Source toggles. Same-file edits and external reloads keep previously
  // rendered items mounted in place, so the browser preserves scrollTop natively.
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !activeFilePath) {
      prevScrollRestoreContextRef.current = {
        path: activeFilePath ?? null,
        hasContent: false,
      };
      return;
    }

    const prevCtx = prevScrollRestoreContextRef.current;
    const hasContent = renderContent.length > 0;
    const isFileSwitch = prevCtx.path !== activeFilePath;
    const isInitialContentArrival =
      !isFileSwitch && !prevCtx.hasContent && hasContent;
    prevScrollRestoreContextRef.current = {
      path: activeFilePath,
      hasContent,
    };

    if (!isFileSwitch && !isInitialContentArrival) {
      return;
    }

    const livePendingTarget = useVaultStore.getState().pendingScrollTarget;
    const hasExplicitPendingTarget =
      livePendingTarget !== null && livePendingTarget.path === activeFilePath;
    const peekedModeAnchor = !hasExplicitPendingTarget
      ? peekModeSwitchViewportAnchor(activeFilePath)
      : null;
    if (peekedModeAnchor) {
      pendingModeAnchorRef.current = peekedModeAnchor;
    } else if (isFileSwitch) {
      pendingModeAnchorRef.current = null;
    }
    const hasActiveModeAnchor =
      !hasExplicitPendingTarget &&
      (peekedModeAnchor !== null ||
        pendingModeAnchorRef.current?.path === activeFilePath);
    if (hasExplicitPendingTarget || hasActiveModeAnchor) {
      pendingScrollRestoreRef.current = null;
      return;
    }

    const targetTop = readingScrollByPath.get(activeFilePath) ?? 0;
    scrollRestoreBatchTickRef.current = 0;
    pendingScrollRestoreRef.current =
      targetTop > 0 && renderPlan.pendingTasks.length > 0
        ? { path: activeFilePath, top: targetTop }
        : null;
    isRestoringScrollRef.current = true;
    lastProgrammaticScrollTopRef.current = targetTop;
    if (targetTop === 0) {
      el.scrollTop = 0;
    }
    let innerRafId: number | null = null;
    const outerRafId = window.requestAnimationFrame(() => {
      const scrollEl = scrollContainerRef.current;
      if (scrollEl) {
        scrollEl.scrollTop = targetTop;
        lastProgrammaticScrollTopRef.current = scrollEl.scrollTop;
        if (pendingScrollRestoreRef.current !== null) {
          const maxScroll = Math.max(
            0,
            scrollEl.scrollHeight - scrollEl.clientHeight
          );
          if (maxScroll >= targetTop) {
            pendingScrollRestoreRef.current = null;
          }
        }
      }
      innerRafId = window.requestAnimationFrame(() => {
        isRestoringScrollRef.current = false;
      });
    });

    return () => {
      window.cancelAnimationFrame(outerRafId);
      if (innerRafId !== null) {
        window.cancelAnimationFrame(innerRafId);
      }
      isRestoringScrollRef.current = false;
    };
  }, [activeFilePath, renderContent, renderPlan]);

  // Complete deferred scroll restoration once progressively appended chunks make the target offset reachable.
  // Check scrollHeight only every other batch while streaming (and skip reading it on completion) to avoid
  // forcing layout on every single batch.
  useEffect(() => {
    const pending = pendingScrollRestoreRef.current;
    const el = scrollContainerRef.current;
    if (!pending || !el || pending.path !== activeFilePath) return;

    if (!isRenderComplete) {
      if (appendedItemCount === 0) return;
      scrollRestoreBatchTickRef.current += 1;
      if (scrollRestoreBatchTickRef.current % 2 === 1) {
        return;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxScroll < pending.top) {
        return;
      }
    }

    isRestoringScrollRef.current = true;
    let innerRafId: number | null = null;
    const outerRafId = window.requestAnimationFrame(() => {
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = pending.top;
        lastProgrammaticScrollTopRef.current =
          scrollContainerRef.current.scrollTop;
      }
      pendingScrollRestoreRef.current = null;
      innerRafId = window.requestAnimationFrame(() => {
        isRestoringScrollRef.current = false;
      });
    });

    return () => {
      window.cancelAnimationFrame(outerRafId);
      if (innerRafId !== null) {
        window.cancelAnimationFrame(innerRafId);
      }
      isRestoringScrollRef.current = false;
    };
  }, [activeFilePath, appendedItemCount, isRenderComplete]);

  const lastProgrammaticScrollTopRef = useRef<number>(-1);

  const cancelPendingScrollRestore = useCallback(() => {
    markViewportPaneInteracted('reading');
    pendingScrollRestoreRef.current = null;
    if (pendingModeAnchorRef.current) {
      if (debounceMs === 0 && activeFilePath) {
        consumeModeSwitchViewportAnchor(activeFilePath);
      }
      pendingModeAnchorRef.current = null;
    }
  }, [activeFilePath, debounceMs]);

  // Fallback heading scroll-spy used only when IntersectionObserver is unavailable (e.g. jsdom).
  const syncActiveHeadingNow = useCallback(() => {
    if (debounceMs > 0 || typeof IntersectionObserver !== 'undefined') return;
    const articleEl = articleRef.current;
    const scrollEl = scrollContainerRef.current;
    if (!articleEl || !scrollEl) return;
    const headings = articleEl.querySelectorAll<HTMLElement>(
      'h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]'
    );
    if (headings.length === 0) {
      setActiveHeadingId((prev) => (prev === null ? prev : null));
      return;
    }
    const threshold = scrollEl.getBoundingClientRect().top + 120;
    let currentId: string | null = headings[0].id || null;
    for (let i = 0; i < headings.length; i++) {
      const h = headings[i];
      if (h.getBoundingClientRect().top <= threshold) {
        currentId = h.id || currentId;
      } else {
        break;
      }
    }
    setActiveHeadingId((prev) => (prev === currentId ? prev : currentId));
  }, [debounceMs]);

  const scheduleActiveHeadingSync = useCallback(() => {
    if (debounceMs > 0 || typeof IntersectionObserver !== 'undefined') return;
    if (activeHeadingRafRef.current !== null) return;
    activeHeadingRafRef.current = window.requestAnimationFrame(() => {
      activeHeadingRafRef.current = null;
      syncActiveHeadingNow();
    });
  }, [debounceMs, syncActiveHeadingNow]);

  const getRenderedBlockLineSpan = useCallback(
    (el: HTMLElement): { startLine: number; endLine: number } => {
      let startLine = 1;
      let endLine = 1;
      if (el.classList.contains('beread-html-block')) {
        const rawStart = Number(el.getAttribute('data-start-line') || 1);
        const rawEnd = Number(el.getAttribute('data-end-line') || rawStart);
        startLine = Number.isFinite(rawStart) ? Math.max(1, rawStart) : 1;
        endLine = Number.isFinite(rawEnd)
          ? Math.max(startLine, rawEnd)
          : startLine;
      } else {
        const proseEl = el.parentElement;
        const segStartLine = Number(proseEl?.dataset.segStartLine || 0);
        const bkStart = Number(el.dataset.bkStart || 0);
        const bkEndAttr = el.getAttribute('data-bk-end');
        const bkEnd =
          bkEndAttr !== null ? Number(bkEndAttr) : bkStart + 1;
        const rawStart =
          (Number.isFinite(segStartLine) ? segStartLine : 0) +
          (Number.isFinite(bkStart) ? bkStart : 0);
        startLine = Math.max(1, rawStart);
        const rawEnd = Number.isFinite(bkEnd)
          ? (Number.isFinite(segStartLine) ? segStartLine : 0) + bkEnd - 1
          : startLine;
        endLine = Math.max(startLine, rawEnd);
      }
      return { startLine, endLine };
    },
    []
  );

  // Register viewport sampler on ReadingSurface (including split preview pane) so mode switches preserve scroll
  useLayoutEffect(() => {
    if (!activeFilePath) return;
    return registerActiveViewportSampler(() => {
      const scrollEl = scrollContainerRef.current;
      const articleEl = articleRef.current;
      if (!scrollEl || !articleEl) return null;
      if (scrollEl.scrollTop <= 2) {
        return {
          path: activeFilePath,
          line: 1,
          intraBlockRatio: 0,
          atTop: true,
        };
      }
      const topContentInset = getScrollTopContentInset(scrollEl);
      const viewportTop = scrollEl.getBoundingClientRect().top + topContentInset;
      const blockEls = articleEl.querySelectorAll<HTMLElement>(
        '.beread-html-block[data-start-line], .beread-prose > [data-bk-start]'
      );
      let fallbackLastLine: number | null = null;
      for (let i = 0; i < blockEls.length; i += 1) {
        const el = blockEls[i];
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0 && rect.width <= 0) continue;
        const { startLine, endLine } = getRenderedBlockLineSpan(el);
        fallbackLastLine = endLine;
        if (rect.bottom > viewportTop) {
          const blockRatio = clampViewportRatio(
            (viewportTop - rect.top) / Math.max(1, rect.height)
          );
          const lineCount = Math.max(1, endLine - startLine + 1);
          const scaledOffset = Math.min(
            lineCount - 1e-6,
            Math.max(0, blockRatio * lineCount)
          );
          const wholeOffset =
            blockRatio >= 1 ? lineCount - 1 : Math.floor(scaledOffset);
          const sampledLine = Math.min(endLine, startLine + wholeOffset);
          const intraLineRatio =
            blockRatio >= 1
              ? 1
              : clampViewportRatio(scaledOffset - wholeOffset);
          return {
            path: activeFilePath,
            line: sampledLine,
            intraBlockRatio: intraLineRatio,
            atTop: false,
          };
        }
      }
      if (fallbackLastLine !== null) {
        return {
          path: activeFilePath,
          line: fallbackLastLine,
          intraBlockRatio: 1,
          atTop: false,
        };
      }
      return null;
    }, 'reading');
  }, [activeFilePath, getRenderedBlockLineSpan]);

  // Restore viewport position when switching into Read / Split mode on the same document
  useLayoutEffect(() => {
    if (!activeFilePath) {
      pendingModeAnchorRef.current = null;
      return;
    }
    const livePendingTarget = useVaultStore.getState().pendingScrollTarget;
    if (livePendingTarget && livePendingTarget.path === activeFilePath) {
      pendingModeAnchorRef.current = null;
      if (debounceMs === 0) {
        consumeModeSwitchViewportAnchor(activeFilePath);
      }
      return;
    }

    const storedAnchor = peekModeSwitchViewportAnchor(activeFilePath);
    if (storedAnchor) {
      pendingModeAnchorRef.current = storedAnchor;
    }
    const anchor =
      pendingModeAnchorRef.current?.path === activeFilePath
        ? pendingModeAnchorRef.current
        : null;
    if (!anchor) return;

    const scrollEl = scrollContainerRef.current;
    const articleEl = articleRef.current;
    if (!scrollEl || !articleEl) return;

    const finalizeAnchor = (nextScrollTop: number) => {
      pendingScrollRestoreRef.current = null;
      pendingModeAnchorRef.current = null;
      if (debounceMs === 0) {
        consumeModeSwitchViewportAnchor(activeFilePath);
      }
      const clampedTop = Math.max(0, Math.round(nextScrollTop));
      isRestoringScrollRef.current = true;
      scrollEl.scrollTop = clampedTop;
      lastProgrammaticScrollTopRef.current = scrollEl.scrollTop;
      readingScrollByPath.set(activeFilePath, scrollEl.scrollTop);
      isRestoringScrollRef.current = false;
      if (debounceMs === 0) {
        scheduleActiveHeadingSync();
      }
      if (typeof Event === 'function') {
        scrollEl.dispatchEvent(new Event('scroll'));
      }
    };

    if (anchor.atTop) {
      finalizeAnchor(0);
      return;
    }

    const targetEl = findElementByLineInArticle(
      articleEl,
      anchor.line,
      isRenderComplete
    );
    if (!targetEl) {
      if (!isRenderComplete) {
        return;
      }
      finalizeAnchor(0);
      return;
    }

    const topContentInset = getScrollTopContentInset(scrollEl);
    const rect = targetEl.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    const { startLine, endLine } = getRenderedBlockLineSpan(targetEl);
    const lineCount = Math.max(1, endLine - startLine + 1);
    const clampedTargetLine = Math.max(
      startLine,
      Math.min(endLine, Math.floor(anchor.line))
    );
    const effectiveBlockRatio = clampViewportRatio(
      (clampedTargetLine -
        startLine +
        clampViewportRatio(anchor.intraBlockRatio)) /
        lineCount
    );
    const nextScrollTop =
      rect.top -
      scrollRect.top +
      scrollEl.scrollTop -
      topContentInset +
      effectiveBlockRatio * rect.height;
    finalizeAnchor(nextScrollTop);
  }, [
    activeFilePath,
    itemBatches,
    isRenderComplete,
    pendingScrollTarget,
    debounceMs,
    getRenderedBlockLineSpan,
    scheduleActiveHeadingSync,
  ]);

  useEffect(() => {
    if (
      debounceMs > 0 ||
      !activeFilePath ||
      typeof IntersectionObserver !== 'undefined'
    ) {
      return;
    }
    scheduleActiveHeadingSync();
  }, [
    debounceMs,
    activeFilePath,
    renderedItemsCount,
    isRenderComplete,
    scheduleActiveHeadingSync,
  ]);

  useEffect(() => {
    return () => {
      if (activeHeadingRafRef.current !== null) {
        window.cancelAnimationFrame(activeHeadingRafRef.current);
        activeHeadingRafRef.current = null;
      }
    };
  }, []);

  const handleSelectOutlineHeading = useCallback(
    (item: OutlineHeadingItem) => {
      if (!activeFilePath) return;
      const articleEl = articleRef.current;
      const headingEl = articleEl
        ? findHeadingBySlugInArticle(articleEl, item.id)
        : null;
      if (headingEl) {
        pendingScrollRestoreRef.current = null;
        headingEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        flashReadingTargetElement(headingEl, 1500);
        setActiveHeadingId(item.id);
        return;
      }
      useVaultStore.getState().requestScrollTarget({
        path: activeFilePath,
        headingSlug: item.id,
        line: item.line,
      });
    },
    [activeFilePath]
  );

  // Consume PendingScrollTarget (from wikilinks, outline TOC, vault search, etc.)
  useEffect(() => {
    if (!pendingScrollTarget || !activeFilePath) return;
    if (pendingScrollTarget.path !== activeFilePath) return;
    const articleEl = articleRef.current;
    if (!articleEl) return;

    // Prevent saved scrollTop restoration from fighting the requested jump target.
    pendingScrollRestoreRef.current = null;

    let targetEl: HTMLElement | null = null;
    if (pendingScrollTarget.headingSlug) {
      targetEl = findHeadingBySlugInArticle(
        articleEl,
        pendingScrollTarget.headingSlug
      );
    }

    if (!targetEl && pendingScrollTarget.line !== undefined) {
      targetEl = findElementByLineInArticle(
        articleEl,
        pendingScrollTarget.line,
        isRenderComplete
      );
    }

    if (pendingScrollTarget.highlightQuery) {
      const searchScope = targetEl ?? articleEl;
      const scopedRanges = collectTextRangesInContainer(
        searchScope,
        pendingScrollTarget.highlightQuery,
        false,
        1
      );
      if (scopedRanges.length > 0) {
        const containerNode = scopedRanges[0].startContainer;
        const matchedEl =
          containerNode instanceof HTMLElement
            ? containerNode
            : containerNode.parentElement;
        if (matchedEl) {
          targetEl = matchedEl;
        }
      } else if (!targetEl) {
        const allRanges = collectTextRangesInContainer(
          articleEl,
          pendingScrollTarget.highlightQuery,
          false,
          1
        );
        if (allRanges.length > 0) {
          const containerNode = allRanges[0].startContainer;
          const matchedEl =
            containerNode instanceof HTMLElement
              ? containerNode
              : containerNode.parentElement;
          if (matchedEl) {
            targetEl = matchedEl;
          }
        }
      }
    }

    if (!targetEl && !isRenderComplete) {
      return;
    }

    if (targetEl) {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      flashReadingTargetElement(targetEl, 1600);
      if (pendingScrollTarget.headingSlug && targetEl.id) {
        setActiveHeadingId(targetEl.id);
      }
    }

    if (debounceMs === 0) {
      clearPendingScrollTarget(pendingScrollTarget.seq);
    }
  }, [
    pendingScrollTarget,
    activeFilePath,
    itemBatches,
    isRenderComplete,
    debounceMs,
    clearPendingScrollTarget,
  ]);

  // In-page Find & Replace (primary Reading view when debounceMs === 0)
  const scrollFindRangeIntoView = useCallback((range: Range) => {
    const rect =
      typeof range.getBoundingClientRect === 'function'
        ? range.getBoundingClientRect()
        : null;
    const scrollEl = scrollContainerRef.current;
    if (scrollEl && rect && (rect.width > 0 || rect.height > 0)) {
      const containerRect = scrollEl.getBoundingClientRect();
      const targetScrollTop = Math.max(
        0,
        scrollEl.scrollTop +
          (rect.top - containerRect.top) -
          containerRect.height / 2 +
          rect.height / 2
      );
      scrollEl.scrollTo({ top: targetScrollTop, behavior: 'smooth' });
      return;
    }
    const parentEl =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement;
    parentEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  // Effect A: collect match ranges + exact raw Markdown offsets and update the
  // 'beread-find' highlight without re-scanning on active-match navigation.
  useEffect(() => {
    if (debounceMs > 0 || !inPageFind.open || !activeFilePath || !findQuery) {
      findMatchesRef.current = [];
      findRangesQueryKeyRef.current = '';
      pendingFindAdvanceAfterRawOffsetRef.current = null;
      prevFindMatchCountRef.current = 0;
      shouldForceScrollOnMatchesRef.current = false;
      setFindMatchCount(0);
      setFindActiveIndex(-1);
      clearCssFindHighlights();
      return;
    }

    const queryKey = `${activeFilePath}:${findCaseSensitive ? '1' : '0'}:${findQuery}`;

    const runScan = () => {
      const articleEl = articleRef.current;
      if (!articleEl) {
        findMatchesRef.current = [];
        findRangesQueryKeyRef.current = '';
        pendingFindAdvanceAfterRawOffsetRef.current = null;
        prevFindMatchCountRef.current = 0;
        shouldForceScrollOnMatchesRef.current = false;
        setFindMatchCount(0);
        setFindActiveIndex(-1);
        clearCssFindHighlights();
        return;
      }

      const matches = collectReadingFindMatches(
        articleEl,
        renderContent,
        findQuery,
        findCaseSensitive
      );
      findMatchesRef.current = matches;
      findRangesQueryKeyRef.current = queryKey;
      const count = matches.length;
      const prevCount = prevFindMatchCountRef.current;
      prevFindMatchCountRef.current = count;
      if (prevCount === 0 && count > 0) {
        shouldForceScrollOnMatchesRef.current = true;
      }
      setFindMatchCount(count);

      const pendingAdvanceOffset = pendingFindAdvanceAfterRawOffsetRef.current;
      pendingFindAdvanceAfterRawOffsetRef.current = null;

      if (count === 0) {
        setFindActiveIndex(-1);
      } else if (pendingAdvanceOffset !== null) {
        let nextIdx = matches.findIndex(
          (m) => m.rawFrom !== null && m.rawFrom >= pendingAdvanceOffset
        );
        if (nextIdx === -1) {
          nextIdx = 0;
        }
        setFindActiveIndex(nextIdx);
      } else {
        setFindActiveIndex((prev) => (prev >= 0 && prev < count ? prev : 0));
      }

      const highlightApi = getCssHighlightApi();
      if (highlightApi) {
        if (count > 0) {
          highlightApi.registry.set(
            'beread-find',
            new highlightApi.HighlightCtor(...matches.map((m) => m.range))
          );
        } else {
          highlightApi.registry.delete('beread-find');
          highlightApi.registry.delete('beread-find-current');
        }
      }
      setFindRangesVersion((v) => v + 1);
    };

    if (renderContent.length > LARGE_FIND_DEBOUNCE_THRESHOLD) {
      const timerId = window.setTimeout(runScan, LARGE_FIND_DEBOUNCE_MS);
      return () => window.clearTimeout(timerId);
    }

    runScan();
  }, [
    debounceMs,
    inPageFind.open,
    activeFilePath,
    findQuery,
    findCaseSensitive,
    renderContent,
    itemBatches,
    isRenderComplete,
  ]);

  // Effect B: update only 'beread-find-current' and scroll to the active range in O(1).
  useEffect(() => {
    if (debounceMs > 0 || !inPageFind.open || !activeFilePath || !findQuery) {
      return;
    }

    const queryKey = `${activeFilePath}:${findCaseSensitive ? '1' : '0'}:${findQuery}`;
    if (findRangesQueryKeyRef.current !== queryKey) {
      return;
    }

    const matches = findMatchesRef.current;
    const count = matches.length;
    const resolvedIdx =
      count === 0
        ? -1
        : findActiveIndex >= 0 && findActiveIndex < count
          ? findActiveIndex
          : 0;
    const activeRange = resolvedIdx >= 0 ? matches[resolvedIdx].range : null;

    const highlightApi = getCssHighlightApi();
    if (highlightApi) {
      if (activeRange) {
        highlightApi.registry.set(
          'beread-find-current',
          new highlightApi.HighlightCtor(activeRange)
        );
      } else {
        highlightApi.registry.delete('beread-find-current');
      }
    }

    const scrollKey = `${inPageFind.openSeq}:${findScrollSeq}`;
    const shouldScroll =
      activeRange !== null &&
      (lastAppliedFindScrollKeyRef.current !== scrollKey ||
        shouldForceScrollOnMatchesRef.current);
    if (shouldScroll && activeRange) {
      shouldForceScrollOnMatchesRef.current = false;
      lastAppliedFindScrollKeyRef.current = scrollKey;
      scrollFindRangeIntoView(activeRange);
      if (!highlightApi) {
        const parentEl =
          activeRange.startContainer instanceof HTMLElement
            ? activeRange.startContainer
            : activeRange.startContainer.parentElement;
        if (parentEl) {
          flashReadingTargetElement(parentEl, 1200);
        }
      }
    }
  }, [
    debounceMs,
    inPageFind.open,
    inPageFind.openSeq,
    activeFilePath,
    findQuery,
    findCaseSensitive,
    findActiveIndex,
    findScrollSeq,
    findRangesVersion,
    scrollFindRangeIntoView,
  ]);

  useEffect(() => {
    return () => {
      clearCssFindHighlights();
    };
  }, []);

  const handleFindQueryChange = useCallback((q: string) => {
    pendingFindAdvanceAfterRawOffsetRef.current = null;
    setFindQuery(q);
    setFindActiveIndex(q ? 0 : -1);
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleToggleFindCaseSensitive = useCallback(() => {
    pendingFindAdvanceAfterRawOffsetRef.current = null;
    setFindCaseSensitive((prev) => !prev);
    setFindActiveIndex(0);
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleFindNext = useCallback(() => {
    pendingFindAdvanceAfterRawOffsetRef.current = null;
    const count = findMatchesRef.current.length;
    if (count === 0) return;
    setFindActiveIndex((prev) => (prev < 0 ? 0 : (prev + 1) % count));
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleFindPrev = useCallback(() => {
    pendingFindAdvanceAfterRawOffsetRef.current = null;
    const count = findMatchesRef.current.length;
    if (count === 0) return;
    setFindActiveIndex((prev) =>
      prev < 0 ? count - 1 : (prev - 1 + count) % count
    );
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleReplaceCurrentInReading = useCallback(() => {
    if (surfaceMode !== 'edit' || !activeFilePath || editingBlock || !findQuery) {
      return;
    }
    const matches = findMatchesRef.current;
    if (matches.length === 0) return;

    const targetIdx =
      findActiveIndex >= 0 && findActiveIndex < matches.length
        ? findActiveIndex
        : 0;
    const activeMatch = matches[targetIdx];
    if (
      !activeMatch ||
      activeMatch.rawFrom === null ||
      activeMatch.rawTo === null
    ) {
      return;
    }

    const state = useVaultStore.getState();
    const rawContent = state.content;
    const { rawFrom, rawTo } = activeMatch;
    if (rawFrom < 0 || rawTo > rawContent.length || rawFrom >= rawTo) {
      return;
    }

    const normalizedReplacement = normalizeReplacementLineEndings(
      rawContent,
      findReplaceText
    );
    // Advance findActiveIndex past the inserted replacement so `foo` -> `foobar`
    // moves to the next occurrence instead of looping on the same match.
    pendingFindAdvanceAfterRawOffsetRef.current =
      rawFrom + normalizedReplacement.length;

    const nextContent =
      rawContent.slice(0, rawFrom) +
      normalizedReplacement +
      rawContent.slice(rawTo);
    state.updateContentFromEditor(nextContent);
    void state.saveDocumentSurgical();
    setFindScrollSeq((n) => n + 1);
  }, [
    surfaceMode,
    activeFilePath,
    editingBlock,
    findQuery,
    findActiveIndex,
    findReplaceText,
  ]);

  const handleReplaceAllInReading = useCallback(() => {
    if (surfaceMode !== 'edit' || !activeFilePath || editingBlock || !findQuery) {
      return;
    }
    const state = useVaultStore.getState();
    const rawContent = state.content;
    const matches = findReplaceableRawMatchesInDocument(
      rawContent,
      findQuery,
      findCaseSensitive
    );
    if (matches.length === 0) return;

    const normalizedReplacement = normalizeReplacementLineEndings(
      rawContent,
      findReplaceText
    );
    let nextContent = '';
    let cursor = 0;
    for (let i = 0; i < matches.length; i++) {
      const { rawFrom, rawTo } = matches[i];
      if (rawFrom < cursor || rawTo > rawContent.length || rawFrom >= rawTo) {
        continue;
      }
      nextContent += rawContent.slice(cursor, rawFrom) + normalizedReplacement;
      cursor = rawTo;
    }
    nextContent += rawContent.slice(cursor);

    pendingFindAdvanceAfterRawOffsetRef.current = null;
    state.updateContentFromEditor(nextContent);
    void state.saveDocumentSurgical();
    setFindActiveIndex(-1);
  }, [
    surfaceMode,
    activeFilePath,
    editingBlock,
    findQuery,
    findCaseSensitive,
    findReplaceText,
  ]);

  const handleCloseFind = useCallback(() => {
    pendingFindAdvanceAfterRawOffsetRef.current = null;
    clearCssFindHighlights();
    closeInPageFind();
  }, [closeInPageFind]);

  const handleScroll = useCallback(() => {
    setTextSelPill((prev) => (prev ? null : prev));
    if (debounceMs === 0) {
      scheduleActiveHeadingSync();
    }
    if (
      isRestoringScrollRef.current ||
      pendingScrollRestoreRef.current !== null ||
      !activeFilePath
    ) {
      return;
    }
    const el = scrollContainerRef.current;
    if (!el) return;
    if (Math.abs(el.scrollTop - lastProgrammaticScrollTopRef.current) > 1) {
      lastProgrammaticScrollTopRef.current = -1;
      markViewportPaneInteracted('reading');
    }
    readingScrollByPath.set(activeFilePath, el.scrollTop);
  }, [activeFilePath, debounceMs, scheduleActiveHeadingSync]);

  // Capture Cmd+L / Ctrl+L when prose text inside ReadingSurface is selected.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'l') return;
      if (!activeFilePath) return;
      const container = scrollContainerRef.current;
      if (!container) return;

      const selection = window.getSelection();
      const selectedText = selection?.toString().trim() ?? '';
      if (!selectedText || !selection || selection.rangeCount === 0) return;

      const inSurface =
        isNodeInsideContainer(selection.anchorNode, container) ||
        isNodeInsideContainer(selection.focusNode, container);
      if (!inSurface) return;

      e.preventDefault();
      const range = selection.getRangeAt(0);
      const liveContent = useVaultStore.getState().content;
      const lineRange = resolveSelectionLineRange(
        range,
        liveContent,
        getLiveLineByteIndex()
      );
      const fileName = activeFilePath.split('/').pop() ?? activeFilePath;
      addContextChip({
        id: lineRange
          ? `selection:${activeFilePath}:${lineRange.startLine}-${lineRange.endLine}`
          : `selection:${activeFilePath}:${selectedText.slice(0, 80)}`,
        kind: 'selection',
        label: lineRange
          ? lineRange.startLine === lineRange.endLine
            ? `${fileName} L${lineRange.startLine}`
            : `${fileName} L${lineRange.startLine}-${lineRange.endLine}`
          : `${fileName} selection`,
        path: activeFilePath,
        ...(lineRange
          ? { startLine: lineRange.startLine, endLine: lineRange.endLine }
          : {}),
        excerpt: selectedText.slice(0, 800),
      });
      onOpenAiSidebar();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeFilePath, addContextChip, onOpenAiSidebar, getLiveLineByteIndex]);

  const handleReadingPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) {
        pointerDownRef.current = null;
        return;
      }
      pointerDownRef.current = { x: e.clientX, y: e.clientY };

      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;

      if (
        surfaceModeRef.current === 'read' &&
        targetEl &&
        !targetEl.closest('.beread-text-sel-pill')
      ) {
        setTextSelPill((prev) => (prev ? null : prev));
      }

      // Mode 2 safe block-to-block switching: capture Block B's logical target
      // before mousedown blurs Block A and potentially triggers an async/fast patch.
      if (
        surfaceModeRef.current === 'edit' &&
        editingBlockRef.current &&
        !editErrorRef.current &&
        targetEl
      ) {
        if (
          targetEl.closest(
            'a, .beread-html-block, .beread-block-editor-host, .beread-block-editor, .beread-ai-mod-gutter, input, textarea, select'
          )
        ) {
          return;
        }

        // Ignore foldable list chevron/badge clicks so folding never queues a block edit.
        const foldableLi = findFoldableLiAtPoint(
          articleRef.current,
          targetEl,
          e.clientX,
          e.clientY
        );
        if (foldableLi) {
          return;
        }

        let candidateTarget: PendingEditTarget | null = null;
        if (!targetEl.closest('button')) {
          const hit = findProseBlockTarget(targetEl);
          if (hit) {
            candidateTarget = {
              kind: 'prose',
              proseKey: hit.proseKey,
              segStartLine: hit.segStartLine,
              bkStart: hit.bkStart,
              bkEnd: hit.bkEnd,
              clickCoords: { x: e.clientX, y: e.clientY },
            };
          }
        }

        if (!candidateTarget) return;

        switchPointerUpCleanupRef.current?.();
        pendingSwitchCandidateRef.current = {
          target: candidateTarget,
          startX: e.clientX,
          startY: e.clientY,
        };

        const cleanupSwitch = () => {
          window.removeEventListener('pointerup', onSwitchPointerUp);
          window.removeEventListener('pointercancel', onSwitchPointerCancel);
          if (switchPointerUpCleanupRef.current === cleanupSwitch) {
            switchPointerUpCleanupRef.current = null;
          }
        };

        const onSwitchPointerUp = (upEvent: PointerEvent) => {
          cleanupSwitch();
          const cand = pendingSwitchCandidateRef.current;
          pendingSwitchCandidateRef.current = null;
          if (!cand) return;

          if (Math.hypot(upEvent.clientX - cand.startX, upEvent.clientY - cand.startY) > 4) {
            return;
          }
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
            return;
          }
          if (editErrorRef.current) {
            showToast('当前块的修改还没保存成功，请先保存或按 Esc 放弃', 'error');
            return;
          }

          handledSwitchOnPointerUpRef.current = true;
          window.requestAnimationFrame(() => {
            handledSwitchOnPointerUpRef.current = false;
          });

          if (isSavingBlockRef.current) {
            pendingEditTargetRef.current = cand.target;
            return;
          }
          if (editingBlockRef.current) {
            pendingEditTargetRef.current = cand.target;
            const activeEl = document.activeElement;
            if (
              activeEl instanceof HTMLElement &&
              activeEl.closest('.beread-block-editor')
            ) {
              activeEl.blur();
            } else {
              deferredOpenTargetRef.current = cand.target;
              pendingEditTargetRef.current = null;
              closeBlockEditor();
              setDeferredOpenSeq((n) => n + 1);
            }
            return;
          }

          deferredOpenTargetRef.current = cand.target;
          setDeferredOpenSeq((n) => n + 1);
        };

        const onSwitchPointerCancel = () => {
          cleanupSwitch();
          pendingSwitchCandidateRef.current = null;
        };

        switchPointerUpCleanupRef.current = cleanupSwitch;
        window.addEventListener('pointerup', onSwitchPointerUp);
        window.addEventListener('pointercancel', onSwitchPointerCancel);
      }
    },
    [closeBlockEditor, showToast]
  );

  const scrollToInDocumentAnchor = useCallback((rawHref: string): boolean => {
    const rawFragment = rawHref.startsWith('#') ? rawHref.slice(1) : rawHref;
    if (!rawFragment) return false;

    let decodedId = rawFragment;
    try {
      decodedId = decodeURIComponent(rawFragment);
    } catch {
      decodedId = rawFragment;
    }

    const articleEl = articleRef.current;
    const scrollEl = scrollContainerRef.current;
    if (!articleEl || !scrollEl) return false;

    const findById = (id: string): HTMLElement | null => {
      if (!id) return null;
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        const bySelector = articleEl.querySelector<HTMLElement>(
          `#${CSS.escape(id)}`
        );
        if (bySelector) return bySelector;
      }
      const candidates = articleEl.querySelectorAll<HTMLElement>('[id]');
      for (let i = 0; i < candidates.length; i++) {
        if (candidates[i].id === id) return candidates[i];
      }
      return null;
    };

    const sluggedId = slugifyHeading(decodedId);
    const target =
      findById(decodedId) ??
      (decodedId !== rawFragment ? findById(rawFragment) : null) ??
      (sluggedId && sluggedId !== decodedId && sluggedId !== rawFragment
        ? findById(sluggedId)
        : null);
    if (!target) return false;

    const scrollRect = scrollEl.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const topbarOffsetPx = 72;
    const nextScrollTop = Math.max(
      0,
      scrollEl.scrollTop + (targetRect.top - scrollRect.top) - topbarOffsetPx
    );
    scrollEl.scrollTo({
      top: nextScrollTop,
      behavior: 'smooth',
    });
    return true;
  }, []);

  const openRelativeMarkdownHref = useCallback(
    (
      rawHref: string,
      options?: { newTab?: boolean; baseFilePath?: string }
    ) => {
      const sourceFilePath = options?.baseFilePath || activeFilePath;
      if (!sourceFilePath) return;
      const resolved = resolveRelativeMarkdownLink(
        rawHref,
        sourceFilePath,
        vaultPath
      );
      if (!resolved) return;

      const hashIdx = rawHref.indexOf('#');
      const rawHash = hashIdx !== -1 ? rawHref.slice(hashIdx + 1) : '';
      let decodedHash = rawHash;
      try {
        decodedHash = decodeURIComponent(rawHash);
      } catch {
        decodedHash = rawHash;
      }
      const headingSlug = decodedHash ? slugifyHeading(decodedHash) : '';
      const newTab = Boolean(options?.newTab);
      if (headingSlug) {
        void useVaultStore.getState().openFileAtTarget(resolved, {
          headingSlug,
          ...(newTab ? { newTab: true } : {}),
        });
      } else if (newTab) {
        void selectFile(resolved, { newTab: true });
      } else {
        void selectFile(resolved);
      }
    },
    [activeFilePath, vaultPath, selectFile]
  );

  const openWikilinkAnchor = useCallback(
    (anyLink: Element, newTab: boolean) => {
      const target = anyLink.getAttribute('data-wikilink-target') ?? '';
      const heading = anyLink.getAttribute('data-wikilink-heading') ?? '';
      const enclosingEmbedCard = anyLink
        .closest('.beread-embed-body')
        ?.closest('.beread-embed-card');
      const baseFilePath =
        enclosingEmbedCard?.getAttribute('data-embed-resolved-path') ||
        activeFilePath ||
        '';
      const state = useVaultStore.getState();
      const resolved = resolveWikilinkTarget(
        target,
        heading,
        state.tree,
        baseFilePath,
        vaultPath
      );
      if (resolved.exists && resolved.path) {
        if (resolved.path === activeFilePath && resolved.headingSlug) {
          const articleEl = articleRef.current;
          const headingEl = articleEl
            ? findHeadingBySlugInArticle(articleEl, resolved.headingSlug)
            : null;
          if (headingEl) {
            pendingScrollRestoreRef.current = null;
            headingEl.scrollIntoView({
              behavior: 'smooth',
              block: 'start',
            });
            flashReadingTargetElement(headingEl, 1500);
            setActiveHeadingId(headingEl.id || resolved.headingSlug);
          } else {
            state.requestScrollTarget({
              path: activeFilePath,
              headingSlug: resolved.headingSlug,
            });
          }
        } else {
          const targetOpts: { headingSlug?: string; newTab?: boolean } = {};
          if (resolved.headingSlug) {
            targetOpts.headingSlug = resolved.headingSlug;
          }
          if (newTab) {
            targetOpts.newTab = true;
          }
          void state.openFileAtTarget(
            resolved.path,
            Object.keys(targetOpts).length > 0 ? targetOpts : undefined
          );
        }
      } else if (!resolved.exists && resolved.suggestedCreateRelPath) {
        if (newTab) {
          void state.createNote(resolved.suggestedCreateRelPath, { newTab: true });
        } else {
          void state.createNote(resolved.suggestedCreateRelPath);
        }
      }
    },
    [activeFilePath, vaultPath]
  );

  const handleReadingMouseDown = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (e.button !== 1 || !activeFilePath) return;
      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      const embedOpenBtn = targetEl?.closest('.beread-embed-open-btn');
      if (embedOpenBtn) {
        e.preventDefault();
        return;
      }
      const anyLink = targetEl?.closest('a');
      if (!anyLink) return;
      const isWikilink =
        anyLink.classList.contains('beread-wikilink') ||
        anyLink.hasAttribute('data-wikilink-target');
      const mdLink = targetEl?.closest('a[data-beread-md-link]');
      const isInternalMdLink = Boolean(mdLink && mdLink.closest('.beread-prose'));
      const rawAnchorHref = (anyLink.getAttribute('href') ?? '').trim();
      const isLocalFileMdLink =
        isSafeLocalFileUrl(rawAnchorHref) &&
        isMarkdownFilePath(decodeFileUrlToPosixPath(rawAnchorHref) ?? '');
      if (isWikilink || isInternalMdLink || isLocalFileMdLink) {
        e.preventDefault();
      }
    },
    [activeFilePath]
  );

  const openExternalUrl = useCallback((url: string) => {
    if (isTauriRuntime()) {
      void import('@tauri-apps/plugin-opener')
        .then(({ openUrl }) => openUrl(url))
        .catch(() => {
          if (typeof window !== 'undefined') {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
        });
    } else if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }, []);

  const openFileUrlHref = useCallback((rawHref: string, newTab: boolean) => {
    const absPath = decodeFileUrlToPosixPath(rawHref);
    if (!absPath) return;
    if (isMarkdownFilePath(absPath)) {
      const hashIdx = rawHref.indexOf('#');
      const rawHash = hashIdx !== -1 ? rawHref.slice(hashIdx + 1) : '';
      let decodedHash = rawHash;
      try {
        decodedHash = decodeURIComponent(rawHash);
      } catch {
        decodedHash = rawHash;
      }
      const headingSlug = decodedHash ? slugifyHeading(decodedHash) : '';
      if (headingSlug) {
        void useVaultStore.getState().openFileAtTarget(absPath, {
          headingSlug,
          ...(newTab ? { newTab: true } : {}),
        });
      } else if (newTab) {
        void useVaultStore.getState().selectFile(absPath, { newTab: true });
      } else {
        void useVaultStore.getState().selectFile(absPath);
      }
    } else {
      const vaultState = useVaultStore.getState();
      const fileName = absPath.split('/').pop() ?? absPath;
      void vaultState.revealInFinder(absPath).catch(() => {
        vaultState.notifyStatus(`无法在 Finder 中定位：${fileName}`);
      });
    }
  }, []);

  const handleReadingAuxClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (e.button !== 1 || !activeFilePath) return;
      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      if (!targetEl) return;

      const embedOpenBtn = targetEl.closest('.beread-embed-open-btn');
      if (embedOpenBtn) {
        e.preventDefault();
        openWikilinkAnchor(embedOpenBtn, true);
        return;
      }

      const anyLink = targetEl.closest('a');
      if (!anyLink) return;
      if (
        anyLink.classList.contains('beread-wikilink') ||
        anyLink.hasAttribute('data-wikilink-target')
      ) {
        e.preventDefault();
        openWikilinkAnchor(anyLink, true);
        return;
      }

      const mdLink = targetEl.closest('a[data-beread-md-link]');
      if (mdLink && mdLink.closest('.beread-prose')) {
        const rawHref =
          mdLink.getAttribute('data-beread-md-link') ??
          mdLink.getAttribute('href') ??
          '';
        if (rawHref) {
          e.preventDefault();
          const embedBase =
            mdLink
              .closest('.beread-embed-body')
              ?.closest('.beread-embed-card')
              ?.getAttribute('data-embed-resolved-path') || undefined;
          openRelativeMarkdownHref(rawHref, {
            newTab: true,
            baseFilePath: embedBase,
          });
        }
        return;
      }

      const rawAnchorHref = (anyLink.getAttribute('href') ?? '').trim();
      if (isSafeLocalFileUrl(rawAnchorHref)) {
        e.preventDefault();
        openFileUrlHref(rawAnchorHref, true);
      }
    },
    [activeFilePath, openFileUrlHref, openRelativeMarkdownHref, openWikilinkAnchor]
  );

  const handleOpenShadowLink = useCallback(
    (rawHref: string) => {
      const trimmed = rawHref.trim();
      if (!trimmed) return;

      if (trimmed.startsWith('#')) {
        scrollToInDocumentAnchor(trimmed);
        return;
      }

      if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) {
        openExternalUrl(trimmed);
        return;
      }

      if (isSafeLocalFileUrl(trimmed)) {
        openFileUrlHref(trimmed, false);
        return;
      }

      if (!activeFilePath || !isRelativeMarkdownLink(trimmed)) {
        return;
      }

      openRelativeMarkdownHref(trimmed);
    },
    [
      activeFilePath,
      openExternalUrl,
      openFileUrlHref,
      openRelativeMarkdownHref,
      scrollToInDocumentAnchor,
    ]
  );

  const handleReadingClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!activeFilePath) return;
      const targetEl =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      if (!targetEl) return;

      // 1a. Note embed card open button (`打开笔记`) reuses the wikilink navigation flow.
      const embedOpenBtn = targetEl.closest('.beread-embed-open-btn');
      if (embedOpenBtn) {
        e.preventDefault();
        e.stopPropagation();
        openWikilinkAnchor(embedOpenBtn, e.metaKey || e.ctrlKey);
        return;
      }

      // 1. Handle wikilinks, in-document anchors, internal `.md`/`.mdx` links, external URLs, and `file://` links first.
      const anyLink = targetEl.closest('a');
      if (anyLink) {
        const openInNewTab = e.metaKey || e.ctrlKey;
        if (
          anyLink.classList.contains('beread-wikilink') ||
          anyLink.hasAttribute('data-wikilink-target')
        ) {
          e.preventDefault();
          openWikilinkAnchor(anyLink, openInNewTab);
          return;
        }
        const rawAnchorHref = anyLink.getAttribute('href') ?? '';
        if (rawAnchorHref.startsWith('#')) {
          e.preventDefault();
          scrollToInDocumentAnchor(rawAnchorHref);
          return;
        }
        const mdLink = targetEl.closest('a[data-beread-md-link]');
        if (mdLink && mdLink.closest('.beread-prose')) {
          const rawHref =
            mdLink.getAttribute('data-beread-md-link') ??
            mdLink.getAttribute('href') ??
            '';
          if (rawHref) {
            e.preventDefault();
            const embedBase =
              mdLink
                .closest('.beread-embed-body')
                ?.closest('.beread-embed-card')
                ?.getAttribute('data-embed-resolved-path') || undefined;
            openRelativeMarkdownHref(rawHref, {
              ...(openInNewTab ? { newTab: true } : {}),
              ...(embedBase ? { baseFilePath: embedBase } : {}),
            });
          }
          return;
        }
        const trimmedHref = rawAnchorHref.trim();
        if (/^(?:https?:\/\/|mailto:)/i.test(trimmedHref)) {
          e.preventDefault();
          openExternalUrl(trimmedHref);
          return;
        }
        if (isSafeLocalFileUrl(trimmedHref)) {
          e.preventDefault();
          openFileUrlHref(trimmedHref, openInNewTab);
          return;
        }
        return;
      }

      // 1b. Code block Copy button (non-mutating UI action, active in read & edit modes).
      const copyBtn = targetEl.closest('[data-beread-copy-code]');
      if (copyBtn instanceof HTMLElement) {
        e.preventDefault();
        e.stopPropagation();
        const codeBlock = copyBtn.closest('.beread-code-block');
        const codeText =
          codeBlock?.querySelector('pre code')?.textContent ??
          codeBlock?.querySelector('pre')?.textContent ??
          '';
        void copyTextToClipboard(codeText).then((copied) => {
          if (!copied || !copyBtn.isConnected) return;
          if (!copyBtn.dataset.bereadCopyPrevLabel) {
            copyBtn.dataset.bereadCopyPrevLabel =
              copyBtn.textContent ?? '复制';
          }
          const prevTimer = Number(copyBtn.dataset.bereadCopyTimerId ?? '');
          if (Number.isFinite(prevTimer) && prevTimer > 0) {
            window.clearTimeout(prevTimer);
          }
          copyBtn.textContent = '已复制';
          copyBtn.setAttribute('data-copied', 'true');
          const timerId = window.setTimeout(() => {
            if (copyBtn.isConnected) {
              copyBtn.textContent =
                copyBtn.dataset.bereadCopyPrevLabel ?? '复制';
              copyBtn.removeAttribute('data-copied');
            }
            delete copyBtn.dataset.bereadCopyTimerId;
          }, 1500);
          copyBtn.dataset.bereadCopyTimerId = String(timerId);
        });
        return;
      }

      // 1c. Foldable callout toggle (pure UI state, never mutates document).
      const calloutTitle = targetEl.closest(
        '.beread-callout[data-callout-foldable="true"] > .beread-callout-title'
      );
      if (calloutTitle instanceof HTMLElement) {
        const calloutEl = calloutTitle.parentElement;
        if (calloutEl instanceof HTMLElement) {
          e.preventDefault();
          e.stopPropagation();
          const isCollapsed =
            calloutEl.getAttribute('data-callout-collapsed') === 'true';
          calloutEl.setAttribute(
            'data-callout-collapsed',
            isCollapsed ? 'false' : 'true'
          );
          return;
        }
      }

      const down = pointerDownRef.current;
      pointerDownRef.current = null;
      const wasDrag =
        down !== null && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
      const selection = window.getSelection();
      const hasNonCollapsedSelection = Boolean(
        selection &&
          !selection.isCollapsed &&
          selection.toString().trim().length > 0
      );

      // 2. Nested list folding (active in BOTH 'read' and 'edit' modes, BEFORE Mode 1 / Mode 2 block logic).
      if (
        !wasDrag &&
        !hasNonCollapsedSelection &&
        !targetEl.closest(
          '.beread-block-editor-host, .beread-block-editor, .beread-s1-capsule, .beread-s1-margin-dot, .beread-text-sel-pill, .beread-html-block'
        )
      ) {
        const foldableLi = findFoldableLiAtPoint(
          articleRef.current,
          targetEl,
          e.clientX,
          e.clientY
        );
        if (foldableLi) {
          const isFolded = foldableLi.getAttribute('data-folded') === 'true';
          const foldKey = getFoldableListItemKey(foldableLi);
          if (isFolded) {
            foldableLi.removeAttribute('data-folded');
            if (foldKey) foldedListItemsRef.current.delete(foldKey);
          } else {
            foldableLi.setAttribute('data-folded', 'true');
            if (foldKey) foldedListItemsRef.current.add(foldKey);
          }
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      // 3. Ignore clicks inside HTML blocks, active editor, overlays, or diff controls.
      if (
        justFinishedEdgeDragRef.current ||
        targetEl.closest(
          '.beread-html-block, .beread-block-editor-host, .beread-block-editor, .beread-s1-capsule, .beread-text-sel-pill, .beread-s1-margin-dot, .beread-spotlight-edge-handle, .beread-edge-resize-badge, .beread-ai-mod-gutter, button, input, textarea, select'
        )
      ) {
        return;
      }

      // 4. Do not trigger mode click actions when user dragged or highlighted text.
      if (wasDrag || hasNonCollapsedSelection) {
        return;
      }

      // 5. Mode 1 ('read'): ZERO accidental editing; clicking outside capsule dismisses active spotlight.
      if (surfaceModeRef.current === 'read') {
        if (capsuleOpen || spotlightTargets.length > 0 || attachedQuote) {
          clearSpotlightAndCapsule();
        }
        return;
      }

      // 6. Mode 2 ('edit'): zero-confirm single-click editing.
      if (handledSwitchOnPointerUpRef.current) {
        handledSwitchOnPointerUpRef.current = false;
        return;
      }

      const hit = findProseBlockTarget(targetEl);
      if (!hit) return;

      if (editingBlockRef.current) {
        if (editErrorRef.current) {
          showToast('当前块的修改还没保存成功，请先保存或按 Esc 放弃', 'error');
          return;
        }
        const nextTarget: PendingEditTarget = {
          kind: 'prose',
          proseKey: hit.proseKey,
          segStartLine: hit.segStartLine,
          bkStart: hit.bkStart,
          bkEnd: hit.bkEnd,
          clickCoords: { x: e.clientX, y: e.clientY },
        };
        if (isSavingBlockRef.current) {
          pendingEditTargetRef.current = nextTarget;
          return;
        }
        pendingEditTargetRef.current = nextTarget;
        const activeEl = document.activeElement;
        if (
          activeEl instanceof HTMLElement &&
          activeEl.closest('.beread-block-editor')
        ) {
          activeEl.blur();
        } else {
          deferredOpenTargetRef.current = nextTarget;
          pendingEditTargetRef.current = null;
          closeBlockEditor();
          setDeferredOpenSeq((n) => n + 1);
        }
        return;
      }

      openProseBlockEditor(
        hit.proseEl,
        hit.blockEl,
        hit.proseKey,
        hit.segStartLine,
        hit.bkStart,
        hit.bkEnd,
        { x: e.clientX, y: e.clientY }
      );
    },
    [
      activeFilePath,
      openExternalUrl,
      openFileUrlHref,
      openRelativeMarkdownHref,
      openWikilinkAnchor,
      scrollToInDocumentAnchor,
      capsuleOpen,
      spotlightTargets.length,
      attachedQuote,
      clearSpotlightAndCapsule,
      openProseBlockEditor,
      closeBlockEditor,
      showToast,
    ]
  );

  const handleCommitTextEdit = useCallback(
    (patch: SurgicalPatchRequest, label: string) => {
      // Return the promise so HtmlBlockElement can roll back on failure.
      return applyHtmlBlockPatch(patch, label)
        .then(() => {
          showToast(label || 'Saved surgical edit');
        })
        .catch((err) => {
          const msg = formatSurgicalPatchError(err);
          showToast(msg, 'error');
          throw err;
        });
    },
    [applyHtmlBlockPatch, showToast]
  );

  const handleAskAiForBlock = useCallback(
    (slice: HtmlBlockSlice, focusedNodeText?: string | null) => {
      if (!activeFilePath) return;
      const fileName = activeFilePath.split('/').pop() ?? activeFilePath;
      addContextChip({
        id: `html_block:${activeFilePath}:${slice.startLine}-${slice.endLine}:${slice.blockId}`,
        kind: 'html_block',
        label: `${fileName} L${slice.startLine}-${slice.endLine}`,
        path: activeFilePath,
        startLine: slice.startLine,
        endLine: slice.endLine,
        excerpt: formatHtmlBlockExcerpt(slice.rawHtml),
        rawHtmlByteLen: utf8ByteLength(slice.rawHtml),
        ...(focusedNodeText ? { focusedNodeText } : {}),
      });
      onOpenAiSidebar();
    },
    [activeFilePath, addContextChip, onOpenAiSidebar]
  );

  const handleCreateNewNote = useCallback(() => {
    const tree = useVaultStore.getState().tree;
    const existing = new Set(tree.map((n) => n.name.toLowerCase()));
    let noteName = 'Untitled.md';
    if (existing.has('untitled.md')) {
      for (let i = 2; i < 1000; i++) {
        const candidate = `Untitled ${i}.md`;
        if (!existing.has(candidate.toLowerCase())) {
          noteName = candidate;
          break;
        }
      }
    }
    void createNote(noteName).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Failed to create note: ${msg}`, 'error');
    });
  }, [createNote, showToast]);

  const statusToastNode = toastState ? (
    <div
      className={`beread-status-toast${toastState.tone === 'error' ? ' is-error' : ''}`}
      role={toastState.tone === 'error' ? 'alert' : 'status'}
      aria-live={toastState.tone === 'error' ? 'assertive' : 'polite'}
    >
      <span className="beread-status-toast-dot" />
      <span>{toastState.message}</span>
    </div>
  ) : null;

  const editingProseKey =
    editingBlock?.kind === 'prose' ? editingBlock.proseKey : null;
  const editingChunkKey =
    editingBlock?.kind === 'prose' ? editingBlock.chunkKey : null;

  // Compute editing chunk and its immediate direct-sibling neighbor prose chunks
  // (replacing nested :has() selectors in app.css with explicit classes).
  const editingNeighborClasses = useMemo(() => {
    const editingKeys = new Set<string>();
    const beforeKeys = new Set<string>();
    const afterKeys = new Set<string>();
    if (editingBlock?.kind !== 'prose') {
      return { editingKeys, beforeKeys, afterKeys };
    }

    type DirectChildSlot =
      | { isChunk: true; key: string; isEditing: boolean }
      | { isChunk: false };
    const slots: DirectChildSlot[] = [];

    for (let b = 0; b < itemBatches.length; b++) {
      const batch = itemBatches[b];
      for (let i = 0; i < batch.length; i++) {
        const item = batch[i];
        if (item.kind === 'prose-chunk') {
          const isEditing =
            editingChunkKey !== null
              ? editingChunkKey === item.key
              : editingProseKey === item.proseKey;
          slots.push({ isChunk: true, key: item.key, isEditing });
        } else if (item.kind === 'prose-split') {
          for (let j = 0; j < item.parts.length; j++) {
            const part = item.parts[j];
            if (part.kind === 'prose') {
              const isEditing =
                editingChunkKey !== null
                  ? editingChunkKey === part.key
                  : editingProseKey === part.proseKey;
              slots.push({ isChunk: true, key: part.key, isEditing });
            } else {
              slots.push({ isChunk: false });
            }
          }
        } else {
          slots.push({ isChunk: false });
        }
      }
    }

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (!slot.isChunk || !slot.isEditing) continue;
      editingKeys.add(slot.key);
      const prev = i > 0 ? slots[i - 1] : null;
      if (prev && prev.isChunk) {
        beforeKeys.add(prev.key);
      }
      const next = i + 1 < slots.length ? slots[i + 1] : null;
      if (next && next.isChunk) {
        afterKeys.add(next.key);
      }
    }

    return { editingKeys, beforeKeys, afterKeys };
  }, [editingBlock?.kind, editingChunkKey, editingProseKey, itemBatches]);

  if (!activeFilePath) {
    return (
      <div className="beread-empty-state">
        <span>选择一篇 Markdown 文档开始阅读</span>
        <div className="beread-empty-state-actions">
          <button
            type="button"
            className="beread-open-folder-btn"
            onClick={() => {
              void openFolderPicker();
            }}
          >
            打开文件夹
          </button>
          <button
            type="button"
            className="beread-open-folder-btn"
            onClick={handleCreateNewNote}
          >
            新建笔记
          </button>
        </div>
        {statusToastNode}
      </div>
    );
  }

  const capsuleHeaderTitle =
    spotlightTargets.length > 0
      ? `修改选中 ${spotlightTargets.length} 个块 · 参考当前文档`
      : '已划选文字 · 参考当前文档';

  const activeSpotlightBox =
    isEdgeResizing && liveEdgeBoxRef.current
      ? liveEdgeBoxRef.current
      : (edgeResizeBox ?? spotlightBox);
  const isSpotlightLocked =
    surfaceMode === 'read' &&
    !isLassoDragging &&
    spotlightTargets.length > 0 &&
    activeSpotlightBox !== null;

  return (
    <>
      <div
        className="beread-reading-scroll"
        ref={scrollContainerRef}
        data-surface-mode={surfaceMode}
        data-render-complete={isRenderComplete ? 'true' : undefined}
        onScroll={handleScroll}
        onWheel={cancelPendingScrollRestore}
        onTouchStart={cancelPendingScrollRestore}
        onPointerDownCapture={() => markViewportPaneInteracted('reading')}
        onPointerDown={handleScrollPointerDown}
        onMouseDown={handleScrollMouseDown}
      >
      <article
        ref={articleRef}
        className={`beread-reading-column${surfaceMode === 'read' && spotlightTargets.length > 0 ? ' has-spotlight' : ''}${surfaceMode === 'read' && capsuleOpen ? ' has-s1-capsule' : ''}`}
        data-surface-mode={surfaceMode}
        onPointerDown={handleReadingPointerDown}
        onPointerMove={handleArticlePointerMove}
        onPointerLeave={handleArticlePointerLeave}
        onMouseDown={handleReadingMouseDown}
        onAuxClick={handleReadingAuxClick}
        onClick={handleReadingClick}
        onMouseMove={handleArticleMouseMove}
        onMouseLeave={handleArticleMouseLeave}
        onMouseUp={handleArticleMouseUp}
      >
        {isSpotlightLocked && activeSpotlightBox && (
          <>
            <div
              ref={spotlightPlateRef}
              className={`beread-spotlight-plate${isSpotlightSnapping ? ' is-snapping' : ''}${isEdgeResizing ? ' is-resizing' : ''}`}
              style={{
                left: `${activeSpotlightBox.left}px`,
                top: `${activeSpotlightBox.top}px`,
                width: `${activeSpotlightBox.width}px`,
                height: `${activeSpotlightBox.height}px`,
              }}
              aria-hidden="true"
            />
            <div
              ref={spotlightFrameRef}
              className={`beread-spotlight-frame${isCapsuleTurnStreaming ? ' is-thinking' : ''}${isEdgeResizing ? ' is-resizing' : ''}${isSpotlightSnapping ? ' is-snapping' : ''}`}
              style={{
                left: `${activeSpotlightBox.left}px`,
                top: `${activeSpotlightBox.top}px`,
                width: `${activeSpotlightBox.width}px`,
                height: `${activeSpotlightBox.height}px`,
              }}
            >
              <svg
                className={`beread-spotlight-svg${isSpotlightAnimPaused ? ' is-paused' : ''}`}
                width="100%"
                height="100%"
                aria-hidden="true"
              >
                <rect
                  className="beread-spotlight-base"
                  x="0"
                  y="0"
                  width="100%"
                  height="100%"
                  rx="12"
                  ry="12"
                  fill="none"
                  strokeWidth="1"
                />
                {isCapsuleTurnStreaming && (
                  <>
                    <rect
                      className="beread-spotlight-orbit beread-spotlight-orbit-primary-halo is-outer"
                      x="0"
                      y="0"
                      width="100%"
                      height="100%"
                      rx="12"
                      ry="12"
                      fill="none"
                      strokeWidth="7"
                      strokeLinecap="round"
                      pathLength={100}
                      strokeDasharray="12 88"
                    />
                    <rect
                      className="beread-spotlight-orbit beread-spotlight-orbit-primary-halo"
                      x="0"
                      y="0"
                      width="100%"
                      height="100%"
                      rx="12"
                      ry="12"
                      fill="none"
                      strokeWidth="3.8"
                      strokeLinecap="round"
                      pathLength={100}
                      strokeDasharray="11 89"
                    />
                    <rect
                      className="beread-spotlight-orbit beread-spotlight-orbit-primary"
                      x="0"
                      y="0"
                      width="100%"
                      height="100%"
                      rx="12"
                      ry="12"
                      fill="none"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      pathLength={100}
                      strokeDasharray="10 90"
                    />
                    <rect
                      className="beread-spotlight-orbit-counter beread-spotlight-orbit-silver-halo is-outer"
                      x="0"
                      y="0"
                      width="100%"
                      height="100%"
                      rx="12"
                      ry="12"
                      fill="none"
                      strokeWidth="6.2"
                      strokeLinecap="round"
                      pathLength={100}
                      strokeDasharray="10 90"
                    />
                    <rect
                      className="beread-spotlight-orbit-counter beread-spotlight-orbit-silver-halo"
                      x="0"
                      y="0"
                      width="100%"
                      height="100%"
                      rx="12"
                      ry="12"
                      fill="none"
                      strokeWidth="3.4"
                      strokeLinecap="round"
                      pathLength={100}
                      strokeDasharray="9 91"
                    />
                    <rect
                      className="beread-spotlight-orbit-counter beread-spotlight-orbit-silver"
                      x="0"
                      y="0"
                      width="100%"
                      height="100%"
                      rx="12"
                      ry="12"
                      fill="none"
                      strokeWidth="1.25"
                      strokeLinecap="round"
                      pathLength={100}
                      strokeDasharray="8 92"
                    />
                  </>
                )}
              </svg>
              {lockPulseSeq > 0 && (
                <div
                  key={lockPulseSeq}
                  className="beread-spotlight-pulse"
                  aria-hidden="true"
                />
              )}
              <div
                className={`beread-spotlight-edge-handle is-top${edgeResizeEdge === 'top' ? ' is-dragging' : ''}`}
                role="separator"
                aria-label="向上拖动扩展或微调圈选范围"
                onPointerDown={(e) => handleSpotlightEdgePointerDown('top', e)}
              >
                <span className="beread-spotlight-edge-grip" />
              </div>
              <div
                className={`beread-spotlight-edge-handle is-bottom${edgeResizeEdge === 'bottom' ? ' is-dragging' : ''}`}
                role="separator"
                aria-label="向下拖动扩展或微调圈选范围"
                onPointerDown={(e) =>
                  handleSpotlightEdgePointerDown('bottom', e)
                }
              >
                <span className="beread-spotlight-edge-grip" />
              </div>
              {isEdgeResizing && edgeResizeEdge && (
                <div
                  className={`beread-edge-resize-badge is-${edgeResizeEdge}`}
                  aria-live="polite"
                >
                  <span
                    className="beread-edge-resize-badge-dot"
                    aria-hidden="true"
                  />
                  <span ref={edgeResizeBadgeTextRef}>{`已覆盖 ${liveEdgeCountRef.current || edgeResizeCount} 个块`}</span>
                </div>
              )}
            </div>
          </>
        )}

        <ReadingDocumentBody
          itemBatches={itemBatches}
          trailingRemoved={renderPlan.trailingRemoved}
          isRenderComplete={isRenderComplete}
          activeFilePath={activeFilePath}
          proseDocKey={proseDocKey}
          surfaceMode={surfaceMode}
          editingProseKey={editingProseKey}
          editingNeighborClasses={editingNeighborClasses}
          onProseHtmlApplied={handleProseHtmlApplied}
          renderModifiedWrapper={renderModifiedWrapper}
          resolveAssetUrl={resolveAssetUrl}
          onCommitTextEdit={handleCommitTextEdit}
          onAskAiForBlock={handleAskAiForBlock}
          onOpenShadowLink={handleOpenShadowLink}
        />

        {surfaceMode === 'read' && marginDot && (
          <button
            type="button"
            className="beread-s1-margin-dot"
            style={{
              top: `${marginDot.top}px`,
              left: `${marginDot.left}px`,
            }}
            aria-label="圈选此块问 AI"
            title="圈选此块问 AI"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              if (!marginDot.blockEl.isConnected) return;
              const target = marginDot.proseEl
                ? buildProseSpotlightTarget(marginDot.proseEl, marginDot.blockEl)
                : buildHtmlSpotlightTarget(marginDot.blockEl);
              if (!target) return;
              setSpotlightTargets([target]);
              setLockPulseSeq((n) => n + 1);
              setAttachedQuote('');
              setAttachedQuoteRange(null);
              setQuoteAnchorTop(null);
              setTextSelPill(null);
              setCapsuleInputResetSeq((n) => n + 1);
              openCapsuleForSelection();
              setCapsuleFocusSeq((n) => n + 1);
            }}
          >
            <span className="beread-s1-margin-dot-core" />
          </button>
        )}

        {surfaceMode === 'read' && textSelPill && (
          <div
            className="beread-text-sel-pill"
            style={{
              top: `${textSelPill.top}px`,
              left: `${textSelPill.left}px`,
            }}
            role="toolbar"
            aria-label="划词操作"
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="beread-text-sel-btn"
              style={{ gap: '4px' }}
              onClick={() => {
                if (useAgentStore.getState().isStreaming) {
                  showToast('AI 正在回复中，请稍候或先停止当前任务', 'info');
                  return;
                }
                const pill = textSelPill;
                const pillRange =
                  pill.startLine !== undefined && pill.endLine !== undefined
                    ? { startLine: pill.startLine, endLine: pill.endLine }
                    : null;
                setSpotlightTargets([]);
                setAttachedQuote(pill.text);
                setAttachedQuoteRange(pillRange);
                setQuoteAnchorTop(pill.anchorBottom);
                setCapsuleTop(Math.max(12, pill.anchorBottom));
                setCapsuleInputResetSeq((n) => n + 1);
                openCapsuleForSelection();
                setCapsuleFocusSeq((n) => n + 1);
                setTextSelPill(null);
              }}
            >
              <SparklesAiIcon size={13} />
              <span>问 AI</span>
            </button>
            <span className="beread-text-sel-sep" aria-hidden="true" />
            <button
              type="button"
              className="beread-text-sel-btn"
              onClick={() => {
                if (useAgentStore.getState().isStreaming) {
                  showToast('AI 正在回复中，请稍候或先停止当前任务', 'info');
                  return;
                }
                const pill = textSelPill;
                const pillRange =
                  pill.startLine !== undefined && pill.endLine !== undefined
                    ? { startLine: pill.startLine, endLine: pill.endLine }
                    : null;
                setSpotlightTargets([]);
                setAttachedQuote(pill.text);
                setAttachedQuoteRange(pillRange);
                setQuoteAnchorTop(pill.anchorBottom);
                setCapsuleTop(Math.max(12, pill.anchorBottom));
                openCapsuleForSelection();
                setTextSelPill(null);
                if (
                  dispatchCapsulePrompt(
                    '请改写所选内容，使其表达更清晰自然。',
                    [],
                    pill.text,
                    pillRange
                  )
                ) {
                  setCapsuleInputResetSeq((n) => n + 1);
                }
              }}
            >
              改写
            </button>
            <span className="beread-text-sel-sep" aria-hidden="true" />
            <button
              type="button"
              className="beread-text-sel-btn"
              onClick={() => {
                if (useAgentStore.getState().isStreaming) {
                  showToast('AI 正在回复中，请稍候或先停止当前任务', 'info');
                  return;
                }
                const pill = textSelPill;
                const pillRange =
                  pill.startLine !== undefined && pill.endLine !== undefined
                    ? { startLine: pill.startLine, endLine: pill.endLine }
                    : null;
                setSpotlightTargets([]);
                setAttachedQuote(pill.text);
                setAttachedQuoteRange(pillRange);
                setQuoteAnchorTop(pill.anchorBottom);
                setCapsuleTop(Math.max(12, pill.anchorBottom));
                openCapsuleForSelection();
                setTextSelPill(null);
                if (
                  dispatchCapsulePrompt(
                    '请用简洁易懂的语言解释所选内容。',
                    [],
                    pill.text,
                    pillRange
                  )
                ) {
                  setCapsuleInputResetSeq((n) => n + 1);
                }
              }}
            >
              解释
            </button>
          </div>
        )}

        {surfaceMode === 'read' &&
          capsuleOpen &&
          (spotlightTargets.length > 0 ||
            attachedQuote.length > 0 ||
            Boolean(capsuleActiveTurnId)) && (
            <SpotlightCapsule
              top={capsuleTop}
              isHiddenForResize={isEdgeResizing || isLassoDragging}
              headerTitle={capsuleHeaderTitle}
              attachedQuote={attachedQuote}
              capsuleTurnId={capsuleActiveTurnId}
              isCapsuleTurnStreaming={isCapsuleTurnStreaming}
              focusSeq={capsuleFocusSeq}
              resetSeq={capsuleInputResetSeq}
              onClose={clearSpotlightAndCapsule}
              onOpenInFullPanel={handleOpenCapsuleInFullPanel}
              onSubmitPrompt={dispatchCapsulePrompt}
            />
          )}

        {editingBlock?.kind === 'prose' &&
          editingBlock.portalHost &&
          createPortal(
            <Suspense
              fallback={
                <div
                  className="beread-block-editor-loading"
                  style={{ minHeight: `${editingBlock.minHeight}px` }}
                />
              }
            >
              <LazyBlockEditor
                key={`prose-${editingBlock.range.startByte}-${editingBlock.range.endByte}`}
                initialText={editingBlock.range.rawText}
                blockKind={editingBlock.blockKind}
                lineEnding={getLiveLineByteIndex().lineEnding}
                minHeight={editingBlock.minHeight}
                clickCoords={editingBlock.clickCoords}
                errorMessage={editError}
                isSaving={isSavingBlock}
                onCommit={handleCommitBlockEdit}
                onCancel={handleCancelBlockEditor}
                onDirtyChange={setIsBlockEditorDirty}
                commitRef={blockEditorCommitRef}
              />
            </Suspense>,
            editingBlock.portalHost
          )}
      </article>

      {surfaceMode === 'read' && (
        <div
          ref={lassoMarqueeRef}
          className="beread-lasso-marquee"
          style={{ display: 'none' }}
          aria-hidden="true"
        >
          <div className="beread-lasso-glint" />
          <svg className="beread-lasso-svg" width="100%" height="100%">
            <rect
              className="beread-lasso-svg-rect"
              x="0"
              y="0"
              width="100%"
              height="100%"
              rx="10"
              ry="10"
              fill="none"
            />
          </svg>
          <span className="beread-lasso-node is-tl" />
          <span className="beread-lasso-node is-tr" />
          <span className="beread-lasso-node is-bl" />
          <span className="beread-lasso-node is-br" />
          <span className="beread-lasso-badge">
            <span className="beread-lasso-badge-dot" />
            <span ref={lassoBadgeRef}>已命中 0 个块</span>
          </span>
        </div>
      )}

      {statusToastNode}
      </div>

      <OverlayScrollbar scrollRef={scrollContainerRef} />

      {debounceMs === 0 && Boolean(activeFilePath) && (
        <OutlineToc
          content={renderContent}
          activeHeadingId={activeHeadingId}
          onSelectHeading={handleSelectOutlineHeading}
        />
      )}

      {surfaceMode === 'read' && <style>{READING_CURSOR_SYNC_CSS}</style>}

      {debounceMs === 0 && inPageFind.open && (
        <style>{READING_FIND_HIGHLIGHT_CSS}</style>
      )}

      {debounceMs === 0 && (
        <InPageFindBar
          open={inPageFind.open}
          showReplace={inPageFind.showReplace}
          seedQuery={inPageFind.seedQuery}
          openSeq={inPageFind.openSeq}
          canReplace={Boolean(
            surfaceMode === 'edit' && activeFilePath && !editingBlock
          )}
          matchCount={findMatchCount}
          activeMatchIndex={findActiveIndex}
          query={findQuery}
          replaceText={findReplaceText}
          caseSensitive={findCaseSensitive}
          onQueryChange={handleFindQueryChange}
          onReplaceTextChange={setFindReplaceText}
          onToggleCaseSensitive={handleToggleFindCaseSensitive}
          onToggleReplace={() => setInPageFindReplace(!inPageFind.showReplace)}
          onFindNext={handleFindNext}
          onFindPrev={handleFindPrev}
          onReplaceCurrent={handleReplaceCurrentInReading}
          onReplaceAll={handleReplaceAllInReading}
          onClose={handleCloseFind}
        />
      )}
    </>
  );
};

export const ReadingSurface = React.memo(ReadingSurfaceInner);
ReadingSurface.displayName = 'ReadingSurface';
