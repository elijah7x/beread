import React, {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  isFrontmatterSegment,
  segmentMarkdownDocument,
  type DetectedDocumentSegment,
  type MarkdownDocumentSegment,
} from '../html_blocks/detector';
import { estimateHtmlBlockHeight } from '../html_blocks/htmlHeightEstimate';
import {
  collectMarkdownFootnoteRefs,
  createMarkdownProseChunkRenderer,
  extractMarkdownFootnotes,
  extractMarkdownReferences,
  flattenNestedNoteEmbeds,
  highlightCodeBlockElementAsync,
  numberFootnoteRefs,
  renderMarkdownFootnoteSection,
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
  type LineByteIndex,
} from '../editor/blockMap';
import {
  LruCache,
  hydrateRichMediaElement,
  hydrateRichMediaInContainer,
  tryHydrateRichMediaElementSync,
} from '../editor/richMedia';
import {
  buildHtmlBlockChip,
  clearNoteEmbedContentCache,
  decodeHashHeadingSlug,
  getCachedNoteEmbedContent,
  resolveVaultWikilinkAsset,
  safeDecodeUriComponent,
  setCachedNoteEmbedContent,
} from '../editor/navigationAndAssets';
import { stripLeadingFrontmatterBlock } from '../editor/syntaxSpecs';
import {
  isTauriRuntime,
  readDocument,
  resolveLocalAssetUrl,
} from '../services/bridge';
import { lazyComponent } from '../utils/lazyComponent';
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
import { matchesShortcut, resolveShortcut } from '../utils/shortcuts';
import { OutlineToc } from './OutlineToc';
import { OverlayScrollbar } from './OverlayScrollbar';
import { SparklesAiIcon } from './ChromeIcons';
import {
  InPageFindBar,
  findRawUtf16Matches,
} from './InPageFindBar';
import { ProseFillQueue } from './proseFillQueue';
import {
  ScrollAnchor,
  findBlockByLine,
  findSavedBlock,
  getBlockLines,
  getScrollInset,
  revealChunk,
  type SavedAnchor,
} from './readingAnchor';
import {
  prefersReducedMotion,
  scrollToTarget,
  type ScrollToTargetOptions,
} from '../utils/scrollToTarget';
import { estimateProseHeight } from '../utils/proseHeight';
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
import type {
  BlockDiffItem,
  ContextChip,
  HtmlBlockSlice,
  PageWidth,
  SurgicalPatchRequest,
  TreeNode,
} from '../types';

const LazyHtmlBlockElement = lazyComponent(async () => {
  const [mod, cssMod] = await Promise.all([
    import('../html_blocks/HtmlBlockElement'),
    import('../styles/shadowBridge.css?raw'),
  ]);
  const HtmlBlockComponent = mod.default;
  const bridgeCss = cssMod.default;
  return (
    props: Omit<React.ComponentProps<typeof HtmlBlockComponent>, 'bridgeCss'>
  ) => <HtmlBlockComponent {...props} bridgeCss={bridgeCss} />;
});

export interface ReadingSurfaceProps {
  onOpenAiSidebar: () => void;
  beforeModeChangeRef?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  previewDebounceMs?: number;
}

type DiffItemWithLines = BlockDiffItem & { newStartLine?: number; newEndLine?: number };

interface ActiveBlockDiffEntry {
  key: string;
  turnId: string;
  filePath: string;
  arrayIndex: number;
  diff: DiffItemWithLines;
}

interface ToastState { message: string; tone: 'info' | 'error'; }

type SpotlightTarget =
  | { id: string; kind: 'prose'; proseKey: string; segStartLine: number; bkStart: number; bkEnd: number; label: string }
  | { id: string; kind: 'html'; blockId: string; startLine: number; endLine: number; label: string };

interface MarginDotState { blockEl: HTMLElement; proseEl: HTMLElement | null; top: number; left: number; }
interface TextSelPillState { text: string; startLine?: number; endLine?: number; top: number; left: number; anchorBottom: number; }
interface SpotlightBox { left: number; top: number; width: number; height: number; }
interface MarginDotHandle { update: (next: MarginDotState | null) => void; }

const clearTimerRef = (ref: React.MutableRefObject<number | null>): void => {
  if (ref.current !== null) {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
};

const cancelRafRef = (ref: React.MutableRefObject<number | null>): void => {
  if (ref.current !== null) {
    window.cancelAnimationFrame(ref.current);
    ref.current = null;
  }
};

function forEachLiveEl<T extends Element>(set: Set<T>, fn: (el: T) => void): void {
  set.forEach((el) => {
    if (el.isConnected) fn(el);
    else set.delete(el);
  });
}

function deleteAllFromSet<T>(set: Set<T>, items: readonly T[]): void {
  for (let i = 0; i < items.length; i++) set.delete(items[i]);
}

function formatLineLabel(fileName: string, startLine: number, endLine: number): string {
  return startLine === endLine ? `${fileName} L${startLine}` : `${fileName} L${startLine}-${endLine}`;
}

const isWikilinkAnchor = (el: Element): boolean =>
  el.classList.contains('beread-wikilink') || el.hasAttribute('data-wikilink-target');

const getEnclosingEmbedPath = (el: Element): string | undefined =>
  el.closest('.beread-embed-body')?.closest('.beread-embed-card')?.getAttribute('data-embed-resolved-path') || undefined;

function isVaultNoteResolved(
  rawTarget: string,
  tree: TreeNode[],
  baseFilePath: string,
  vaultPath: string
): boolean {
  const trimmed = rawTarget.trim();
  return !trimmed || resolveWikilinkTarget(trimmed, '', tree, baseFilePath, vaultPath).exists;
}

const MarginDotOverlay = React.memo(
  React.forwardRef<MarginDotHandle, { onSelectTarget: (target: SpotlightTarget) => void }>(
    function MarginDotOverlay({ onSelectTarget }, ref) {
      const [visible, setVisible] = useState(false);
      const stateRef = useRef<MarginDotState | null>(null);
      const btnRef = useRef<HTMLButtonElement>(null);

      useImperativeHandle(
        ref,
        () => ({
          update(next: MarginDotState | null) {
            stateRef.current = next;
            if (!next) {
              setVisible((prev) => (prev ? false : prev));
              return;
            }
            if (btnRef.current) {
              btnRef.current.style.top = `${next.top}px`;
              btnRef.current.style.left = `${next.left}px`;
            }
            setVisible((prev) => (prev ? prev : true));
          },
        }),
        []
      );

      useLayoutEffect(() => {
        if (!visible || !btnRef.current || !stateRef.current) return;
        btnRef.current.style.top = `${stateRef.current.top}px`;
        btnRef.current.style.left = `${stateRef.current.left}px`;
      }, [visible]);

      if (!visible) return null;
      const initial = stateRef.current;
      return (
        <button
          ref={btnRef}
          type="button"
          className="beread-s1-margin-dot"
          style={{ top: `${initial?.top ?? 0}px`, left: `${initial?.left ?? 0}px` }}
          aria-label="圈选此块问 AI"
          title="圈选此块问 AI"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            e.preventDefault();
            const cur = stateRef.current;
            if (!cur?.blockEl.isConnected) return;
            const target = cur.proseEl
              ? buildProseSpotlightTarget(cur.proseEl, cur.blockEl)
              : buildHtmlSpotlightTarget(cur.blockEl);
            if (target) onSelectTarget(target);
          }}
        >
          <span className="beread-s1-margin-dot-core" />
        </button>
      );
    }
  )
);
MarginDotOverlay.displayName = 'MarginDotOverlay';

const SPOTLIGHT_ORBIT_RECTS = [
  { className: 'beread-spotlight-orbit beread-spotlight-orbit-primary-halo is-outer', strokeWidth: '7', strokeDasharray: '12 88' },
  { className: 'beread-spotlight-orbit beread-spotlight-orbit-primary-halo', strokeWidth: '3.8', strokeDasharray: '11 89' },
  { className: 'beread-spotlight-orbit beread-spotlight-orbit-primary', strokeWidth: '1.4', strokeDasharray: '10 90' },
  { className: 'beread-spotlight-orbit-counter beread-spotlight-orbit-silver-halo is-outer', strokeWidth: '6.2', strokeDasharray: '10 90' },
  { className: 'beread-spotlight-orbit-counter beread-spotlight-orbit-silver-halo', strokeWidth: '3.4', strokeDasharray: '9 91' },
  { className: 'beread-spotlight-orbit-counter beread-spotlight-orbit-silver', strokeWidth: '1.25', strokeDasharray: '8 92' },
] as const;

type SpotlightTargetKind = 'prose' | 'html_block' | 'mixed';

interface SpotlightQuickAction {
  readonly label: string;
  readonly prompt: string;
}

const S1_PROSE_QUICK_ACTIONS: readonly SpotlightQuickAction[] = [
  {
    label: '精简润色',
    prompt:
      '请直接就地修改所选 Markdown 段落：精简并润色文字表达，删去冗余修饰，完整保留原意、链接、行内代码与既有 Markdown 排版标记，不要改动未选中的文档内容。',
  },
  {
    label: '提炼要点',
    prompt:
      '请将所选内容提炼为层次清晰的结构化 Markdown 要点列表，直接就地替换原段落，完整保留核心信息与链接，不要改动文档其他部分。',
  },
  {
    label: '转视觉卡',
    prompt:
      '请将所选内容转化为自包含的嵌入式 HTML 视觉卡片并直接就地替换写入文档：排版清晰克制，样式全部写在块内内联 <style> 中并使用 var(--beread-*) 语义颜色变量同时适配浅色与深色模式，禁止使用 <script>、内联事件或外链资源，不要改动未选中的文档内容。',
  },
  {
    label: '核查一致性',
    prompt:
      '请结合当前文档上下文审阅所选内容，核查是否存在事实或数字前后矛盾、逻辑跳跃、术语不统一或表述歧义；请直接在回复中简明列出发现的问题与修订建议，不要直接改写文档文件。',
  },
] as const;

const S1_HTML_QUICK_ACTIONS: readonly SpotlightQuickAction[] = [
  {
    label: '精简文案',
    prompt:
      '请直接就地修改当前选中的嵌入式 HTML 视觉块：在严格保持当前 HTML 结构、标签层级与样式类不变的前提下，精简并优化块内文字表达，不要改动未选中的文档内容。',
  },
  {
    label: '优化层级',
    prompt:
      '请直接就地优化当前选中的嵌入式 HTML 视觉块的排版留白、字重对比与信息层级，保持核心内容不变；样式必须使用块内内联 <style> 与 var(--beread-*) 语义颜色变量兼容浅色与深色模式，禁止包含任何 <script>、内联事件或外链资源，不要改动未选中的文档内容。',
  },
  {
    label: '改对比卡',
    prompt:
      '请将当前选中的嵌入式 HTML 视觉块直接就地重构为清晰易读的分栏或结构化对比卡片布局：完整保留全部核心事实与数据，使用内联 <style> 与 var(--beread-*) 语义颜色变量适配浅色与深色主题，禁止包含任何 <script> 或外链资源，不要改动未选中的文档内容。',
  },
  {
    label: '转纯文本',
    prompt:
      '请将当前选中的嵌入式 HTML 视觉块无损还原为干净规范的原生 Markdown（按内容自然组织为段落、列表或表格）并直接就地替换，完整保留全部信息，不要改动文档其他部分。',
  },
] as const;

const TEXT_SEL_TO_VISUAL_CARD_PROMPT =
  '请将所选文本、列表或表格转化为自包含的嵌入式 HTML 视觉卡片并直接就地替换写入文档：排版清晰克制，样式写在块内内联 <style> 中并使用 var(--beread-*) 语义颜色变量同时适配浅色与深色主题，禁止使用 <script>、内联事件或外链资源，不要改动未选中的文档内容。';

function resolveSpotlightTargetKind(targets: readonly SpotlightTarget[]): SpotlightTargetKind {
  if (targets.length === 0) return 'prose';
  let hasProse = false;
  let hasHtml = false;
  for (const target of targets) {
    if (target.kind === 'html') hasHtml = true;
    else hasProse = true;
  }
  if (hasHtml && !hasProse) return 'html_block';
  if (hasHtml && hasProse) return 'mixed';
  return 'prose';
}

interface SpotlightCapsuleProps {
  top: number;
  isHiddenForResize: boolean;
  headerTitle: string;
  attachedQuote: string;
  targetKind?: SpotlightTargetKind;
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
  targetKind = 'prose',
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
  const activeAgentBadge = useAgentStore((s) =>
    formatAgentModelPillLabel(
      s.providers.find((p) => p.id === s.activeProvider),
      s.modelByProvider[s.activeProvider] ?? null
    )
  );
  const scopedLastError = useMemo(() => {
    if (!lastError) return null;
    const errorTurnId = (lastError as { turnId?: string }).turnId;
    return !errorTurnId || errorTurnId === capsuleTurnId ? lastError : null;
  }, [lastError, capsuleTurnId]);

  const capsuleMsg = useAgentStore((s) => {
    if (!capsuleTurnId) return null;
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const m = s.messages[i];
      if (m.role === 'assistant' && m.turnId === capsuleTurnId) return m;
    }
    return null;
  });

  const turnDiffs = useAgentStore((s) =>
    capsuleTurnId ? s.turnDiffsByTurnId[capsuleTurnId] : undefined
  );
  const diffBlockCount = useMemo(
    () => (turnDiffs ? turnDiffs.reduce((sum, fd) => sum + (fd.diffs?.length ?? 0), 0) : 0),
    [turnDiffs]
  );

  useEffect(() => {
    const rafId = window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(rafId);
  }, [focusSeq]);
  useEffect(() => { setCapsuleInput(''); }, [resetSeq]);
  useEffect(() => () => { clearAiTypingActivity(); }, []);

  const handleSubmit = (rawPrompt: string) => {
    clearAiTypingActivity();
    if (onSubmitPrompt(rawPrompt)) setCapsuleInput('');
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
      const latestRunningTool = runningToolCalls[runningToolCalls.length - 1] ?? null;
      const runningToolName = latestRunningTool?.toolName?.trim() ?? '';
      capsuleFooterStatus = latestRunningTool ? '执行工具中…' : '生成中…';
      if (trimmedDisplayContent) {
        capsuleStreamPreviewText = rawDisplayContent;
      } else if (latestRunningTool) {
        capsuleStreamPreviewText = runningToolName ? `正在执行工具…（${runningToolName}）` : '正在执行工具…';
        capsuleStreamTone = 'thinking';
      } else {
        capsuleStreamPreviewText = trimmedThinking ? `正在思考…\n${trimmedThinking}` : '正在思考…';
        capsuleStreamTone = 'thinking';
      }
    } else if (turnStatus === 'error' || (failedToolCalls.length > 0 && diffBlockCount === 0 && !trimmedDisplayContent)) {
      const failedSummary = failedToolCalls
        .map((tc) => tc.summary?.trim() || `${tc.toolName} 执行失败`)
        .filter(Boolean)
        .join('；');
      const reason = scopedLastError?.message?.trim() || failedSummary || trimmedDisplayContent || '未知错误';
      capsuleStreamPreviewText = reason.startsWith('执行未完成') ? reason : `执行未完成：${reason}`;
      capsuleStreamTone = 'error';
      capsuleFooterStatus = '本轮未能完成';
    } else if (turnStatus === 'cancelled') {
      capsuleStreamPreviewText = '已停止本轮生成';
      capsuleStreamTone = 'muted';
      capsuleFooterStatus = '已停止';
    } else if (diffBlockCount > 0) {
      capsuleStreamPreviewText = trimmedDisplayContent || `已修改 ${diffBlockCount} 处内容，可在正文中审阅或撤回`;
      capsuleFooterStatus = '已完成修订';
    } else if (trimmedDisplayContent) {
      capsuleStreamPreviewText = rawDisplayContent;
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
          <span className="beread-s1-capsule-agent-badge">{activeAgentBadge}</span>
          <button
            type="button"
            className="beread-s1-capsule-close"
            aria-label="关闭"
            onClick={() => { clearAiTypingActivity(); onClose(); }}
          >
            ×
          </button>
        </span>
      </div>

      {attachedQuote && <div className="beread-s1-capsule-quote">{attachedQuote}</div>}

      <div className="beread-s1-capsule-input-row">
        <input
          ref={inputRef}
          type="text"
          className="beread-s1-capsule-input"
          value={capsuleInput}
          placeholder="对已圈选的内容说点什么…"
          disabled={isStreaming}
          onChange={(e) => { notifyAiTypingActivity(); setCapsuleInput(e.target.value); }}
          onCompositionStart={() => notifyAiTypingActivity()}
          onCompositionUpdate={() => notifyAiTypingActivity()}
          onBlur={clearAiTypingActivity}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              clearAiTypingActivity();
              onClose();
            } else if (e.key === 'Enter' && !e.shiftKey) {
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

      <div className="beread-s1-capsule-chips" data-target-kind={targetKind}>
        {(targetKind === 'html_block' ? S1_HTML_QUICK_ACTIONS : S1_PROSE_QUICK_ACTIONS).map((action) => (
          <button
            key={action.label}
            type="button"
            className="beread-s1-capsule-chip"
            disabled={isStreaming}
            onClick={() => handleSubmit(action.prompt)}
          >
            {action.label}
          </button>
        ))}
      </div>

      {hasCapsuleFeedback && (
        <div className="beread-s1-capsule-stream">
          <div className={`beread-s1-capsule-stream-preview${capsuleStreamTone === 'normal' ? '' : ` is-${capsuleStreamTone}`}`}>
            {capsuleStreamPreviewText}
          </div>
          <div className="beread-s1-capsule-stream-footer">
            <span className={`beread-s1-capsule-stream-status${capsuleStreamTone === 'error' ? ' is-error' : ''}`}>
              {isCapsuleTurnStreaming && <span className="beread-s1-capsule-stream-dot" aria-hidden="true" />}
              <span>{capsuleFooterStatus}</span>
            </span>
            <span className="beread-s1-capsule-stream-actions">
              {isCapsuleTurnStreaming && (
                <button
                  type="button"
                  className="beread-s1-capsule-stream-btn is-stop"
                  onClick={() => { void cancelActiveTurn(); }}
                >
                  停止
                </button>
              )}
              <button type="button" className="beread-s1-capsule-stream-btn" onClick={onOpenInFullPanel}>
                在完整面板查看
              </button>
            </span>
          </div>
        </div>
      )}
    </div>
  );
});

interface EmittedProseChunkBase {
  key: string;
  proseKey: string;
  segStartLine: number;
  blockCount: number;
  estimatedHeightPx: number;
  isFirstChunk: boolean;
  isLastChunk: boolean;
  html: string;
}

type RenderedProsePart =
  | ({ kind: 'prose' } & EmittedProseChunkBase)
  | { kind: 'modified-prose'; key: string; proseKey: string; segStartLine: number; html: string; diffEntry: ActiveBlockDiffEntry }
  | { kind: 'removed'; key: string; diffEntry: ActiveBlockDiffEntry };

type RenderedItem =
  | ({ kind: 'prose-chunk'; chunkIndex: number } & EmittedProseChunkBase)
  | { kind: 'prose-split'; key: string; blockCount: number; parts: RenderedProsePart[] }
  | { kind: 'html'; key: string; slice: HtmlBlockSlice; matchingDiff?: ActiveBlockDiffEntry };

interface ProseSourceSlice { content: string; startLineOffset: number; }

interface DocumentMarkdownDefs {
  references?: MarkdownReferenceMap;
  refDefsHash: string;
  footnotes?: MarkdownFootnoteMap;
  footnoteRefs?: ReadonlyMap<string, number>;
  footnoteOrder?: readonly string[];
  footnoteDefsHash: string;
}

type PendingRenderTask =
  | { kind: 'prose-slices-remaining'; segStartLine: number; slices: ProseSourceSlice[]; nextSliceIndex: number; hasEmittedChunk: boolean }
  | { kind: 'prose-unparsed'; segment: MarkdownDocumentSegment }
  | { kind: 'prose-split'; segIdx: number; segStartByte: number; segEndByte: number; segContent: string; segDiffs: ActiveBlockDiffEntry[] }
  | { kind: 'html'; slice: HtmlBlockSlice; matchingDiff?: ActiveBlockDiffEntry };

interface DocumentRenderPlan {
  initialItems: RenderedItem[];
  pendingTasks: PendingRenderTask[];
  trailingRemoved: ActiveBlockDiffEntry[];
  initialKeyCounts: ReadonlyMap<string, number>;
  initialHeadingSlugger: HeadingSlugger;
  initialFootnoteRefsSeen: ReadonlyMap<string, number>;
  docDefs: DocumentMarkdownDefs;
  reusableBySliceKey: Map<string, ReusableSliceEntry>;
  deferFill: boolean;
  estimatedColumnWidthPx: number;
}

interface ReusableSliceEntry {
  items: ReadonlyArray<Extract<RenderedItem, { kind: 'prose-chunk' }>>;
  headingTexts: readonly string[];
  headingIds: readonly string[];
}

const PROSE_BLOCKS_PER_CHUNK = 25;
const INITIAL_SYNC_BLOCK_BUDGET = 60;
const BATCH_TIME_BUDGET_MS = 8;
const MAX_HTML_BLOCKS_PER_BATCH = 8;
const HLJS_SLICE_BUDGET_MS = 6;
const HTML_BLOCK_WEIGHT = 4;
const DIFF_SPLIT_WEIGHT = 8;
const DEFER_FILL_MIN_CHUNKS = 40;
const FILL_TIME_BUDGET_MS = 4;
const WHEEL_GESTURE_SETTLE_MS = 140;
const PROSE_RENDER_CACHE_MAX = 400;
const DOC_PARSE_CACHE_MAX = 8;
const MIN_CONTENT_CUT_BLOCKS = 12;
const HEADING_CUT_MIN_BLOCKS = 6;

function getEstimatedColumnWidthPx(pageWidth: PageWidth | undefined): number {
  if (pageWidth === 'wide') return 892;
  if (pageWidth === 'full') return 1040;
  return 692;
}

function shouldDeferFill(isSameFile: boolean, items: readonly RenderedItem[]): boolean {
  if (isSameFile) return false;
  let proseChunkCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].kind === 'prose-chunk' && ++proseChunkCount > DEFER_FILL_MIN_CHUNKS) return true;
  }
  return false;
}

const isPlanComplete = (plan: DocumentRenderPlan, fillQueue: ProseFillQueue): boolean =>
  plan.pendingTasks.length === 0 && !plan.deferFill && fillQueue.size === 0;

function getCachedByContent<T>(
  cache: LruCache<string, { content: string; value: T }>,
  path: string | null,
  content: string,
  compute: () => T
): T {
  if (path) {
    const cached = cache.get(path);
    if (cached && cached.content === content) return cached.value;
  }
  const value = compute();
  if (path) cache.set(path, { content, value });
  return value;
}

function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + (i & 0xff)), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}_${input.length}`;
}

function quickLineHash(line: string): number {
  let h = 0x811c9dc5;
  for (let i = 0, len = Math.min(line.length, 96); i < len; i++) {
    h = Math.imul(h ^ line.charCodeAt(i), 0x01000193);
  }
  return h >>> 0;
}

function allocateStableKey(keyCounts: Map<string, number>, base: string): string {
  const count = keyCounts.get(base) ?? 0;
  keyCounts.set(base, count + 1);
  return `${base}-${count}`;
}

interface CachedProseSlice {
  chunks: readonly ProseChunkDescriptor[];
  headingTexts: readonly string[];
  headingIds: readonly string[];
}

const proseRenderCache = new LruCache<string, CachedProseSlice>(PROSE_RENDER_CACHE_MAX);
const documentSegmentsCache = new LruCache<string, { content: string; value: DetectedDocumentSegment[] }>(DOC_PARSE_CACHE_MAX);
const documentLineByteIndexCache = new LruCache<string, { content: string; value: LineByteIndex }>(DOC_PARSE_CACHE_MAX);
const documentDefsCache = new LruCache<string, { content: string; value: DocumentMarkdownDefs }>(DOC_PARSE_CACHE_MAX);

interface CachedDocumentRenderedItems {
  content: string;
  assetScope: string;
  wikilinkScope: string;
  estimatedColumnWidthPx: number;
  items: RenderedItem[];
  keyCounts: ReadonlyMap<string, number>;
  headingSlugger: HeadingSlugger;
  docDefs: DocumentMarkdownDefs;
  reusableBySliceKey: Map<string, ReusableSliceEntry>;
}

const documentRenderedItemsCache = new LruCache<string, CachedDocumentRenderedItems>(DOC_PARSE_CACHE_MAX);
const vaultTreeNoteSignatureCache = new WeakMap<TreeNode[], string>();

function getVaultNoteSignature(tree: TreeNode[]): string {
  const cached = vaultTreeNoteSignatureCache.get(tree);
  if (cached !== undefined) return cached;
  const notePaths: string[] = [];
  const visit = (nodes: TreeNode[]) => {
    for (const node of nodes) {
      if (node.isDir) {
        if (node.children?.length) visit(node.children);
      } else if (node.isMarkdown === true || isMarkdownFilePath(node.path)) {
        notePaths.push(node.path);
      }
    }
  };
  visit(tree);
  notePaths.sort();
  const sig = notePaths.length === 0 ? '' : hashString(notePaths.join('\n'));
  vaultTreeNoteSignatureCache.set(tree, sig);
  return sig;
}

const CANDIDATE_LINK_REF_DEF_RE = /^ {0,3}\[(?!\^)[^\]\n]+\]:/m;
const CANDIDATE_FOOTNOTE_DEF_RE = /^ {0,3}\[\^[^\]\s]+\]:/m;

function extractDocumentDefinitionsOnce(segments: readonly DetectedDocumentSegment[]): DocumentMarkdownDefs {
  const markdownSegments: MarkdownDocumentSegment[] = [];
  let hasRefCandidate = false;
  let hasFootnoteCandidate = false;

  for (const seg of segments) {
    if (seg.kind !== 'markdown' || isFrontmatterSegment(seg) || !seg.content) continue;
    markdownSegments.push(seg);
    if (!hasRefCandidate && CANDIDATE_LINK_REF_DEF_RE.test(seg.content)) hasRefCandidate = true;
    if (!hasFootnoteCandidate && CANDIDATE_FOOTNOTE_DEF_RE.test(seg.content)) hasFootnoteCandidate = true;
  }
  if (!hasRefCandidate && !hasFootnoteCandidate) {
    return { references: undefined, refDefsHash: '', footnotes: undefined, footnoteOrder: undefined, footnoteDefsHash: '' };
  }

  const sliceContents = markdownSegments.flatMap((seg) => sliceMarkdownSegment(seg).map((s) => s.content));
  const defsSource = sliceContents.filter((c) => c.includes(']:')).join('\n\n');
  const references = hasRefCandidate ? extractMarkdownReferences(defsSource, { stripFrontmatter: false }) : undefined;
  const refDefsHash = references ? hashString(JSON.stringify(references)) : '';
  const footnotes = hasFootnoteCandidate ? extractMarkdownFootnotes(defsSource, { stripFrontmatter: false }) : undefined;
  let footnoteRefs: Map<string, number> | undefined;
  if (footnotes) {
    footnoteRefs = new Map();
    for (const content of sliceContents) {
      for (const [label, count] of collectMarkdownFootnoteRefs(content, footnotes, { stripFrontmatter: false })) {
        footnoteRefs.set(label, (footnoteRefs.get(label) ?? 0) + count);
      }
    }
  }
  const footnoteOrder = footnoteRefs && [...footnoteRefs.keys()];
  const footnoteDefsHash = footnotes ? hashString(`${JSON.stringify(footnotes)}\0${JSON.stringify(footnoteOrder)}`) : '';
  return { references, refDefsHash, footnotes, footnoteRefs, footnoteOrder, footnoteDefsHash };
}

const MAX_EMBED_BLOCKS = 10;
const MAX_EMBED_CHARS = 1600;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const LIST_ITEM_START_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/;

function capEmbedMarkdownExcerpt(
  markdown: string,
  maxBlocks = MAX_EMBED_BLOCKS,
  maxChars = MAX_EMBED_CHARS
): { markdown: string; truncated: boolean } {
  const normalized = markdown.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return { markdown: '', truncated: false };

  const blocks: string[] = [];
  let current: string[] = [];
  let inFence: { char: string; len: number } | null = null;
  const flush = () => {
    if (!current.length) return;
    const joined = current.join('\n').trimEnd();
    if (joined.trim()) blocks.push(joined);
    current = [];
  };

  for (const line of normalized.split('\n')) {
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) inFence = { char: marker[0], len: marker.length };
      else if (marker[0] === inFence.char && marker.length >= inFence.len && FENCE_CLOSE_RE.test(line)) inFence = null;
      current.push(line);
      continue;
    }
    if (!inFence && !line.trim()) { flush(); continue; }
    current.push(line);
  }
  flush();

  const kept: string[] = [];
  let totalChars = 0;
  let truncated = false;
  for (const block of blocks) {
    if (kept.length >= maxBlocks) { truncated = true; break; }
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
          if (acc + blockLines[l].length + 1 > maxChars) break;
          truncatedLines.push(blockLines[l]);
          acc += blockLines[l].length + 1;
        }
        if (truncatedLines[truncatedLines.length - 1]?.trim() !== fenceMarker) truncatedLines.push(fenceMarker);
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
): { markdown: string; fullMarkdown: string; truncated: boolean; missingHeading: boolean } {
  const stripped = stripLeadingFrontmatterBlock(rawContent);
  const trimmedHeading = embedHeading.trim();
  const source = trimmedHeading ? sliceEmbedHeadingSection(stripped, trimmedHeading) : stripped;
  if (source === null) return { markdown: '', fullMarkdown: '', truncated: false, missingHeading: true };
  const capped = capEmbedMarkdownExcerpt(source);
  return {
    markdown: capped.markdown,
    fullMarkdown: source.replace(/\r\n?/g, '\n').trim(),
    truncated: capped.truncated,
    missingHeading: false,
  };
}

function parseFenceOpenLine(lineText: string): { char: '`' | '~'; length: number } | null {
  const match = lineText.match(FENCE_OPEN_RE);
  if (!match) return null;
  const char = match[1][0] as '`' | '~';
  return char === '`' && match[2].includes('`') ? null : { char, length: match[1].length };
}

function isFenceCloseLine(lineText: string, char: '`' | '~', minLen: number): boolean {
  const match = lineText.match(FENCE_CLOSE_RE);
  return Boolean(match && match[1][0] === char && match[1].length >= minLen);
}

interface ScannedLine { startChar: number; contentEndChar: number; text: string; isBlank: boolean; }

function scanMarkdownLines(source: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  for (let pos = 0, len = source.length; pos < len; ) {
    const nlIdx = source.indexOf('\n', pos);
    const lineEnd = nlIdx === -1 ? len : nlIdx;
    const contentEndChar = lineEnd > pos && source.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const text = source.slice(pos, contentEndChar);
    lines.push({ startChar: pos, contentEndChar, text, isBlank: text.trim().length === 0 });
    if (nlIdx === -1) break;
    pos = nlIdx + 1;
  }
  return lines;
}

function sliceMarkdownSource(markdown: string): ProseSourceSlice[] {
  if (!markdown?.trim()) return [];
  const lines = scanMarkdownLines(markdown);
  const lineCount = lines.length;
  const slices: ProseSourceSlice[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;
  let sliceStartLine = -1;
  let lastNonBlankLine = -1;
  let blocksInSlice = 0;
  let currentBlockIsList = false;

  const pushSlice = () => {
    slices.push({
      content: markdown.slice(lines[sliceStartLine].startChar, lines[lastNonBlankLine].contentEndChar),
      startLineOffset: sliceStartLine,
    });
    sliceStartLine = -1;
    lastNonBlankLine = -1;
    blocksInSlice = 0;
    currentBlockIsList = false;
  };

  for (let i = 0; i < lineCount; ) {
    const line = lines[i];
    if (fence) {
      if (sliceStartLine === -1) sliceStartLine = i;
      lastNonBlankLine = i;
      if (isFenceCloseLine(line.text, fence.char, fence.length)) fence = null;
      i++;
      continue;
    }
    if (line.isBlank) {
      let nextIdx = i + 1;
      while (nextIdx < lineCount && lines[nextIdx].isBlank) nextIdx++;
      if (sliceStartLine !== -1 && nextIdx < lineCount) {
        const nextText = lines[nextIdx].text;
        const nextHasIndent = nextText.length > 0 && (nextText.charCodeAt(0) === 32 || nextText.charCodeAt(0) === 9);
        const continuesLooseList = currentBlockIsList && LIST_ITEM_START_RE.test(nextText);
        if (!nextHasIndent && !continuesLooseList) {
          blocksInSlice++;
          const shouldCut =
            blocksInSlice >= PROSE_BLOCKS_PER_CHUNK ||
            (ATX_HEADING_RE.test(nextText) && blocksInSlice >= HEADING_CUT_MIN_BLOCKS) ||
            (blocksInSlice >= MIN_CONTENT_CUT_BLOCKS && (quickLineHash(nextText) & 0x7) === 0);
          if (shouldCut) pushSlice();
          else currentBlockIsList = false;
        }
      }
      i = nextIdx;
      continue;
    }

    if (sliceStartLine === -1) sliceStartLine = i;
    lastNonBlankLine = i;
    const syntaxText = i === 0 && line.text.charCodeAt(0) === 0xfeff ? line.text.slice(1) : line.text;
    const openedFence = parseFenceOpenLine(syntaxText);
    if (openedFence) {
      fence = openedFence;
      currentBlockIsList = false;
    } else if (LIST_ITEM_START_RE.test(syntaxText)) {
      currentBlockIsList = true;
    } else if (ATX_HEADING_RE.test(syntaxText) || syntaxText.charCodeAt(0) === 62) {
      currentBlockIsList = false;
    }
    i++;
  }

  if (sliceStartLine !== -1 && lastNonBlankLine >= sliceStartLine) pushSlice();
  return slices;
}

const segmentSlicesCache = new WeakMap<MarkdownDocumentSegment, ProseSourceSlice[]>();

function sliceMarkdownSegment(segment: MarkdownDocumentSegment): ProseSourceSlice[] {
  let slices = segmentSlicesCache.get(segment);
  if (!slices) {
    slices = sliceMarkdownSource(segment.content);
    segmentSlicesCache.set(segment, slices);
  }
  return slices;
}

function computeProseSliceScope(sliceContent: string, assetScope: string, wikilinkScope?: string): string {
  const hasWikilink = sliceContent.includes('[[');
  if (!hasWikilink && !sliceContent.includes('![') && !/<img\b/i.test(sliceContent)) return '';
  return hasWikilink && wikilinkScope ? `${assetScope}\0wl=${wikilinkScope}` : assetScope;
}

function computeSliceReuseKey(
  sliceContent: string,
  assetScope: string,
  wikilinkScope: string,
  docDefs: DocumentMarkdownDefs
): string {
  const refKey = docDefs.references && sliceContent.includes('[') ? docDefs.refDefsHash : '';
  const fnKey = docDefs.footnotes && sliceContent.includes('[^') ? docDefs.footnoteDefsHash : '';
  return `${hashString(sliceContent)}|a=${computeProseSliceScope(sliceContent, assetScope, wikilinkScope)}|r=${refKey}|f=${fnKey}`;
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
    footnoteOrder?: readonly string[];
    footnoteDefsHash?: string;
    resolveWikilinkAsset?: (rawTarget: string) => string;
    isNoteResolved?: (target: string) => boolean;
    wikilinkScope?: string;
    headingSlugger?: (rawText: string) => string;
  }
): CachedProseSlice {
  const needsRefDefs = Boolean(options.references && sliceContent.includes('['));
  const refKey = needsRefDefs ? (options.refDefsHash ?? hashString(JSON.stringify(options.references))) : '';
  const needsFootnotes = Boolean(options.footnotes && sliceContent.includes('[^'));
  const fnKey = needsFootnotes
    ? (options.footnoteDefsHash ?? hashString(`${JSON.stringify(options.footnotes)}\0${JSON.stringify(options.footnoteOrder ?? [])}`))
    : '';
  const scope = computeProseSliceScope(sliceContent, assetScope, options.wikilinkScope);
  const cacheKey = `p|d=${options.deferCodeHighlight ? 1 : 0}|s=${options.stripFrontmatter ? 1 : 0}|m=${options.maxBlocksPerChunk}|a=${scope}|r=${refKey}|f=${fnKey}\0${sliceContent}`;

  const renderChunks = (headingSlugger: (rawText: string) => string): ProseChunkDescriptor[] => {
    const renderer = createMarkdownProseChunkRenderer(
      sliceContent,
      {
        resolveAssetUrl,
        resolveWikilinkAsset: options.resolveWikilinkAsset,
        isNoteResolved: options.isNoteResolved,
        headingSlugger,
        stripFrontmatter: options.stripFrontmatter,
        deferCodeHighlight: options.deferCodeHighlight,
        initialReferences: needsRefDefs ? options.references : undefined,
        initialFootnotes: needsFootnotes ? options.footnotes : undefined,
        footnoteOrder: needsFootnotes ? options.footnoteOrder : undefined,
        omitFootnoteTail: needsFootnotes ? true : undefined,
      },
      { maxBlocksPerChunk: options.maxBlocksPerChunk }
    );
    const out: ProseChunkDescriptor[] = [];
    for (let i = 0; i < renderer.chunkCount; i++) {
      const desc = renderer.renderChunk(i);
      if (desc.html.trim()) out.push(desc);
    }
    return out;
  };

  const cached = proseRenderCache.get(cacheKey);
  if (cached) {
    if (cached.headingTexts.length === 0 || !options.headingSlugger) return cached;
    const expectedIds = cached.headingTexts.map((text) => options.headingSlugger!(text));
    if (expectedIds.length === cached.headingIds.length && expectedIds.every((id, i) => id === cached.headingIds[i])) {
      return cached;
    }
    let replayIdx = 0;
    const replaySlugger = (rawText: string): string =>
      replayIdx < expectedIds.length ? expectedIds[replayIdx++] : options.headingSlugger!(rawText);
    return { chunks: renderChunks(replaySlugger), headingTexts: cached.headingTexts, headingIds: expectedIds };
  }

  const headingTexts: string[] = [];
  const headingIds: string[] = [];
  const baseSlugger = options.headingSlugger ?? createHeadingSlugger();
  const entry: CachedProseSlice = {
    chunks: renderChunks((rawText: string): string => {
      const id = baseSlugger(rawText);
      headingTexts.push(rawText);
      headingIds.push(id);
      return id;
    }),
    headingTexts,
    headingIds,
  };
  proseRenderCache.set(cacheKey, entry);
  return entry;
}

type ProseChunkItem = Extract<RenderedItem, { kind: 'prose-chunk' }>;

interface ProseRenderContext {
  docDefs: DocumentMarkdownDefs;
  resolveAssetUrl: (rawSrc: string) => string;
  resolveWikilinkAsset: (rawTarget: string) => string;
  isNoteResolved: (target: string) => boolean;
  assetScope: string;
  wikilinkScope: string;
  headingSlugger: HeadingSlugger;
  keyCounts: Map<string, number>;
  footnoteRefsSeen: Map<string, number>;
  estimatedColumnWidthPx: number;
}

/** Shared slice-to-chunk emission helper used by both normal prose and diff-split unchanged prose. */
function emitProseSliceChunks<T>(
  slice: ProseSourceSlice,
  baseStartLine: number,
  ctx: ProseRenderContext,
  mapChunk: (base: EmittedProseChunkBase, cIdx: number, total: number) => T
): { blockCount: number; produced: T[]; headingTexts: readonly string[]; headingIds: readonly string[] } {
  const { chunks, headingTexts, headingIds } = renderProseSourceSliceCached(
    slice.content,
    ctx.resolveAssetUrl,
    ctx.assetScope,
    {
      deferCodeHighlight: true,
      stripFrontmatter: false,
      maxBlocksPerChunk: PROSE_BLOCKS_PER_CHUNK,
      references: ctx.docDefs.references,
      refDefsHash: ctx.docDefs.refDefsHash,
      footnotes: ctx.docDefs.footnotes,
      footnoteOrder: ctx.docDefs.footnoteOrder,
      footnoteDefsHash: ctx.docDefs.footnoteDefsHash,
      resolveWikilinkAsset: ctx.resolveWikilinkAsset,
      isNoteResolved: ctx.isNoteResolved,
      wikilinkScope: ctx.wikilinkScope,
      headingSlugger: ctx.headingSlugger,
    }
  );
  const sliceStartLine = baseStartLine + slice.startLineOffset;
  const sliceEstimatedHeightPx =
    chunks.length > 0 ? estimateProseHeight(slice.content, ctx.estimatedColumnWidthPx) : 0;
  let blockCount = 0;
  for (let i = 0; i < chunks.length; i++) blockCount += chunks[i].blockCount;

  const produced: T[] = [];
  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const keyBase = chunks.length === 1 ? `pc-${hashString(slice.content)}` : `pc-${hashString(chunk.html)}`;
    const chunkKey = allocateStableKey(ctx.keyCounts, keyBase);
    const chunkEstPx =
      chunks.length === 1
        ? sliceEstimatedHeightPx
        : blockCount > 0
          ? (sliceEstimatedHeightPx * chunk.blockCount) / blockCount
          : sliceEstimatedHeightPx / chunks.length;
    produced.push(
      mapChunk(
        {
          key: chunkKey,
          proseKey: chunkKey,
          segStartLine: sliceStartLine,
          blockCount: chunk.blockCount,
          estimatedHeightPx: Math.max(24, Math.round(chunkEstPx)),
          isFirstChunk: false,
          isLastChunk: false,
          html: numberFootnoteRefs(chunk.html, ctx.footnoteRefsSeen),
        },
        cIdx,
        chunks.length
      )
    );
  }
  return { blockCount, produced, headingTexts, headingIds };
}

function renderProseSliceIntoItems(
  slice: ProseSourceSlice,
  segStartLine: number,
  isLastSlice: boolean,
  ctx: ProseRenderContext,
  cursor: { chunkSeq: number; hasEmittedChunk: boolean },
  outItems: RenderedItem[],
  reusableBySliceKey: Map<string, ReusableSliceEntry>,
  reuseKey?: string
): number {
  const { blockCount, produced, headingTexts, headingIds } = emitProseSliceChunks<ProseChunkItem>(
    slice,
    segStartLine,
    ctx,
    (base, cIdx, total) => {
      const item: ProseChunkItem = {
        ...base,
        kind: 'prose-chunk',
        chunkIndex: cursor.chunkSeq++,
        isFirstChunk: !cursor.hasEmittedChunk,
        isLastChunk: isLastSlice && cIdx === total - 1,
      };
      cursor.hasEmittedChunk = true;
      return item;
    }
  );
  if (produced.length > 0) {
    outItems.push(...produced);
    reusableBySliceKey.set(
      reuseKey ?? computeSliceReuseKey(slice.content, ctx.assetScope, ctx.wikilinkScope, ctx.docDefs),
      { items: produced, headingTexts, headingIds }
    );
  }
  return blockCount;
}

interface BatchScheduler { schedule: (cb: () => void) => void; cancel: () => void; }

function createBatchScheduler(): BatchScheduler {
  const hasRaf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';
  let rafId: number | null = null;
  let timerId: number | null = null;
  let pending: (() => void) | null = null;
  let cancelled = false;

  const channel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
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
    if (channel) { pending = cb; channel.port2.postMessage(null); return; }
    timerId = window.setTimeout(() => { timerId = null; if (!cancelled) cb(); }, 0);
  };

  return {
    schedule(cb: () => void) {
      if (cancelled) return;
      if (rafId !== null && hasRaf) { window.cancelAnimationFrame(rafId); rafId = null; }
      if (hasRaf) {
        rafId = window.requestAnimationFrame(() => { rafId = null; if (!cancelled) enqueueMacrotask(cb); });
      } else {
        enqueueMacrotask(cb);
      }
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      pending = null;
      if (rafId !== null && hasRaf) { window.cancelAnimationFrame(rafId); rafId = null; }
      if (timerId !== null) { window.clearTimeout(timerId); timerId = null; }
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
  ctx: ProseRenderContext,
  parts: RenderedProsePart[]
): number {
  if (!rawText?.trim()) return 0;
  let totalBlocks = 0;
  const produced: Array<Extract<RenderedProsePart, { kind: 'prose' }>> = [];
  for (const slice of sliceMarkdownSource(rawText)) {
    const res = emitProseSliceChunks(slice, baseStartLine, ctx, (base) => ({ kind: 'prose' as const, ...base }));
    produced.push(...res.produced);
    totalBlocks += res.blockCount;
  }
  if (produced.length > 0) {
    produced[0].isFirstChunk = true;
    produced[produced.length - 1].isLastChunk = true;
    parts.push(...produced);
  }
  return totalBlocks;
}

function trimTrailingNewlineBytes(bytes: Uint8Array, startByte: number, endByte: number): number {
  let end = Math.min(endByte, bytes.length);
  while (end > startByte && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end -= 1;
  return end;
}

function renderDiffSplitParts(
  segIdx: number,
  segStartByte: number,
  segEndByte: number,
  segDiffs: ActiveBlockDiffEntry[],
  contentBytes: Uint8Array,
  lineByteSpans: ReturnType<typeof computeLineByteSpans>['lines'],
  ctx: ProseRenderContext
): { parts: RenderedProsePart[]; blockCount: number } {
  const parts: RenderedProsePart[] = [];
  let cursorByte = segStartByte;
  let totalBlocks = 0;

  segDiffs.forEach((entry, diffIdx) => {
    const { newStartByte, newEndByte, kind } = entry.diff;
    const clampedStart = Math.max(segStartByte, Math.min(newStartByte, segEndByte));
    const clampedEnd = Math.max(clampedStart, Math.min(newEndByte, segEndByte));

    if (clampedStart > cursorByte) {
      totalBlocks += appendChunkedUnchangedProseParts(
        utf8Decoder.decode(contentBytes.subarray(cursorByte, clampedStart)),
        findLineNumberForByte(lineByteSpans, cursorByte),
        ctx,
        parts
      );
    }

    if (kind === 'removed') {
      parts.push({ kind: 'removed', key: `mod-${entry.key}`, diffEntry: entry });
      totalBlocks += 1;
    } else {
      const sliceText = utf8Decoder.decode(contentBytes.subarray(clampedStart, clampedEnd));
      const needsFootnotes = Boolean(ctx.docDefs.footnotes && sliceText.includes('[^'));
      const sliceHtml = renderMarkdownProse(sliceText, {
        resolveAssetUrl: ctx.resolveAssetUrl,
        resolveWikilinkAsset: ctx.resolveWikilinkAsset,
        isNoteResolved: ctx.isNoteResolved,
        headingSlugger: ctx.headingSlugger,
        stripFrontmatter: false,
        deferCodeHighlight: true,
        initialReferences: ctx.docDefs.references && sliceText.includes('[') ? ctx.docDefs.references : undefined,
        initialFootnotes: needsFootnotes ? ctx.docDefs.footnotes : undefined,
        footnoteOrder: needsFootnotes ? ctx.docDefs.footnoteOrder : undefined,
        omitFootnoteTail: needsFootnotes ? true : undefined,
      });
      if (sliceHtml.trim()) {
        parts.push({
          kind: 'modified-prose',
          key: `mod-${entry.key}`,
          proseKey: `md-${segIdx}-diff-${diffIdx}`,
          segStartLine: findLineNumberForByte(lineByteSpans, clampedStart),
          html: numberFootnoteRefs(sliceHtml, ctx.footnoteRefsSeen),
          diffEntry: entry,
        });
        totalBlocks += 1;
      }
    }
    cursorByte = Math.max(cursorByte, clampedEnd);
  });

  if (cursorByte < segEndByte) {
    totalBlocks += appendChunkedUnchangedProseParts(
      utf8Decoder.decode(contentBytes.subarray(cursorByte, segEndByte)),
      findLineNumberForByte(lineByteSpans, cursorByte),
      ctx,
      parts
    );
  }
  return { parts, blockCount: Math.max(DIFF_SPLIT_WEIGHT, totalBlocks) };
}

function normalizePathForDiff(raw: string): string {
  if (!raw) return '';
  let normalized = raw.replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '');
  while (normalized.includes('/./')) normalized = normalized.replace(/\/\.\//g, '/');
  if (normalized.endsWith('/.')) normalized = normalized.slice(0, -2) || '/';
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function matchesDiffPath(diffPath: string, diffRelPath: string, activeFilePath: string, vaultPath: string): boolean {
  const normActive = normalizePathForDiff(activeFilePath);
  if (!normActive) return false;
  const normDiff = normalizePathForDiff(diffPath);
  const normRel = normalizePathForDiff(diffRelPath);
  if ((normDiff && normDiff === normActive) || (normRel && normRel === normActive)) return true;
  const vault = normalizePathForDiff(vaultPath);
  if (!vault) return false;
  const rel = normRel.replace(/^\/+/, '');
  const activeRel = normActive.replace(/^\/+/, '');
  const joinVault = (v: string, r: string) => (v === '/' ? `/${r}` : `${v}/${r}`);
  return (rel.length > 0 && joinVault(vault, rel) === normActive) ||
    (normDiff.length > 0 && joinVault(vault, activeRel) === normDiff);
}

function isUtf8CharBoundary(bytes: Uint8Array, offset: number): boolean {
  if (!Number.isInteger(offset) || offset < 0 || offset > bytes.length) return false;
  return offset === 0 || offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80;
}

function isDiffAlignedWithBytes(diff: DiffItemWithLines, bytes: Uint8Array): boolean {
  if (
    !Number.isInteger(diff.newStartByte) ||
    !Number.isInteger(diff.newEndByte) ||
    diff.newStartByte < 0 ||
    diff.newEndByte < diff.newStartByte ||
    diff.newEndByte > bytes.length ||
    !isUtf8CharBoundary(bytes, diff.newStartByte) ||
    !isUtf8CharBoundary(bytes, diff.newEndByte)
  ) {
    return false;
  }
  if (diff.kind === 'removed') return true;
  if (diff.newEndByte === diff.newStartByte) return false;
  return utf8Decoder.decode(bytes.subarray(diff.newStartByte, diff.newEndByte)).trim() === diff.newText.trim();
}

/** Where each note was left in this view. */
const readingAnchorByPath = new Map<string, SavedAnchor>();

const clampViewportRatio = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;

function isNodeInsideContainer(node: Node | null, container: HTMLElement): boolean {
  let current: Node | null = node;
  while (current) {
    if (container.contains(current)) return true;
    const root = current.getRootNode();
    if (root instanceof ShadowRoot) current = root.host;
    else return false;
  }
  return false;
}

function findTopLevelProseBlock(targetEl: Element, proseEl: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = targetEl instanceof HTMLElement ? targetEl : targetEl.parentElement;
  while (current && current.parentElement !== proseEl) current = current.parentElement;
  return current && current.parentElement === proseEl &&
    current.hasAttribute('data-bk-start') && current.hasAttribute('data-bk-end')
    ? current
    : null;
}

function parseProseBlockMeta(
  proseEl: HTMLElement,
  blockEl: HTMLElement
): { proseKey: string; segStartLine: number; bkStart: number; bkEnd: number } | null {
  const segStartLine = Number(proseEl.dataset.segStartLine);
  const bkStart = Number(blockEl.getAttribute('data-bk-start'));
  const bkEnd = Number(blockEl.getAttribute('data-bk-end'));
  if (!Number.isInteger(segStartLine) || !Number.isInteger(bkStart) || !Number.isInteger(bkEnd)) return null;
  return { proseKey: proseEl.dataset.proseKey ?? '', segStartLine, bkStart, bkEnd };
}

function parseHtmlBlockMeta(
  htmlBlockEl: HTMLElement
): { blockId: string; startLine: number; endLine: number } | null {
  const blockId = htmlBlockEl.getAttribute('data-block-id') ?? '';
  const startLine = Number(htmlBlockEl.getAttribute('data-start-line'));
  const endLine = Number(htmlBlockEl.getAttribute('data-end-line'));
  if (!blockId || !Number.isInteger(startLine) || !Number.isInteger(endLine)) return null;
  return { blockId, startLine, endLine };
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
  const meta = parseProseBlockMeta(proseEl, blockEl);
  return meta ? { proseEl, blockEl, ...meta } : null;
}

function resolveRangeEndpointNode(container: Node, offset: number, isEnd: boolean): Node {
  if (container.nodeType === Node.ELEMENT_NODE && container.childNodes.length > 0) {
    const idx = Math.max(0, Math.min(container.childNodes.length - 1, isEnd ? offset - 1 : offset));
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
        const meta = parseHtmlBlockMeta(htmlEl);
        if (meta && meta.startLine >= 1 && meta.endLine >= meta.startLine) {
          return { startLine: meta.startLine, endLine: meta.endLine };
        }
      }
      const proseHit = findProseBlockTarget(current);
      if (proseHit) {
        const resolved = resolveBlockByteRange(liveContent, proseHit.segStartLine, proseHit.bkStart, proseHit.bkEnd, { index: lineByteIndex });
        if (resolved) return { startLine: resolved.startLine, endLine: resolved.endLine };
        const fallbackStart = proseHit.segStartLine + proseHit.bkStart;
        return { startLine: fallbackStart, endLine: Math.max(fallbackStart, proseHit.segStartLine + proseHit.bkEnd - 1) };
      }
    }
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : current.parentNode;
  }
  return null;
}

function resolveSelectionLineRange(
  range: Range,
  liveContent: string,
  lineByteIndex: LineByteIndex
): { startLine: number; endLine: number } | null {
  const startRange = resolveElementLineRange(
    resolveRangeEndpointNode(range.startContainer, range.startOffset, false),
    liveContent,
    lineByteIndex
  );
  const endRange = resolveElementLineRange(
    resolveRangeEndpointNode(range.endContainer, range.endOffset, true),
    liveContent,
    lineByteIndex
  );
  if (startRange && endRange) {
    return { startLine: Math.min(startRange.startLine, endRange.startLine), endLine: Math.max(startRange.endLine, endRange.endLine) };
  }
  return startRange ?? endRange ?? resolveElementLineRange(range.commonAncestorContainer, liveContent, lineByteIndex);
}

const normalizeFoldText = (raw: string): string => raw.replace(/\s+/g, ' ').trim().toLowerCase();

function getFoldableListItemLabel(liEl: HTMLElement): string {
  let out = '';
  for (let child = liEl.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const tag = (child as Element).tagName;
      if (tag === 'UL' || tag === 'OL') continue;
    }
    out += child.textContent ?? '';
  }
  return normalizeFoldText(out);
}

function getFoldableCalloutLabel(calloutEl: HTMLElement): string {
  const type = (calloutEl.getAttribute('data-callout') ?? '').trim().toLowerCase();
  const titleEl = calloutEl.querySelector<HTMLElement>(':scope > .beread-callout-title');
  return `${type}:${normalizeFoldText(titleEl?.textContent ?? '')}`;
}

const PROSE_HEADING_SELECTOR =
  '.beread-prose h1, .beread-prose h2, .beread-prose h3, .beread-prose h4, .beread-prose h5, .beread-prose h6';

const isHeadingTagName = (tag: string): boolean =>
  tag.length === 2 && tag.charCodeAt(0) === 72 && tag.charCodeAt(1) >= 49 && tag.charCodeAt(1) <= 54;

function computeSectionHeadingKeyForElement(articleEl: HTMLElement, targetEl: HTMLElement): string {
  const headingCounts = new Map<string, number>();
  let currentSection = 'h0::0';
  for (const h of articleEl.querySelectorAll<HTMLElement>(PROSE_HEADING_SELECTOR)) {
    if (h === targetEl || (h.compareDocumentPosition(targetEl) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) break;
    const sig = `h${h.tagName.charAt(1)}:${normalizeFoldText(h.textContent ?? '')}`;
    const occ = headingCounts.get(sig) ?? 0;
    headingCounts.set(sig, occ + 1);
    currentSection = `${sig}:${occ}`;
  }
  return currentSection;
}

function buildSectionKeyMapInArticle(
  articleEl: HTMLElement,
  selector: string,
  getLabel: (el: HTMLElement) => string
): Map<HTMLElement, string> {
  const keyMap = new Map<HTMLElement, string>();
  const headingCounts = new Map<string, number>();
  const itemCounts = new Map<string, number>();
  let currentSection = 'h0::0';

  for (const el of articleEl.querySelectorAll<HTMLElement>(`${PROSE_HEADING_SELECTOR}, ${selector}`)) {
    if (isHeadingTagName(el.tagName)) {
      const sig = `h${el.tagName.charAt(1)}:${normalizeFoldText(el.textContent ?? '')}`;
      const occ = headingCounts.get(sig) ?? 0;
      headingCounts.set(sig, occ + 1);
      currentSection = `${sig}:${occ}`;
      continue;
    }
    const base = `${currentSection}|${getLabel(el)}`;
    const occ = itemCounts.get(base) ?? 0;
    itemCounts.set(base, occ + 1);
    keyMap.set(el, `${base}|${occ}`);
  }
  return keyMap;
}

function getFoldableElementKey(
  el: HTMLElement,
  articleEl: HTMLElement | null,
  prefix: 'li' | 'callout',
  selector: string,
  getLabel: (node: HTMLElement) => string
): string {
  const root = articleEl ?? el.closest<HTMLElement>('.beread-reading-column');
  if (!root) return `${prefix}|h0::0|${getLabel(el)}|0`;
  const raw = buildSectionKeyMapInArticle(root, selector, getLabel).get(el);
  return raw !== undefined
    ? `${prefix}|${raw}`
    : `${prefix}|${computeSectionHeadingKeyForElement(root, el)}|${getLabel(el)}|0`;
}

function restoreFoldsInProse(
  proseEl: HTMLElement,
  articleEl: HTMLElement | null,
  foldedListItems: ReadonlySet<string>,
  foldedCallouts: ReadonlyMap<string, boolean>,
  htmlHint?: string
): void {
  if (foldedListItems.size === 0 && foldedCallouts.size === 0) return;
  const root = articleEl ?? proseEl.closest<HTMLElement>('.beread-reading-column');
  if (!root) return;

  if (foldedListItems.size > 0 && (!htmlHint || htmlHint.includes('beread-li-foldable'))) {
    const localLis = proseEl.querySelectorAll<HTMLElement>('li.beread-li-foldable');
    if (localLis.length > 0) {
      const keyMap = buildSectionKeyMapInArticle(root, '.beread-prose li.beread-li-foldable', getFoldableListItemLabel);
      for (const li of localLis) {
        const raw = keyMap.get(li);
        if (raw !== undefined && foldedListItems.has(`li|${raw}`)) li.setAttribute('data-folded', 'true');
      }
    }
  }

  if (foldedCallouts.size > 0 && (!htmlHint || htmlHint.includes('data-callout-foldable'))) {
    const localCallouts = proseEl.querySelectorAll<HTMLElement>('.beread-callout[data-callout-foldable="true"]');
    if (localCallouts.length > 0) {
      const keyMap = buildSectionKeyMapInArticle(root, '.beread-prose .beread-callout[data-callout-foldable="true"]', getFoldableCalloutLabel);
      for (const callout of localCallouts) {
        const raw = keyMap.get(callout);
        const saved = raw !== undefined ? foldedCallouts.get(`callout|${raw}`) : undefined;
        if (saved !== undefined) callout.setAttribute('data-callout-collapsed', saved ? 'true' : 'false');
      }
    }
  }
}

interface CachedElementComputedStyle {
  userSelectNone: boolean;
  lineHeight: number;
  paddingLeft: number;
  paddingRight: number;
  paddingTop: number;
  paddingBottom: number;
}

let elementComputedStyleCache = new WeakMap<Element, CachedElementComputedStyle>();
const resetElementComputedStyleCache = (): void => { elementComputedStyleCache = new WeakMap(); };

function getCachedElementComputedStyle(el: Element): CachedElementComputedStyle {
  const cached = elementComputedStyleCache.get(el);
  if (cached) return cached;
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    const fallback: CachedElementComputedStyle = {
      userSelectNone: false, lineHeight: 26.25, paddingLeft: 0, paddingRight: 0, paddingTop: 0, paddingBottom: 0,
    };
    elementComputedStyleCache.set(el, fallback);
    return fallback;
  }
  const cs = window.getComputedStyle(el);
  const parsedLh = parseFloat(cs.lineHeight);
  const entry: CachedElementComputedStyle = {
    userSelectNone: cs.userSelect === 'none' || cs.getPropertyValue('-webkit-user-select') === 'none',
    lineHeight: Number.isFinite(parsedLh) ? parsedLh : (parseFloat(cs.fontSize) || 15) * 1.75,
    paddingLeft: parseFloat(cs.paddingLeft) || 0,
    paddingRight: parseFloat(cs.paddingRight) || 0,
    paddingTop: parseFloat(cs.paddingTop) || 0,
    paddingBottom: parseFloat(cs.paddingBottom) || 0,
  };
  elementComputedStyleCache.set(el, entry);
  return entry;
}

function isInFoldableLeftChevronZone(foldableLi: HTMLElement, clientX: number, clientY: number): boolean {
  const liRect = foldableLi.getBoundingClientRect();
  if (
    (liRect.width === 0 && liRect.height === 0) ||
    clientX < liRect.left - 42 ||
    clientX > liRect.left - 18 ||
    clientY < liRect.top - 4 ||
    clientY > liRect.bottom
  ) {
    return false;
  }
  const { lineHeight } = getCachedElementComputedStyle(foldableLi);
  return clientY <= liRect.top + Math.max(lineHeight + 6, 30);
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
    (isInFoldableLeftChevronZone(directLi, clientX, clientY) || isFoldedBadgeClick(directLi, targetEl, clientX, clientY))
  ) {
    return directLi;
  }
  const searchRoot = targetEl.closest('.beread-prose-chunk') ?? targetEl.closest('.beread-prose') ?? articleEl;
  if (!searchRoot) return null;
  let matched: HTMLElement | null = null;
  for (const li of searchRoot.querySelectorAll<HTMLElement>('li.beread-li-foldable')) {
    if (isInFoldableLeftChevronZone(li, clientX, clientY)) matched = li;
  }
  return matched;
}

function isFoldedBadgeClick(
  foldableLi: HTMLElement,
  targetEl: Element,
  clientX: number,
  clientY: number
): boolean {
  if (foldableLi.getAttribute('data-folded') !== 'true' || targetEl.closest('a, input, button, textarea, select')) {
    return false;
  }
  if (targetEl === foldableLi) return true;
  if (targetEl.parentElement === foldableLi && targetEl.tagName === 'P') {
    const liRect = foldableLi.getBoundingClientRect();
    if (clientY < liRect.top || clientY > liRect.bottom) return false;
    if (clientX < targetEl.getBoundingClientRect().right - 72) return false;
    return clientY <= liRect.top + Math.max(getCachedElementComputedStyle(foldableLi).lineHeight + 12, 34);
  }
  return false;
}

const getEventTargetElement = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target : target instanceof Node ? target.parentElement : null;

const SHARED_EXCLUDED_CONTROL_SELECTORS = [
  'a', 'button', 'input', 'textarea', 'select', 'summary', 'audio', 'video',
  '.beread-table-xbar', '.beread-table-xbar-track', '.beread-table-xbar-thumb',
  '[role="button"]', '[role="slider"]', '[role="scrollbar"]',
  '[contenteditable="true"]', '[contenteditable=""]',
] as const;

const SHADOW_EXCLUDED_CONTROL_SELECTOR = SHARED_EXCLUDED_CONTROL_SELECTORS.join(', ');
const MARQUEE_EXCLUDED_CONTROL_SELECTOR = [
  ...SHARED_EXCLUDED_CONTROL_SELECTORS,
  '.beread-s1-capsule', '.beread-text-sel-pill', '.beread-ai-mod-gutter', '.beread-s1-margin-dot',
  '.beread-spotlight-edge-handle', '.beread-edge-resize-badge', '.beread-code-copy-btn',
  '[data-beread-copy-code]', '.beread-callout[data-callout-foldable="true"] > .beread-callout-title', '.beread-embed-open-btn',
].join(', ');

const GLYPH_HIT_TOLERANCE_X_PX = 4;
const GLYPH_HIT_TOLERANCE_Y_PX = 3;
const INLINE_TEXT_FALLBACK_TAGS = new Set(
  'SPAN STRONG EM B I U S DEL INS MARK CODE KBD SUB SUP ABBR SMALL CITE Q TIME VAR SAMP DFN RUBY RT'.split(' ')
);
const LEAF_TEXT_BLOCK_FALLBACK_TAGS = new Set(
  'P H1 H2 H3 H4 H5 H6 LI TD TH DT DD PRE FIGCAPTION CAPTION'.split(' ')
);

type CaretCapableRoot = {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node | null; offset: number } | null;
};

function getActiveShadowRootForTarget(targetEl: Element | null): ShadowRoot | null {
  if (!targetEl) return null;
  if (targetEl instanceof HTMLElement && targetEl.shadowRoot) return targetEl.shadowRoot;
  const root = targetEl.getRootNode?.();
  return typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root : null;
}

const isUserSelectNone = (el: Element | null): boolean =>
  Boolean(el && getCachedElementComputedStyle(el).userSelectNone);

function isMarqueeExcludedControlTarget(
  targetEl: Element | null,
  articleEl: HTMLElement | null,
  clientX: number,
  clientY: number
): boolean {
  if (!targetEl) return false;
  if (targetEl.closest(MARQUEE_EXCLUDED_CONTROL_SELECTOR) || findFoldableLiAtPoint(articleEl, targetEl, clientX, clientY)) {
    return true;
  }
  const shadowRoot = getActiveShadowRootForTarget(targetEl);
  return Boolean(
    shadowRoot &&
      typeof shadowRoot.elementFromPoint === 'function' &&
      shadowRoot.elementFromPoint(clientX, clientY)?.closest(SHADOW_EXCLUDED_CONTROL_SELECTOR)
  );
}

function resolveCaretPoint(
  root: CaretCapableRoot | null | undefined,
  clientX: number,
  clientY: number
): { supported: boolean; node: Node | null; offset: number } {
  if (!root) return { supported: false, node: null, offset: 0 };
  if (typeof root.caretRangeFromPoint === 'function') {
    const range = root.caretRangeFromPoint(clientX, clientY);
    return { supported: true, node: range?.startContainer ?? null, offset: range?.startOffset ?? 0 };
  }
  if (typeof root.caretPositionFromPoint === 'function') {
    const pos = root.caretPositionFromPoint(clientX, clientY);
    return { supported: true, node: pos?.offsetNode ?? null, offset: pos?.offset ?? 0 };
  }
  return { supported: false, node: null, offset: 0 };
}

interface GlyphHitEvalResult {
  overGlyph: boolean;
  staticDefault: boolean;
  hitRect?: { left: number; right: number; top: number; bottom: number };
}

const HIT_MISS_STATIC: GlyphHitEvalResult = { overGlyph: false, staticDefault: true };
const HIT_MISS_DYNAMIC: GlyphHitEvalResult = { overGlyph: false, staticDefault: false };

function evaluatePointOverSelectableTextGlyph(
  clientX: number,
  clientY: number,
  eventTarget: EventTarget | null
): GlyphHitEvalResult {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return HIT_MISS_STATIC;
  const targetEl = getEventTargetElement(eventTarget);
  if (targetEl?.classList.contains('beread-reading-scroll')) return HIT_MISS_STATIC;

  const articleEl = targetEl?.closest<HTMLElement>('.beread-reading-column') ?? null;
  if (isMarqueeExcludedControlTarget(targetEl, articleEl, clientX, clientY)) {
    return { overGlyph: false, staticDefault: !targetEl?.closest('ul, ol') };
  }

  const activeShadowRoot = getActiveShadowRootForTarget(targetEl);
  if (!activeShadowRoot && targetEl) {
    if (
      isUserSelectNone(targetEl) ||
      targetEl === articleEl ||
      targetEl.classList.contains('beread-reading-column') ||
      targetEl.classList.contains('beread-prose') ||
      targetEl.classList.contains('beread-prose-chunk')
    ) {
      return HIT_MISS_STATIC;
    }
  }

  const ownerDoc = targetEl?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  let caret = activeShadowRoot
    ? resolveCaretPoint(activeShadowRoot as unknown as CaretCapableRoot, clientX, clientY)
    : { supported: false, node: null, offset: 0 };
  if (!caret.supported && ownerDoc) {
    caret = resolveCaretPoint(ownerDoc as unknown as CaretCapableRoot, clientX, clientY);
  }

  if (caret.supported) {
    if (!caret.node || caret.node.nodeType !== Node.TEXT_NODE) return HIT_MISS_DYNAMIC;
    const textNode = caret.node as Text;
    const rawText = textNode.data ?? '';
    const parentEl = textNode.parentElement;
    const rangeDoc = textNode.ownerDocument ?? ownerDoc;
    if (
      !rawText ||
      !/\S/.test(rawText) ||
      !parentEl ||
      parentEl.closest(MARQUEE_EXCLUDED_CONTROL_SELECTOR) ||
      isUserSelectNone(parentEl) ||
      (articleEl && !activeShadowRoot && !articleEl.contains(parentEl)) ||
      !rangeDoc ||
      typeof rangeDoc.createRange !== 'function'
    ) {
      return HIT_MISS_DYNAMIC;
    }

    const probeRange = rangeDoc.createRange();
    for (const idx of [caret.offset - 1, caret.offset]) {
      if (idx < 0 || idx >= rawText.length) continue;
      let start = idx;
      let end = idx + 1;
      const code = rawText.charCodeAt(idx);
      if (code >= 0xdc00 && code <= 0xdfff && start > 0) start -= 1;
      else if (code >= 0xd800 && code <= 0xdbff && end < rawText.length) end += 1;
      if (/^[\r\n]+$/.test(rawText.slice(start, end))) continue;

      probeRange.setStart(textNode, start);
      probeRange.setEnd(textNode, end);
      const clientRects = typeof probeRange.getClientRects === 'function' ? Array.from(probeRange.getClientRects()) : [];
      const rects = clientRects.length > 0
        ? clientRects
        : typeof probeRange.getBoundingClientRect === 'function'
          ? [probeRange.getBoundingClientRect()]
          : [];
      for (const rect of rects) {
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        const left = rect.left - GLYPH_HIT_TOLERANCE_X_PX;
        const right = rect.right + GLYPH_HIT_TOLERANCE_X_PX;
        const top = rect.top - GLYPH_HIT_TOLERANCE_Y_PX;
        const bottom = rect.bottom + GLYPH_HIT_TOLERANCE_Y_PX;
        if (clientX >= left && clientX <= right && clientY >= top && clientY <= bottom) {
          return { overGlyph: true, staticDefault: false, hitRect: { left, right, top, bottom } };
        }
      }
    }
    return HIT_MISS_DYNAMIC;
  }

  // JSDOM fallback when caretRangeFromPoint / caretPositionFromPoint are unavailable
  if (
    !targetEl ||
    (!INLINE_TEXT_FALLBACK_TAGS.has(targetEl.tagName) && !LEAF_TEXT_BLOCK_FALLBACK_TAGS.has(targetEl.tagName)) ||
    !/\S/.test(targetEl.textContent ?? '')
  ) {
    return HIT_MISS_STATIC;
  }
  const rect = targetEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return HIT_MISS_DYNAMIC;
  const style = getCachedElementComputedStyle(targetEl);
  const left = rect.left + style.paddingLeft;
  const right = rect.right - style.paddingRight;
  const top = rect.top + style.paddingTop;
  const bottom = rect.bottom - style.paddingBottom;
  if (right <= left || bottom <= top) return HIT_MISS_DYNAMIC;

  const hitRect = {
    left: left - GLYPH_HIT_TOLERANCE_X_PX,
    right: right + GLYPH_HIT_TOLERANCE_X_PX,
    top: top - GLYPH_HIT_TOLERANCE_Y_PX,
    bottom: bottom + GLYPH_HIT_TOLERANCE_Y_PX,
  };
  const overGlyph =
    clientX >= hitRect.left && clientX <= hitRect.right && clientY >= hitRect.top && clientY <= hitRect.bottom;
  return overGlyph ? { overGlyph: true, staticDefault: false, hitRect } : HIT_MISS_DYNAMIC;
}

export function isPointOverSelectableTextGlyph(
  clientX: number,
  clientY: number,
  eventTarget: EventTarget | null
): boolean {
  return evaluatePointOverSelectableTextGlyph(clientX, clientY, eventTarget).overGlyph;
}

function buildProseSpotlightTarget(proseEl: HTMLElement, blockEl: HTMLElement): SpotlightTarget | null {
  const meta = parseProseBlockMeta(proseEl, blockEl);
  if (!meta) return null;
  const textSnippet = (blockEl.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 36);
  return {
    id: `prose:${meta.proseKey}:${meta.bkStart}:${meta.bkEnd}`,
    kind: 'prose',
    ...meta,
    label: textSnippet || blockEl.tagName.toLowerCase(),
  };
}

function buildHtmlSpotlightTarget(htmlBlockEl: HTMLElement): SpotlightTarget | null {
  const meta = parseHtmlBlockMeta(htmlBlockEl);
  return meta
    ? { id: `html:${meta.blockId}:${meta.startLine}`, kind: 'html', ...meta, label: `HTML 块 (L${meta.startLine}-L${meta.endLine})` }
    : null;
}

const activeSpotlightOwners = new Map<string, 'locked' | 'dragging'>();

function syncGlobalSpotlightDataset(ownerId: string, state: 'locked' | 'dragging' | null): void {
  if (typeof document === 'undefined') return;
  if (state === null) activeSpotlightOwners.delete(ownerId);
  else activeSpotlightOwners.set(ownerId, state);

  let resolved: 'locked' | 'dragging' | null = null;
  for (const val of activeSpotlightOwners.values()) {
    if (val === 'locked') { resolved = 'locked'; break; }
    if (val === 'dragging') resolved = 'dragging';
  }
  if (resolved) document.documentElement.dataset.spotlightActive = resolved;
  else delete document.documentElement.dataset.spotlightActive;
}

const SELECTABLE_BLOCK_SELECTOR = '.beread-prose > [data-bk-start][data-bk-end], .beread-html-block';
const SPOTLIGHT_HIT_SELECTOR =
  '.beread-prose > [data-bk-start][data-bk-end][data-spotlight-hit="true"], .beread-html-block[data-spotlight-hit="true"]';

const getSelectableBlockElements = (articleEl: HTMLElement): HTMLElement[] =>
  Array.from(articleEl.querySelectorAll<HTMLElement>(SELECTABLE_BLOCK_SELECTOR));

interface CachedBlockRect { top: number; bottom: number; left: number; right: number; }
interface ViewportBlockMeasurer { measureBand: (articleRect: DOMRect, scrollRect: DOMRect) => void; invalidateContainers: () => void; }

function measureElementDocRect(
  el: HTMLElement,
  articleRect: DOMRect,
  cache: Map<HTMLElement, CachedBlockRect>
): CachedBlockRect | undefined {
  const r = el.getBoundingClientRect();
  if (r.width > 0 || r.height > 0) {
    const entry: CachedBlockRect = {
      top: r.top - articleRect.top,
      bottom: r.bottom - articleRect.top,
      left: r.left - articleRect.left,
      right: r.right - articleRect.left,
    };
    cache.set(el, entry);
    return entry;
  }
  return cache.get(el);
}

function createViewportBlockMeasurer(
  articleEl: HTMLElement,
  docRectCache: Map<HTMLElement, CachedBlockRect>
): ViewportBlockMeasurer {
  let containers: HTMLElement[] | null = null;
  const measuredContainers = new Set<HTMLElement>();
  const containerDocBounds = new Map<HTMLElement, { top: number; bottom: number }>();
  let maxDrift = 0;

  const measureBand = (articleRect: DOMRect, scrollRect: DOMRect): void => {
    containers ??= Array.from(articleEl.querySelectorAll<HTMLElement>('.beread-prose, .beread-html-block'));
    const hasScrollHeight = scrollRect.height > 0;
    const viewportH = hasScrollHeight
      ? scrollRect.height
      : typeof window !== 'undefined' && window.innerHeight > 0
        ? window.innerHeight
        : 1000;
    const bandTop = hasScrollHeight ? scrollRect.top - viewportH : -viewportH;
    const bandBottom = hasScrollHeight ? scrollRect.bottom + viewportH : viewportH * 2;
    const bandDocTop = bandTop - articleRect.top;
    const bandDocBottom = bandBottom - articleRect.top;

    for (const container of containers) {
      if (measuredContainers.has(container)) continue;
      const prevBounds = containerDocBounds.get(container);
      const slack = maxDrift + 200;
      if (prevBounds && (prevBounds.bottom < bandDocTop - slack || prevBounds.top > bandDocBottom + slack)) continue;

      const cRect = container.getBoundingClientRect();
      const docTop = cRect.top - articleRect.top;
      const docBottom = cRect.bottom - articleRect.top;
      if (prevBounds) {
        maxDrift = Math.max(maxDrift, Math.abs(docTop - prevBounds.top), Math.abs(docBottom - prevBounds.bottom));
      }
      containerDocBounds.set(container, { top: docTop, bottom: docBottom });
      if (cRect.bottom < bandTop || cRect.top > bandBottom) continue;

      measuredContainers.add(container);
      if (container.classList.contains('beread-html-block')) {
        if (cRect.width > 0 || cRect.height > 0) {
          docRectCache.set(container, {
            top: docTop, bottom: docBottom, left: cRect.left - articleRect.left, right: cRect.right - articleRect.left,
          });
        }
        continue;
      }
      for (let j = 0; j < container.children.length; j++) {
        const child = container.children[j];
        if (child instanceof HTMLElement && child.hasAttribute('data-bk-start') && child.hasAttribute('data-bk-end')) {
          measureElementDocRect(child, articleRect, docRectCache);
        }
      }
    }
  };

  return {
    measureBand,
    invalidateContainers() { containers = null; measuredContainers.clear(); },
  };
}

interface DragAutoScrollStep { nextScrollTop: number; actualScrollDelta: number; didScroll: boolean; }
interface AutoScrollDragHelpers {
  docRectCache: Map<HTMLElement, CachedBlockRect>;
  blockMeasurer: ViewportBlockMeasurer;
  computeAutoScroll: (allowAutoScroll: boolean, scrollRect: DOMRect, clientY: number) => DragAutoScrollStep;
  probeBand: (articleRect: DOMRect, scrollRect: DOMRect, force?: boolean) => void;
  markNeedsProbe: () => void;
}

function createAutoScrollDragSession(opts: {
  scrollEl: HTMLElement;
  articleEl: HTMLElement;
  inputMode: 'pointer' | 'mouse';
  edgeZone: number;
  maxSpeed: number;
  initialArticleRect: DOMRect;
  initialScrollRect: DOMRect;
  onMove: (ev: MouseEvent) => void;
  shouldScheduleOnScroll?: () => boolean;
  onFrame: (allowAutoScroll: boolean, helpers: AutoScrollDragHelpers) => boolean;
  onUp: (ev: MouseEvent) => void;
  onCancel: () => void;
}) {
  const { scrollEl, articleEl, inputMode, edgeZone, maxSpeed } = opts;
  const docRectCache = new Map<HTMLElement, CachedBlockRect>();
  const blockMeasurer = createViewportBlockMeasurer(articleEl, docRectCache);
  blockMeasurer.measureBand(opts.initialArticleRect, opts.initialScrollRect);

  let rafId: number | null = null;
  let pendingAllowAutoScroll = false;
  let needsProbe = false;

  const computeAutoScroll = (allowAutoScroll: boolean, scrollRect: DOMRect, clientY: number): DragAutoScrollStep => {
    const prevScrollTop = scrollEl.scrollTop;
    let scrollDelta = 0;
    if (allowAutoScroll) {
      if (clientY < scrollRect.top + edgeZone) {
        const ratio = Math.min(1, Math.max(0, (scrollRect.top + edgeZone - clientY) / edgeZone));
        scrollDelta = -Math.max(2, Math.ceil(ratio * maxSpeed));
      } else if (clientY > scrollRect.bottom - edgeZone) {
        const ratio = Math.min(1, Math.max(0, (clientY - (scrollRect.bottom - edgeZone)) / edgeZone));
        scrollDelta = Math.max(2, Math.ceil(ratio * maxSpeed));
      }
    }
    if (scrollDelta === 0) return { nextScrollTop: prevScrollTop, actualScrollDelta: 0, didScroll: false };
    const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    const nextScrollTop = Math.max(0, Math.min(maxScrollTop, prevScrollTop + scrollDelta));
    const actualScrollDelta = nextScrollTop - prevScrollTop;
    return { nextScrollTop, actualScrollDelta, didScroll: actualScrollDelta !== 0 };
  };

  const helpers: AutoScrollDragHelpers = {
    docRectCache,
    blockMeasurer,
    computeAutoScroll,
    probeBand(articleRect, scrollRect, force = false) {
      if (force || needsProbe) { blockMeasurer.measureBand(articleRect, scrollRect); needsProbe = false; }
    },
    markNeedsProbe() { needsProbe = true; },
  };

  const scheduleTick = (allowAutoScroll: boolean) => {
    pendingAllowAutoScroll = pendingAllowAutoScroll || allowAutoScroll;
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      const allow = pendingAllowAutoScroll;
      pendingAllowAutoScroll = false;
      if (opts.onFrame(allow, helpers)) scheduleTick(true);
    });
  };

  const onMoveEvent = (ev: MouseEvent) => { opts.onMove(ev); scheduleTick(true); };
  const onScrollEvent = () => {
    if (!opts.shouldScheduleOnScroll || opts.shouldScheduleOnScroll()) { needsProbe = true; scheduleTick(false); }
  };

  const toggleListeners = (add: boolean) => {
    const fn = add ? 'addEventListener' : 'removeEventListener';
    const [moveEv, upEv, cancelEv] =
      inputMode === 'pointer' ? (['pointermove', 'pointerup', 'pointercancel'] as const) : (['mousemove', 'mouseup', 'blur'] as const);
    window[fn](moveEv, onMoveEvent as EventListener);
    window[fn](upEv, opts.onUp as EventListener);
    window[fn](cancelEv, opts.onCancel as EventListener);
    if (add) scrollEl.addEventListener('scroll', onScrollEvent, { passive: true });
    else scrollEl.removeEventListener('scroll', onScrollEvent);
  };

  return {
    docRectCache,
    runFrameNow: (allowAutoScroll: boolean) => opts.onFrame(allowAutoScroll, helpers),
    start: () => toggleListeners(true),
    stop: () => {
      if (rafId !== null) { window.cancelAnimationFrame(rafId); rafId = null; }
      toggleListeners(false);
    },
  };
}

function resetMarqueeElement(marqueeEl: HTMLElement | null): void {
  if (!marqueeEl) return;
  marqueeEl.classList.remove('is-snapping');
  marqueeEl.style.opacity = '';
  marqueeEl.style.display = 'none';
}

function getSpotlightIdForElement(el: HTMLElement): string {
  if (el.classList.contains('beread-html-block')) {
    return `html:${el.getAttribute('data-block-id') ?? ''}:${el.getAttribute('data-start-line') ?? ''}`;
  }
  return `prose:${el.parentElement?.dataset.proseKey ?? ''}:${el.getAttribute('data-bk-start') ?? ''}:${el.getAttribute('data-bk-end') ?? ''}`;
}

function getValidSpotlightIdForElement(el: HTMLElement): string | null {
  if (el.classList.contains('beread-html-block')) {
    const meta = parseHtmlBlockMeta(el);
    return meta ? `html:${meta.blockId}:${meta.startLine}` : null;
  }
  const meta = el.parentElement ? parseProseBlockMeta(el.parentElement, el) : null;
  return meta ? `prose:${meta.proseKey}:${meta.bkStart}:${meta.bkEnd}` : null;
}

function buildSpotlightTargetForElement(el: HTMLElement): SpotlightTarget | null {
  return el.classList.contains('beread-html-block')
    ? buildHtmlSpotlightTarget(el)
    : el.parentElement
      ? buildProseSpotlightTarget(el.parentElement, el)
      : null;
}

function collectValidHitIds(els: readonly HTMLElement[]): { hitIds: Set<string>; validEls: HTMLElement[] } {
  const hitIds = new Set<string>();
  const validEls: HTMLElement[] = [];
  for (const el of els) {
    const id = getValidSpotlightIdForElement(el);
    if (id && !hitIds.has(id)) {
      hitIds.add(id);
      validEls.push(el);
    }
  }
  return { hitIds, validEls };
}

function dedupeSpotlightTargets(els: readonly HTMLElement[]): { targets: SpotlightTarget[]; ids: Set<string> } {
  const targets: SpotlightTarget[] = [];
  const ids = new Set<string>();
  for (const el of els) {
    const descriptor = buildSpotlightTargetForElement(el);
    if (descriptor && !ids.has(descriptor.id)) {
      ids.add(descriptor.id);
      targets.push(descriptor);
    }
  }
  return { targets, ids };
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
  for (const el of [plateEl, frameEl]) {
    if (!el) continue;
    el.style.left = leftPx;
    el.style.top = topPx;
    el.style.width = widthPx;
    el.style.height = heightPx;
  }
}

function computeSpotlightBoxFromBounds(
  minLeft: number,
  minTop: number,
  maxRight: number,
  maxBottom: number
): SpotlightBox {
  const padX = 14;
  const padY = 10;
  const left = Math.max(-16, Math.round(minLeft - padX));
  const top = Math.max(0, Math.round(minTop - padY));
  return {
    left,
    top,
    width: Math.max(40, Math.round(maxRight + padX) - left),
    height: Math.max(24, Math.round(maxBottom + padY) - top),
  };
}

function measureSpotlightUnionBox(articleEl: HTMLElement): SpotlightBox | null {
  const hitEls = articleEl.querySelectorAll<HTMLElement>(SPOTLIGHT_HIT_SELECTOR);
  if (hitEls.length === 0) return null;
  const articleRect = articleEl.getBoundingClientRect();
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;

  for (const el of hitEls) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    minLeft = Math.min(minLeft, r.left - articleRect.left);
    minTop = Math.min(minTop, r.top - articleRect.top);
    maxRight = Math.max(maxRight, r.right - articleRect.left);
    maxBottom = Math.max(maxBottom, r.bottom - articleRect.top);
  }
  return Number.isFinite(minLeft) && Number.isFinite(minTop)
    ? computeSpotlightBoxFromBounds(minLeft, minTop, maxRight, maxBottom)
    : null;
}

const sameSpotlightBox = (a: SpotlightBox | null, b: SpotlightBox | null): boolean =>
  a === b || Boolean(a && b && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height);

interface SpotlightDomState { hitEls: Set<HTMLElement>; hitChunks: Set<HTMLElement>; }
const spotlightDomStateByArticle = new WeakMap<HTMLElement, SpotlightDomState>();

function applySpotlightToDom(
  articleEl: HTMLElement,
  hitIds: ReadonlySet<string>,
  activeRef: { current: boolean },
  options?: { fullSync?: boolean; hitElements?: readonly HTMLElement[] }
): { lastHitEl: HTMLElement | null } {
  const active = hitIds.size > 0;
  if (!active && !activeRef.current) return { lastHitEl: null };
  activeRef.current = active;
  articleEl.classList.toggle('has-spotlight', active);

  let state = spotlightDomStateByArticle.get(articleEl);
  const fullSync = Boolean(options?.fullSync) || !state;
  if (!state) {
    state = { hitEls: new Set(), hitChunks: new Set() };
    spotlightDomStateByArticle.set(articleEl, state);
  }

  const nextHitEls = new Set<HTMLElement>();
  const nextHitChunks = new Set<HTMLElement>();
  let lastHitEl: HTMLElement | null = null;

  if (active) {
    const candidates = options?.hitElements && !fullSync ? options.hitElements : getSelectableBlockElements(articleEl);
    for (const el of candidates) {
      if (!el.isConnected || !hitIds.has(getSpotlightIdForElement(el))) continue;
      nextHitEls.add(el);
      lastHitEl = el;
      if (!el.classList.contains('beread-html-block') && el.parentElement?.classList.contains('beread-prose-chunk')) {
        nextHitChunks.add(el.parentElement);
      }
    }
  }

  const prevEls: Iterable<HTMLElement> = fullSync ? articleEl.querySelectorAll<HTMLElement>('[data-spotlight-hit]') : state.hitEls;
  for (const el of prevEls) {
    if (!nextHitEls.has(el)) el.removeAttribute('data-spotlight-hit');
  }
  const prevChunks: Iterable<HTMLElement> = fullSync
    ? articleEl.querySelectorAll<HTMLElement>('.beread-prose-chunk.has-spotlight-hit')
    : state.hitChunks;
  for (const chunk of prevChunks) {
    if (!nextHitChunks.has(chunk)) chunk.classList.remove('has-spotlight-hit');
  }

  nextHitEls.forEach((el) => {
    if (!state!.hitEls.has(el) || el.getAttribute('data-spotlight-hit') !== 'true') el.setAttribute('data-spotlight-hit', 'true');
  });
  nextHitChunks.forEach((chunk) => {
    if (!state!.hitChunks.has(chunk)) chunk.classList.add('has-spotlight-hit');
  });

  state.hitEls = nextHitEls;
  state.hitChunks = nextHitChunks;
  return { lastHitEl };
}

const isErrorStatusMessage = (message: string): boolean =>
  /失败|error|failed|cannot|CONFLICT|PATCH_MISMATCH|STALE_OFFSET/i.test(message);

interface MemoizedProseHtmlProps {
  html: string;
  segStartLine?: number;
  proseKey?: string;
  chunkKey?: string;
  className?: string;
  estimatedHeightPx?: number;
  docKey?: string;
  fillQueue?: ProseFillQueue;
  onHtmlApplied?: (el: HTMLElement, html: string) => void | (() => void);
}

const MemoizedProseHtml = React.memo<MemoizedProseHtmlProps>(
  ({ html, segStartLine, proseKey, chunkKey, className, estimatedHeightPx, docKey, fillQueue, onHtmlApplied }) => {
    const ref = useRef<HTMLDivElement>(null);
    const appliedHtmlRef = useRef<string | null>(null);
    const appliedDocKeyRef = useRef<string | undefined>(undefined);
    const cleanupRef = useRef<(() => void) | null>(null);

    useLayoutEffect(() => {
      const el = ref.current;
      if (!el) return;
      if (appliedHtmlRef.current !== html || appliedDocKeyRef.current !== docKey) {
        const applyHtml = () => {
          cleanupRef.current?.();
          cleanupRef.current = null;
          if (appliedHtmlRef.current !== html) {
            el.innerHTML = html;
            appliedHtmlRef.current = html;
          }
          appliedDocKeyRef.current = docKey;
          const cleanup = onHtmlApplied?.(el, html);
          cleanupRef.current = typeof cleanup === 'function' ? cleanup : null;
        };
        if (fillQueue && (fillQueue.has(el) || (fillQueue.deferring && appliedHtmlRef.current === null))) {
          fillQueue.add(el, html, applyHtml);
        } else {
          applyHtml();
        }
      }
    }, [html, docKey, fillQueue, onHtmlApplied]);

    useLayoutEffect(() => {
      const el = ref.current;
      return () => { if (el && fillQueue) fillQueue.remove(el); };
    }, [fillQueue]);

    useEffect(() => () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      appliedDocKeyRef.current = undefined;
    }, []);

    const style = useMemo<React.CSSProperties | undefined>(
      () => (estimatedHeightPx !== undefined ? ({ '--beread-chunk-est-h': `${estimatedHeightPx}px` } as React.CSSProperties) : undefined),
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
.beread-reading-scroll:not(.is-lasso-dragging):not(.is-edge-resizing) .beread-prose :is(p, h1, h2, h3, h4, h5, h6, li, td, th, dt, dd, pre, code) {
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
  '.beread-ai-diff-actions', '.beread-ai-mod-gutter', '.beread-code-header', '.beread-code-copy-btn',
  '.beread-block-toolbar', '.beread-html-toolbar', '.beread-html-raw-editor', '.beread-spotlight-frame',
  '.beread-spotlight-capsule', '.beread-s1-capsule', '.beread-text-sel-pill', '.beread-s1-margin-dot',
  'button', 'script', 'style',
].join(', ');

const FIND_BLOCK_BOUNDARY_TAGS = new Set(
  'P DIV LI TD TH TR H1 H2 H3 H4 H5 H6 PRE BLOCKQUOTE SECTION ARTICLE DT DD SUMMARY FIGCAPTION CAPTION HR BR UL OL TABLE THEAD TBODY TFOOT'.split(' ')
);

function collectInlineRunRangesInElement(
  container: HTMLElement | ShadowRoot,
  query: string,
  caseSensitive: boolean,
  maxMatches: number
): Range[] {
  if (!query || maxMatches <= 0) return [];
  if (container instanceof Element && container.matches(READING_FIND_SKIP_SELECTOR)) return [];

  const ranges: Range[] = [];
  let runParts: string[] = [];
  let runNodes: Array<{ node: Text; start: number; end: number }> = [];
  let runLen = 0;

  const flushRun = () => {
    if (runLen > 0 && ranges.length < maxMatches) {
      const spans = findRawUtf16Matches(runParts.join(''), query, caseSensitive, maxMatches - ranges.length);
      let nodeIdx = 0;
      for (const span of spans) {
        while (nodeIdx < runNodes.length - 1 && runNodes[nodeIdx].end <= span.from) nodeIdx++;
        const startSeg = runNodes[nodeIdx];
        let endIdx = nodeIdx;
        while (endIdx < runNodes.length - 1 && runNodes[endIdx].end < span.to) endIdx++;
        const endSeg = runNodes[endIdx];
        const range = document.createRange();
        range.setStart(startSeg.node, Math.max(0, Math.min(startSeg.node.data.length, span.from - startSeg.start)));
        range.setEnd(endSeg.node, Math.max(0, Math.min(endSeg.node.data.length, span.to - endSeg.start)));
        ranges.push(range);
      }
    }
    runParts = [];
    runNodes = [];
    runLen = 0;
  };

  const walkChildren = (parent: Node) => {
    for (let child = parent.firstChild; child && ranges.length < maxMatches; child = child.nextSibling) walk(child);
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
    if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) { walkChildren(node); return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (el !== container && el.matches(READING_FIND_SKIP_SELECTOR)) return;
    const isBoundary = el !== container && FIND_BLOCK_BOUNDARY_TAGS.has(el.tagName);
    if (isBoundary) flushRun();
    if (el instanceof HTMLElement && el.shadowRoot) {
      flushRun();
      walkChildren(el.shadowRoot);
      flushRun();
    }
    walkChildren(el);
    if (isBoundary) flushRun();
  };

  walk(container);
  flushRun();
  return ranges;
}

function collectReadingFindMatches(
  articleEl: HTMLElement,
  query: string,
  caseSensitive: boolean,
  maxMatches = MAX_READING_FIND_MATCHES
): Range[] {
  if (!query || maxMatches <= 0) return [];
  const containers = articleEl.querySelectorAll<HTMLElement>('.beread-prose, .beread-html-block');
  if (containers.length === 0) return collectInlineRunRangesInElement(articleEl, query, caseSensitive, maxMatches);
  const results: Range[] = [];
  for (let i = 0; i < containers.length && results.length < maxMatches; i++) {
    results.push(...collectInlineRunRangesInElement(containers[i], query, caseSensitive, maxMatches - results.length));
  }
  return results;
}

const activeShadowFindStyles = new Set<HTMLStyleElement>();

function syncShadowFindHighlightStyles(ranges: readonly Range[]): void {
  const neededRoots = new Set<ShadowRoot>();
  if (typeof ShadowRoot !== 'undefined') {
    for (const r of ranges) {
      const root = r.startContainer.getRootNode?.();
      if (root instanceof ShadowRoot) neededRoots.add(root);
    }
  }
  activeShadowFindStyles.forEach((styleEl) => {
    const root = styleEl.getRootNode?.();
    if (!(root instanceof ShadowRoot) || !neededRoots.has(root)) {
      styleEl.remove();
      activeShadowFindStyles.delete(styleEl);
    } else {
      neededRoots.delete(root);
    }
  });
  neededRoots.forEach((shadowRoot) => {
    const existing = shadowRoot.querySelector<HTMLStyleElement>('style[data-beread-shadow-find="true"]');
    if (existing) { activeShadowFindStyles.add(existing); return; }
    const styleEl = document.createElement('style');
    styleEl.setAttribute('data-beread-shadow-find', 'true');
    styleEl.textContent = READING_FIND_HIGHLIGHT_CSS;
    shadowRoot.appendChild(styleEl);
    activeShadowFindStyles.add(styleEl);
  });
}

function clearShadowFindHighlightStyles(): void {
  activeShadowFindStyles.forEach((styleEl) => styleEl.remove());
  activeShadowFindStyles.clear();
}

interface CssHighlightRegistryLike { set(name: string, highlight: unknown): void; delete(name: string): boolean; }
type CssHighlightCtorLike = new (...ranges: Range[]) => unknown;

function getCssHighlightApi(): { registry: CssHighlightRegistryLike; HighlightCtor: CssHighlightCtorLike } | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return null;
  const registry = (CSS as unknown as { highlights?: CssHighlightRegistryLike }).highlights;
  const HighlightCtor = (globalThis as unknown as { Highlight?: CssHighlightCtorLike }).Highlight;
  if (!registry || typeof registry.set !== 'function' || typeof registry.delete !== 'function' || typeof HighlightCtor !== 'function') {
    return null;
  }
  return { registry, HighlightCtor };
}

function clearCssFindHighlights(): void {
  const api = getCssHighlightApi();
  if (api) {
    api.registry.delete('beread-find');
    api.registry.delete('beread-find-current');
  }
  clearShadowFindHighlightStyles();
}

const readingFlashTimers = new WeakMap<HTMLElement, number>();

function flashReadingTargetElement(el: HTMLElement, durationMs = 1500): void {
  const prevTimer = readingFlashTimers.get(el);
  if (prevTimer !== undefined) window.clearTimeout(prevTimer);
  el.classList.remove('beread-line-flash');
  void el.offsetWidth;
  el.classList.add('beread-line-flash');
  readingFlashTimers.set(
    el,
    window.setTimeout(() => {
      el.classList.remove('beread-line-flash');
      readingFlashTimers.delete(el);
    }, durationMs)
  );
}

function findElementByIdInArticle(articleEl: HTMLElement, id: string): HTMLElement | null {
  if (!id) return null;
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    const bySelector = articleEl.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    if (bySelector) return bySelector;
  }
  for (const el of articleEl.querySelectorAll<HTMLElement>('[id]')) {
    if (el.id === id) return el;
  }
  return null;
}

const HTML_ATTR_ESCAPE_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtmlAttr = (value: string): string => value.replace(/[&<>"]/g, (ch) => HTML_ATTR_ESCAPE_MAP[ch]);

function findElementByIdsInArticle(
  articleEl: HTMLElement,
  candidateIds: readonly string[],
  fillQueue?: ProseFillQueue
): HTMLElement | null {
  const uniqueIds = Array.from(new Set(candidateIds.filter(Boolean)));
  if (uniqueIds.length === 0) return null;

  for (const id of uniqueIds) {
    if (fillQueue && fillQueue.size > 0) fillQueue.writeContaining(`id="${escapeHtmlAttr(id)}"`);
    const found = findElementByIdInArticle(articleEl, id);
    if (found) return found;
  }
  if (fillQueue && fillQueue.size > 0) {
    fillQueue.writeAll();
    for (const id of uniqueIds) {
      const found = findElementByIdInArticle(articleEl, id);
      if (found) return found;
    }
  }
  return null;
}

function findHeadingBySlugInArticle(
  articleEl: HTMLElement,
  slug: string,
  fillQueue?: ProseFillQueue
): HTMLElement | null {
  const trimmed = slug.trim();
  if (!trimmed) return null;
  const normalized = slugifyHeading(trimmed);
  return findElementByIdsInArticle(articleEl, normalized && normalized !== trimmed ? [trimmed, normalized] : [trimmed], fillQueue);
}

const EMPTY_RENDERED_BATCHES: ReadonlyArray<ReadonlyArray<RenderedItem>> = [];
const LARGE_FIND_DEBOUNCE_THRESHOLD = 20000;
const LARGE_FIND_DEBOUNCE_MS = 120;
const NOOP = () => {};
const NOOP_STRING = (_value: string) => {};

type VaultStateWithPathRevisions = ReturnType<typeof useVaultStore.getState> & {
  fileRevisionByPath?: Record<string, number>;
};

const getFileRevisionForPath = (state: VaultStateWithPathRevisions, absolutePath: string): number =>
  state.fileRevisionByPath ? (state.fileRevisionByPath[absolutePath] ?? 0) : state.fileRevisionSeq;

interface ReadingDocumentBodyProps {
  itemBatches: ReadonlyArray<ReadonlyArray<RenderedItem>>;
  trailingRemoved: ActiveBlockDiffEntry[];
  footnotesHtml: string;
  isRenderComplete: boolean;
  activeFilePath: string;
  proseDocKey: string;
  fillQueue: ProseFillQueue;
  onProseHtmlApplied: (proseEl: HTMLElement, html: string) => void | (() => void);
  renderModifiedWrapper: (entry: ActiveBlockDiffEntry, body: React.ReactNode) => React.ReactNode;
  resolveAssetUrl: (rawSrc: string) => string;
  onCommitTextEdit: (patch: SurgicalPatchRequest, label: string) => void | Promise<void>;
  onAskAiForBlock: (slice: HtmlBlockSlice, focusedNodeText?: string | null) => void;
  onOpenShadowLink: (href: string) => void;
}

const ReadingDocumentBody = React.memo<ReadingDocumentBodyProps>(
  ({
    itemBatches,
    trailingRemoved,
    footnotesHtml,
    isRenderComplete,
    activeFilePath,
    proseDocKey,
    fillQueue,
    onProseHtmlApplied,
    renderModifiedWrapper,
    resolveAssetUrl,
    onCommitTextEdit,
    onAskAiForBlock,
    onOpenShadowLink,
  }) => {
    let followsParagraph = false;

    const renderProseChunkNode = (chunk: EmittedProseChunkBase): React.ReactNode => {
      const chunkClasses = [
        'beread-prose',
        'beread-prose-chunk',
        chunk.isFirstChunk ? 'is-first-chunk' : 'is-continuation',
        chunk.isLastChunk ? 'is-last-chunk' : '',
        followsParagraph ? 'follows-paragraph' : '',
      ]
        .filter(Boolean)
        .join(' ');
      followsParagraph = chunk.html.trimEnd().endsWith('</p>');
      return (
        <MemoizedProseHtml
          key={chunk.key}
          html={chunk.html}
          segStartLine={chunk.segStartLine}
          proseKey={chunk.proseKey}
          chunkKey={chunk.key}
          className={chunkClasses}
          estimatedHeightPx={chunk.estimatedHeightPx}
          docKey={proseDocKey}
          fillQueue={fillQueue}
          onHtmlApplied={onProseHtmlApplied}
        />
      );
    };

    const renderDocumentItem = (item: RenderedItem): React.ReactNode => {
      if (item.kind === 'prose-chunk') return renderProseChunkNode(item);
      if (item.kind === 'prose-split') {
        return (
          <React.Fragment key={item.key}>
            {item.parts.map((part) => {
              if (part.kind !== 'prose') followsParagraph = false;
              if (part.kind === 'removed') {
                return renderModifiedWrapper(part.diffEntry, <div className="beread-ai-removed-stub">已删除 1 段内容</div>);
              }
              if (part.kind === 'modified-prose') {
                return renderModifiedWrapper(
                  part.diffEntry,
                  <MemoizedProseHtml
                    html={part.html}
                    segStartLine={part.segStartLine}
                    proseKey={part.proseKey}
                    docKey={proseDocKey}
                    onHtmlApplied={onProseHtmlApplied}
                  />
                );
              }
              return renderProseChunkNode(part);
            })}
          </React.Fragment>
        );
      }

      followsParagraph = false;
      const fallbackHeight = estimateHtmlBlockHeight(item.slice.rawHtml);
      const htmlEl = (
        <LazyHtmlBlockElement
          key={item.key}
          fallback={
            <div
              className="beread-html-block"
              data-block-id={item.slice.blockId}
              style={{ minHeight: fallbackHeight }}
            />
          }
          filePath={activeFilePath}
          slice={item.slice}
          editable={false}
          resolveAssetUrl={resolveAssetUrl}
          onCommitTextEdit={onCommitTextEdit}
          onAskAiForBlock={onAskAiForBlock}
          onOpenLink={onOpenShadowLink}
        />
      );
      return item.matchingDiff ? renderModifiedWrapper(item.matchingDiff, htmlEl) : htmlEl;
    };

    const nodes: React.ReactNode[] = [];
    for (const batch of itemBatches) {
      for (const item of batch) nodes.push(renderDocumentItem(item));
    }

    return (
      <>
        {nodes}
        {isRenderComplete &&
          trailingRemoved.map((entry) =>
            renderModifiedWrapper(entry, <div className="beread-ai-removed-stub">已删除 1 段内容</div>)
          )}
        {footnotesHtml && (
          <MemoizedProseHtml key="doc-footnotes" html={footnotesHtml} docKey={proseDocKey} onHtmlApplied={onProseHtmlApplied} />
        )}
      </>
    );
  }
);
ReadingDocumentBody.displayName = 'ReadingDocumentBody';

const ReadingSurfaceInner: React.FC<ReadingSurfaceProps> = ({
  onOpenAiSidebar,
  beforeModeChangeRef,
  previewDebounceMs,
}) => {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const vaultTree = useVaultStore((s) => s.tree);
  const vaultTreeRef = useRef(vaultTree);
  vaultTreeRef.current = vaultTree;
  const activeFilePath = useVaultStore((s) => s.activePath);
  const activeFilePathRef = useRef<string | null>(activeFilePath);
  activeFilePathRef.current = activeFilePath;
  const isMountedRef = useRef(true);
  const debounceMs = previewDebounceMs && previewDebounceMs > 0 ? previewDebounceMs : 0;
  // In debounced split-preview mode, avoid subscribing directly to store content so
  // SourceEditor keystrokes do not re-render ReadingSurface until the debounce settles.
  const directContent = useVaultStore((s) => (debounceMs > 0 ? null : s.content));
  const [debouncedPreview, setDebouncedPreview] = useState<{ path: string | null; content: string }>(() => ({
    path: activeFilePath,
    content: useVaultStore.getState().content,
  }));

  useEffect(() => {
    if (debounceMs <= 0) return;
    let disposed = false;
    let timerId: number | null = null;
    const syncImmediate = (path: string | null, nextContent: string) => {
      if (timerId !== null) { window.clearTimeout(timerId); timerId = null; }
      if (disposed) return;
      setDebouncedPreview((prev) =>
        prev.path === path && prev.content === nextContent ? prev : { path, content: nextContent }
      );
    };
    const initial = useVaultStore.getState();
    syncImmediate(initial.activePath, initial.content);

    const unsubscribe = useVaultStore.subscribe((state, prevState) => {
      if (state.activePath !== prevState.activePath) {
        syncImmediate(state.activePath, state.content);
        return;
      }
      if (state.content === prevState.content) return;
      if (timerId !== null) window.clearTimeout(timerId);
      const targetPath = state.activePath;
      const targetContent = state.content;
      timerId = window.setTimeout(() => {
        timerId = null;
        if (disposed || activeFilePathRef.current !== targetPath) return;
        setDebouncedPreview((prev) =>
          prev.path === targetPath && prev.content === targetContent ? prev : { path: targetPath, content: targetContent }
        );
      }, debounceMs);
    });

    return () => {
      disposed = true;
      unsubscribe();
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [debounceMs, activeFilePath]);

  const renderContent =
    debounceMs > 0
      ? debouncedPreview.path === activeFilePath
        ? debouncedPreview.content
        : useVaultStore.getState().content
      : (directContent ?? '');
  const applyHtmlBlockPatch = useVaultStore((s) => s.applyHtmlBlockPatch);
  const selectFile = useVaultStore((s) => s.selectFile);
  const colorMode = useVaultStore((s) => s.colorMode);
  const pageWidth = useVaultStore((s) => s.pageWidth);
  const colorModeRef = useRef(colorMode);
  colorModeRef.current = colorMode;
  const openFolderPicker = useVaultStore((s) => s.openFolderPicker);
  const createNote = useVaultStore((s) => s.createNote);
  const pendingScrollTarget = useVaultStore((s) => s.pendingScrollTarget);
  const clearPendingScrollTarget = useVaultStore((s) => s.clearPendingScrollTarget);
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

  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const activeHeadingRafRef = useRef<number | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findActiveIndex, setFindActiveIndex] = useState(-1);
  const [findMatchCount, setFindMatchCount] = useState(0);
  const [findScrollSeq, setFindScrollSeq] = useState(0);
  const [findRangesVersion, setFindRangesVersion] = useState(0);
  const findMatchesRef = useRef<Range[]>([]);
  const findRangesQueryKeyRef = useRef('');
  const prevFindMatchCountRef = useRef(0);
  const lastAppliedFindScrollKeyRef = useRef('');
  const shouldForceScrollOnMatchesRef = useRef(false);

  const [toastState, setToastState] = useState<ToastState | null>(null);
  const [comparingDiffKeys, setComparingDiffKeys] = useState<Record<string, boolean>>({});

  const rawUid = useId();
  const spotlightOwnerId = useMemo(() => rawUid.replace(/[^a-zA-Z0-9_-]/g, ''), [rawUid]);
  const [spotlightTargets, setSpotlightTargets] = useState<SpotlightTarget[]>([]);
  const [spotlightBox, setSpotlightBox] = useState<SpotlightBox | null>(null);
  const [lockPulseSeq, setLockPulseSeq] = useState(0);
  const [isLassoDragging, setIsLassoDragging] = useState(false);
  const [isSpotlightSnapping, setIsSpotlightSnapping] = useState(false);
  const [edgeResizeEdge, setEdgeResizeEdge] = useState<'top' | 'bottom' | null>(null);
  const [edgeResizeCount, setEdgeResizeCount] = useState(0);
  const isEdgeResizing = edgeResizeEdge !== null;
  const [attachedQuote, setAttachedQuote] = useState<string>('');
  const [attachedQuoteRange, setAttachedQuoteRange] = useState<{ startLine?: number; endLine?: number } | null>(null);
  const [capsuleTop, setCapsuleTop] = useState<number>(24);
  const [quoteAnchorTop, setQuoteAnchorTop] = useState<number | null>(null);
  const [capsuleFocusSeq, setCapsuleFocusSeq] = useState(0);
  const [capsuleInputResetSeq, setCapsuleInputResetSeq] = useState(0);
  const [textSelPill, setTextSelPill] = useState<TextSelPillState | null>(null);
  const [isSpotlightAnimPaused, setIsSpotlightAnimPaused] = useState(false);

  const [fillQueue] = useState(() => new ProseFillQueue());
  const toastTimerRef = useRef<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const marginDotHandleRef = useRef<MarginDotHandle>(null);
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
  const selectionPillRafRef = useRef<number | null>(null);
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
  const latestHoverPosRef = useRef<{ clientX: number; clientY: number; target: EventTarget | null } | null>(null);
  const cursorMoveRafRef = useRef<number | null>(null);
  const cursorMoveLatestRef = useRef<{ clientX: number; clientY: number; target: EventTarget | null } | null>(null);
  const lastCursorTargetRef = useRef<EventTarget | null>(null);
  const lastCursorStaticDefaultRef = useRef(false);
  const lastCursorAppliedRef = useRef('');
  const lastCursorHitRectRef = useRef<{ left: number; right: number; top: number; bottom: number } | null>(null);
  const lastCursorPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastHoveredBlockElRef = useRef<HTMLElement | null>(null);
  const [scrollAnchor] = useState(() => new ScrollAnchor());
  const pendingAnchorRef = useRef<SavedAnchor | null>(null);
  const pendingModeAnchorRef = useRef<ModeSwitchViewportAnchor | null>(null);
  const lastProgrammaticScrollTopRef = useRef(-1);
  const wheelActiveUntilRef = useRef(0);
  const wheelSettleTimerRef = useRef<number | null>(null);
  const shownRef = useRef<{ path: string | null; content: string }>({ path: null, content: '' });
  const prevReusableChunksRef = useRef<{
    path: string | null;
    estimatedColumnWidthPx: number;
    bySliceKey: Map<string, ReusableSliceEntry>;
  }>({
    path: null,
    estimatedColumnWidthPx: 0,
    bySliceKey: new Map(),
  });
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const hljsObserverRef = useRef<IntersectionObserver | null>(null);
  const pendingObservePreElsRef = useRef<Set<HTMLElement>>(new Set());
  const mountedPreElsRef = useRef<Set<HTMLElement>>(new Set());
  const inFlightHljsElsRef = useRef<WeakSet<HTMLElement>>(new WeakSet());
  const richMediaObserverRef = useRef<IntersectionObserver | null>(null);
  const pendingObserveRichMediaElsRef = useRef<Set<HTMLElement>>(new Set());
  const mountedMediaElsRef = useRef<Set<HTMLElement>>(new Set());
  const mountedMermaidElsRef = useRef<Set<HTMLElement>>(new Set());
  const visibleMermaidElsRef = useRef<Set<HTMLElement>>(new Set());
  const headingObserverRef = useRef<IntersectionObserver | null>(null);
  const pendingObserveHeadingElsRef = useRef<Set<HTMLElement>>(new Set());
  const mountedHeadingElsRef = useRef<Set<HTMLElement>>(new Set());
  const mountedEmbedCardsRef = useRef<Set<HTMLElement>>(new Set());
  const mountedWikilinkElsRef = useRef<Set<HTMLAnchorElement>>(new Set());
  const observedHeadingsRef = useRef<HTMLElement[]>([]);
  const headingBandStateRef = useRef<Map<HTMLElement, 'above' | 'in' | 'below'>>(new Map());

  // Nested list & callout fold state per activePath (reset synchronously before child useLayoutEffect)
  const foldedListItemsRef = useRef<Set<string>>(new Set());
  const foldedCalloutsRef = useRef<Map<string, boolean>>(new Map());
  const lastFoldPathRef = useRef<string | null>(activeFilePath);
  if (lastFoldPathRef.current !== activeFilePath) {
    lastFoldPathRef.current = activeFilePath;
    foldedListItemsRef.current.clear();
    foldedCalloutsRef.current.clear();
  }

  const spotlightDomActiveRef = useRef(false);
  const spotlightHitIdsRef = useRef<Set<string>>(new Set());
  const spotlightHitIds = useMemo(() => new Set(spotlightTargets.map((t) => t.id)), [spotlightTargets]);
  spotlightHitIdsRef.current = spotlightHitIds;

  const cancelHoverMove = useCallback(() => {
    cancelRafRef(hoverMoveRafRef);
    latestHoverPosRef.current = null;
  }, []);

  const resetCursorSync = useCallback((clearElementCursor: boolean) => {
    cancelRafRef(cursorMoveRafRef);
    cursorMoveLatestRef.current = null;
    lastCursorTargetRef.current = null;
    lastCursorStaticDefaultRef.current = false;
    lastCursorHitRectRef.current = null;
    lastCursorPosRef.current = null;
    if (clearElementCursor) {
      lastCursorAppliedRef.current = '';
      if (articleRef.current?.style.cursor) articleRef.current.style.cursor = '';
    }
  }, []);

  const getEffectiveRichMediaColorMode = useCallback((): 'light' | 'dark' => {
    if (typeof document !== 'undefined') {
      const attr = document.documentElement.getAttribute('data-color-mode');
      if (attr === 'dark' || attr === 'light') return attr;
    }
    return colorModeRef.current === 'dark' ? 'dark' : 'light';
  }, []);

  const isWheelGestureActive = useCallback(() => {
    return performance.now() < wheelActiveUntilRef.current;
  }, []);

  const markWheelGestureActive = useCallback(() => {
    wheelActiveUntilRef.current = performance.now() + WHEEL_GESTURE_SETTLE_MS;
    clearTimerRef(wheelSettleTimerRef);
    wheelSettleTimerRef.current = window.setTimeout(() => {
      wheelSettleTimerRef.current = null;
      wheelActiveUntilRef.current = 0;
      if (!isMountedRef.current) return;
      const scrollEl = scrollContainerRef.current;
      const articleEl = articleRef.current;
      if (scrollEl && articleEl) {
        scrollAnchor.track(scrollEl, articleEl);
      }
    }, WHEEL_GESTURE_SETTLE_MS);
  }, [scrollAnchor]);

  const keepReadingPlace = useCallback(() => {
    if (isWheelGestureActive()) return;
    const scrollEl = scrollContainerRef.current;
    if (scrollEl && scrollAnchor.keep(scrollEl)) {
      lastProgrammaticScrollTopRef.current = scrollEl.scrollTop;
    }
  }, [isWheelGestureActive, scrollAnchor]);

  const keepReadingPlaceIfLive = useCallback(
    (el: HTMLElement, expectedPath: string | null, isDisposed?: () => boolean) => {
      if (
        isWheelGestureActive() ||
        !isMountedRef.current ||
        isDisposed?.() ||
        activeFilePathRef.current !== expectedPath ||
        !el.isConnected
      ) {
        return;
      }
      keepReadingPlace();
    },
    [isWheelGestureActive, keepReadingPlace]
  );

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
      if (writeIdx !== i) headings[writeIdx] = h;
      writeIdx++;
      if (firstConnectedId === null && h.id) firstConnectedId = h.id;
      const bandState = states.get(h);
      if (bandState === 'above' || bandState === 'in') currentId = h.id || currentId;
    }
    headings.length = writeIdx;

    const resolvedId = currentId ?? firstConnectedId;
    setActiveHeadingId((prev) => (prev === resolvedId ? prev : resolvedId));
  }, []);

  const registerObservedHeading = useCallback((observer: IntersectionObserver, el: HTMLElement) => {
    const list = observedHeadingsRef.current;
    const last = list[list.length - 1];
    if (!last || (last !== el && last.isConnected && (last.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)) {
      list.push(el);
      observer.observe(el);
      return;
    }
    if (last === el) return;

    // Prune disconnected entries and binary-search document insertion position
    let writeIdx = 0;
    let alreadyPresent = false;
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      if (!cur.isConnected) {
        observer.unobserve(cur);
        headingBandStateRef.current.delete(cur);
        continue;
      }
      if (cur === el) alreadyPresent = true;
      if (writeIdx !== i) list[writeIdx] = cur;
      writeIdx++;
    }
    list.length = writeIdx;
    if (alreadyPresent) return;

    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((list[mid].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, el);
    observer.observe(el);
  }, []);

  const triggerAsyncCodeHighlight = useCallback(
    (preEl: HTMLElement) => {
      if (!preEl.isConnected || !preEl.hasAttribute('data-hljs-lang') || inFlightHljsElsRef.current.has(preEl)) {
        return;
      }
      const expectedPath = activeFilePathRef.current;
      inFlightHljsElsRef.current.add(preEl);
      void highlightCodeBlockElementAsync(preEl)
        .then((mutated) => {
          if (mutated) keepReadingPlaceIfLive(preEl, expectedPath);
        })
        .finally(() => {
          inFlightHljsElsRef.current.delete(preEl);
        });
    },
    [keepReadingPlaceIfLive]
  );

  const observeProseCodeBlocks = useCallback(
    (codeBlocks: readonly HTMLElement[]) => {
      if (codeBlocks.length === 0) return;
      if (typeof IntersectionObserver === 'undefined') {
        for (const el of codeBlocks) triggerAsyncCodeHighlight(el);
        return;
      }
      const observer = hljsObserverRef.current;
      for (const el of codeBlocks) {
        if (inFlightHljsElsRef.current.has(el)) continue;
        if (observer) observer.observe(el);
        else pendingObservePreElsRef.current.add(el);
      }
    },
    [triggerAsyncCodeHighlight]
  );

  const observeProseRichMedia = useCallback(
    (proseEl: HTMLElement, mediaNodes: readonly HTMLElement[]) => {
      if (mediaNodes.length === 0) return;
      const effectiveMode = getEffectiveRichMediaColorMode();
      const observerNodes: HTMLElement[] = [];
      let hasPendingNodes = false;
      for (const el of mediaNodes) {
        const hydratedSync = tryHydrateRichMediaElementSync(el, effectiveMode);
        if (!hydratedSync) {
          hasPendingNodes = true;
          observerNodes.push(el);
        } else if (el.hasAttribute('data-mermaid-src')) {
          observerNodes.push(el);
        }
      }
      if (observerNodes.length === 0) return;
      if (typeof IntersectionObserver === 'undefined') {
        if (hasPendingNodes) {
          const expectedPath = activeFilePathRef.current;
          void hydrateRichMediaInContainer(proseEl, effectiveMode).then(() =>
            keepReadingPlaceIfLive(proseEl, expectedPath)
          );
        }
        return;
      }
      const observer = richMediaObserverRef.current;
      for (const el of observerNodes) {
        if (observer) observer.observe(el);
        else pendingObserveRichMediaElsRef.current.add(el);
      }
    },
    [getEffectiveRichMediaColorMode, keepReadingPlaceIfLive]
  );

  const observeProseHeadings = useCallback(
    (headings: readonly HTMLElement[]) => {
      if (debounceMs > 0 || typeof IntersectionObserver === 'undefined') return;
      const observer = headingObserverRef.current;
      if (headings.length === 0) {
        if (observer && observedHeadingsRef.current.length > 0) recomputeActiveHeadingFromObserverState();
        return;
      }
      for (const h of headings) {
        if (observer) registerObservedHeading(observer, h);
        else pendingObserveHeadingElsRef.current.add(h);
      }
    },
    [debounceMs, registerObservedHeading, recomputeActiveHeadingFromObserverState]
  );

  const resolveAssetUrl = useCallback(
    (rawSrc: string) => resolveLocalAssetUrl(rawSrc, activeFilePath ?? '', vaultPath),
    [activeFilePath, vaultPath]
  );

  const resolveWikilinkAsset = useCallback(
    (rawTarget: string) => resolveVaultWikilinkAsset(rawTarget, vaultTreeRef.current, activeFilePath ?? '', vaultPath),
    [activeFilePath, vaultPath]
  );

  const isNoteResolved = useCallback(
    (rawTarget: string): boolean => isVaultNoteResolved(rawTarget, vaultTreeRef.current, activeFilePath ?? '', vaultPath),
    [activeFilePath, vaultPath]
  );

  const wikilinkScope = getVaultNoteSignature(vaultTree);
  const wikilinkScopeRef = useRef(wikilinkScope);
  wikilinkScopeRef.current = wikilinkScope;
  const proseDocKey = `${activeFilePath ?? ''}\0${vaultPath}`;

  const embedContentCacheRef = useRef<Map<string, Promise<string | null>>>(new Map());
  const prevEmbedVaultPathRef = useRef(vaultPath);
  if (prevEmbedVaultPathRef.current !== vaultPath) {
    prevEmbedVaultPathRef.current = vaultPath;
    embedContentCacheRef.current = new Map();
    clearNoteEmbedContentCache();
  }

  const hydrateEmbedCards = useCallback(
    (cards: readonly HTMLElement[], onlyTargetPaths?: ReadonlySet<string>): (() => void) => {
      if (cards.length === 0) return NOOP;

      let cancelled = false;
      const expectedPath = activeFilePath;
      const cardTableDisposers = new Map<HTMLElement, Array<() => void>>();

      const isStale = (cardEl: HTMLElement, bodyEl: HTMLElement) =>
        cancelled || !isMountedRef.current || activeFilePathRef.current !== expectedPath || !cardEl.isConnected || !bodyEl.isConnected;

      const clearCardTables = (cardEl: HTMLElement) => {
        const prev = cardTableDisposers.get(cardEl);
        if (!prev) return;
        for (const dispose of prev) dispose();
        cardTableDisposers.delete(cardEl);
      };

      const renderMissingState = (cardEl: HTMLElement, bodyEl: HTMLElement, message: string) => {
        if (isStale(cardEl, bodyEl)) return;
        clearCardTables(cardEl);
        cardEl.classList.add('is-missing');
        cardEl.removeAttribute('data-embed-truncated');
        const missingEl = document.createElement('div');
        missingEl.className = 'beread-embed-missing';
        missingEl.textContent = message;
        bodyEl.replaceChildren(missingEl);
        if (cardEl.isConnected) keepReadingPlace();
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
        if (isStale(cardEl, bodyEl)) return;
        if (rawContent === null) {
          renderMissingState(cardEl, bodyEl, targetLabel ? `未找到笔记「${targetLabel}」` : '无法加载目标笔记');
          return;
        }
        cardEl.setAttribute('data-embed-resolved-path', targetPath);

        const extracted = extractEmbedMarkdownExcerpt(rawContent, heading);
        if (extracted.missingHeading) {
          renderMissingState(cardEl, bodyEl, `未找到章节「#${heading}」`);
          return;
        }

        const flattened = flattenNestedNoteEmbeds(expandFull ? extracted.fullMarkdown : extracted.markdown);
        if (!flattened.trim()) {
          clearCardTables(cardEl);
          cardEl.classList.remove('is-missing');
          cardEl.removeAttribute('data-embed-truncated');
          bodyEl.innerHTML = '';
          if (cardEl.isConnected) keepReadingPlace();
          return;
        }

        const currentTree = vaultTreeRef.current;
        const renderedHtml = renderMarkdownProse(flattened, {
          resolveAssetUrl: (rawSrc: string) => resolveLocalAssetUrl(rawSrc, targetPath, vaultPath),
          resolveWikilinkAsset: (rawTarget: string) => resolveVaultWikilinkAsset(rawTarget, currentTree, targetPath, vaultPath),
          isNoteResolved: (rawTarget: string) => isVaultNoteResolved(rawTarget, currentTree, targetPath, vaultPath),
          stripFrontmatter: true,
          deferCodeHighlight: false,
        });
        if (isStale(cardEl, bodyEl)) return;

        clearCardTables(cardEl);
        cardEl.classList.remove('is-missing');
        cardEl.setAttribute('data-embed-truncated', extracted.truncated && !expandFull ? 'true' : 'false');
        bodyEl.innerHTML = renderedHtml;

        if (extracted.truncated) {
          const footerEl = document.createElement('div');
          footerEl.className = 'beread-embed-truncation';
          const hintEl = document.createElement('span');
          hintEl.className = 'beread-embed-truncation-hint';
          hintEl.textContent = expandFull ? '正在展示完整嵌入内容' : '内容较长，已折叠后续段落';
          const toggleBtn = document.createElement('button');
          toggleBtn.type = 'button';
          toggleBtn.className = 'beread-embed-expand-btn';
          toggleBtn.textContent = expandFull ? '收起预览' : '展开完整内容';
          toggleBtn.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const nextExpanded = !expandFull;
            cardEl.setAttribute('data-embed-expanded', String(nextExpanded));
            renderResolvedContent(cardEl, bodyEl, targetPath, targetLabel, heading, rawContent, nextExpanded);
          });
          footerEl.append(hintEl, toggleBtn);
          bodyEl.appendChild(footerEl);
        }

        if (renderedHtml.includes('beread-table-frame')) {
          const disposers = Array.from(bodyEl.querySelectorAll<HTMLElement>('.beread-table-frame'), (f) => attachSmartTableFrame(f));
          if (disposers.length > 0) cardTableDisposers.set(cardEl, disposers);
        }
        if (cardEl.isConnected) keepReadingPlace();
      };

      const storeState = useVaultStore.getState() as VaultStateWithPathRevisions;
      const currentTree = vaultTreeRef.current;
      for (const cardEl of cards) {
        if (!cardEl.isConnected || cardEl.parentElement?.closest('.beread-embed-card')) continue;
        const bodyEl =
          cardEl.querySelector<HTMLElement>(':scope > .beread-embed-body') ??
          cardEl.querySelector<HTMLElement>('.beread-embed-body');
        if (!bodyEl) continue;

        const target = (cardEl.getAttribute('data-embed-target') ?? '').trim();
        const heading = (cardEl.getAttribute('data-embed-heading') ?? '').trim();
        const resolved = resolveWikilinkTarget(target, heading, currentTree, activeFilePath ?? '', vaultPath);

        if (!resolved.exists || !resolved.path) {
          if (onlyTargetPaths) continue;
          cardEl.removeAttribute('data-embed-resolved-path');
          delete cardEl.dataset.embedRev;
          renderMissingState(cardEl, bodyEl, target ? `未找到笔记「${target}」` : '未找到目标笔记');
          continue;
        }

        const targetPath = resolved.path;
        if (onlyTargetPaths && !onlyTargetPaths.has(targetPath)) continue;
        const targetRev = getFileRevisionForPath(storeState, targetPath);
        cardEl.setAttribute('data-embed-resolved-path', targetPath);
        cardEl.dataset.embedRev = String(targetRev);

        if (targetPath === activeFilePath) {
          renderResolvedContent(cardEl, bodyEl, targetPath, target, heading, storeState.content);
          continue;
        }
        const openBgTab = storeState.tabDocs[targetPath];
        if (openBgTab?.loaded) {
          renderResolvedContent(cardEl, bodyEl, targetPath, target, heading, openBgTab.content);
          continue;
        }

        const cachedContent = getCachedNoteEmbedContent(targetPath, targetRev);
        if (cachedContent !== undefined) {
          renderResolvedContent(cardEl, bodyEl, targetPath, target, heading, cachedContent);
          continue;
        }

        const cache = embedContentCacheRef.current;
        const cacheKey = `${targetPath}\0${targetRev}`;
        let loadPromise = cache.get(cacheKey);
        if (!loadPromise) {
          loadPromise = readDocument(targetPath)
            .then((doc) => {
              setCachedNoteEmbedContent(targetPath, doc.content, targetRev);
              return doc.content;
            })
            .catch(() => null);
          cache.set(cacheKey, loadPromise);
        }
        void loadPromise.then((rawContent) => renderResolvedContent(cardEl, bodyEl, targetPath, target, heading, rawContent));
      }

      return () => {
        cancelled = true;
        cardTableDisposers.forEach((disposers) => { for (const d of disposers) d(); });
        cardTableDisposers.clear();
      };
    },
    [activeFilePath, vaultPath, keepReadingPlace]
  );

  // Refresh ONLY mounted note embed cards whose target file's revision actually changed.
  useEffect(() => {
    let activeDispose: (() => void) | null = null;
    const unsubscribe = useVaultStore.subscribe((rawState, rawPrevState) => {
      const state = rawState as VaultStateWithPathRevisions;
      const prevState = rawPrevState as VaultStateWithPathRevisions;
      const mountedCards = mountedEmbedCardsRef.current;
      if (mountedCards.size === 0) return;

      const nextByPath = state.fileRevisionByPath;
      const prevByPath = prevState.fileRevisionByPath;
      if (nextByPath) {
        if (nextByPath === prevByPath) return;
        const affectedPaths = new Set<string>();
        const cardsToUpdate: HTMLElement[] = [];
        forEachLiveEl(mountedCards, (cardEl) => {
          const resolvedPath = cardEl.getAttribute('data-embed-resolved-path');
          if (!resolvedPath) return;
          const nextRev = nextByPath[resolvedPath] ?? 0;
          const prevRev = prevByPath?.[resolvedPath] ?? Number(cardEl.dataset.embedRev ?? '0');
          if (nextRev !== prevRev) {
            affectedPaths.add(resolvedPath);
            cardsToUpdate.push(cardEl);
          }
        });
        if (cardsToUpdate.length === 0) return;
        const cache = embedContentCacheRef.current;
        affectedPaths.forEach((p) => {
          const prefix = `${p}\0`;
          for (const key of Array.from(cache.keys())) {
            if (key.startsWith(prefix)) cache.delete(key);
          }
        });
        activeDispose?.();
        activeDispose = hydrateEmbedCards(cardsToUpdate, affectedPaths);
        return;
      }

      if (state.fileRevisionSeq === prevState.fileRevisionSeq) return;
      embedContentCacheRef.current = new Map();
      clearNoteEmbedContentCache();
      const liveCards: HTMLElement[] = [];
      forEachLiveEl(mountedCards, (cardEl) => liveCards.push(cardEl));
      if (liveCards.length === 0) return;
      activeDispose?.();
      activeDispose = hydrateEmbedCards(liveCards);
    });

    return () => {
      unsubscribe();
      activeDispose?.();
      activeDispose = null;
    };
  }, [hydrateEmbedCards]);

  // Update wikilink resolved/unresolved classes and affected embed cards in place when note paths change.
  const prevNoteSigRef = useRef(wikilinkScope);
  useEffect(() => {
    if (prevNoteSigRef.current === wikilinkScope) return;
    prevNoteSigRef.current = wikilinkScope;
    const tree = vaultTreeRef.current;

    forEachLiveEl(mountedWikilinkElsRef.current, (link) => {
      const target = (link.getAttribute('data-wikilink-target') ?? '').trim();
      if (target) {
        link.classList.toggle('is-unresolved', !isVaultNoteResolved(target, tree, activeFilePath ?? '', vaultPath));
      }
    });

    if (mountedEmbedCardsRef.current.size > 0) {
      const changedCards: HTMLElement[] = [];
      forEachLiveEl(mountedEmbedCardsRef.current, (cardEl) => {
        const target = (cardEl.getAttribute('data-embed-target') ?? '').trim();
        const heading = (cardEl.getAttribute('data-embed-heading') ?? '').trim();
        const resolved = resolveWikilinkTarget(target, heading, tree, activeFilePath ?? '', vaultPath);
        const prevResolvedPath = cardEl.getAttribute('data-embed-resolved-path') ?? '';
        const nextResolvedPath = resolved.exists && resolved.path ? resolved.path : '';
        if (prevResolvedPath !== nextResolvedPath) {
          changedCards.push(cardEl);
        } else if (nextResolvedPath) {
          for (const link of cardEl.querySelectorAll<HTMLAnchorElement>('.beread-embed-body a.beread-wikilink[data-wikilink-target]')) {
            const linkTarget = (link.getAttribute('data-wikilink-target') ?? '').trim();
            if (linkTarget) {
              link.classList.toggle('is-unresolved', !isVaultNoteResolved(linkTarget, tree, nextResolvedPath, vaultPath));
            }
          }
        }
      });
      if (changedCards.length > 0) return hydrateEmbedCards(changedCards);
    }
  }, [wikilinkScope, activeFilePath, vaultPath, hydrateEmbedCards]);

  // Every top-level table fills the column, so one measurement serves them all.
  // Measuring each of them reflows the note once per table.
  const columnTableWidthRef = useRef(0);
  const hasArticle = activeFilePath !== null;
  useLayoutEffect(() => {
    const articleEl = articleRef.current;
    if (!articleEl || typeof ResizeObserver === 'undefined') return;
    let lastWidth: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const { width } = entries[entries.length - 1].contentRect;
      if (lastWidth !== null && width !== lastWidth) {
        columnTableWidthRef.current = 0;
        const scrollEl = scrollContainerRef.current;
        if (scrollEl) {
          scrollAnchor.revealNearAbove(scrollEl, articleEl, fillQueue);
        }
      }
      lastWidth = width;
      keepReadingPlace();
    });
    observer.observe(articleEl);
    return () => {
      observer.disconnect();
      columnTableWidthRef.current = 0;
    };
  }, [hasArticle, keepReadingPlace, scrollAnchor, fillQueue]);

  const handleProseHtmlApplied = useCallback(
    (proseEl: HTMLElement, appliedHtml: string) => {
      const mayHaveHljs = appliedHtml.includes('data-hljs-lang');
      const mayHaveMath = appliedHtml.includes('data-math-src');
      const mayHaveMermaid = appliedHtml.includes('data-mermaid-src');
      const mayHaveHeadings = debounceMs === 0 && /<h[1-6]\b/i.test(appliedHtml);
      const mayHaveTables = appliedHtml.includes('beread-table-frame');
      const mayHaveEmbeds = appliedHtml.includes('beread-embed-card');
      const mayHaveWikilinks = appliedHtml.includes('beread-wikilink');

      const codeBlocks: HTMLElement[] = [];
      const mediaNodes: HTMLElement[] = [];
      const mermaidNodes: HTMLElement[] = [];
      const headings: HTMLElement[] = [];
      const tableFrames: HTMLElement[] = [];
      const embedCards: HTMLElement[] = [];
      const wikilinks: HTMLAnchorElement[] = [];

      const selectorParts: string[] = [];
      if (mayHaveHljs) selectorParts.push('pre[data-hljs-lang]');
      if (mayHaveMath) selectorParts.push('.beread-math-pending[data-math-src]');
      if (mayHaveMermaid) selectorParts.push('.beread-mermaid-block[data-mermaid-src]');
      if (mayHaveHeadings) selectorParts.push('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]');
      if (mayHaveTables) selectorParts.push('.beread-table-frame');
      if (mayHaveEmbeds) selectorParts.push('.beread-embed-card');
      if (mayHaveWikilinks) selectorParts.push('a.beread-wikilink[data-wikilink-target]');

      if (selectorParts.length > 0) {
        for (const el of proseEl.querySelectorAll<HTMLElement>(selectorParts.join(', '))) {
          const tag = el.tagName;
          if (mayHaveHljs && tag === 'PRE' && el.hasAttribute('data-hljs-lang')) {
            codeBlocks.push(el);
            mountedPreElsRef.current.add(el);
          }
          if (mayHaveMath && el.hasAttribute('data-math-src') && el.classList.contains('beread-math-pending')) {
            mediaNodes.push(el);
            mountedMediaElsRef.current.add(el);
          }
          if (mayHaveMermaid && el.hasAttribute('data-mermaid-src') && el.classList.contains('beread-mermaid-block')) {
            mermaidNodes.push(el);
            mountedMermaidElsRef.current.add(el);
            mountedMediaElsRef.current.add(el);
            if (el.classList.contains('beread-mermaid-pending')) mediaNodes.push(el);
          }
          if (mayHaveHeadings && isHeadingTagName(tag) && el.id) {
            headings.push(el);
            mountedHeadingElsRef.current.add(el);
          }
          if (mayHaveTables && el.classList.contains('beread-table-frame')) tableFrames.push(el);
          if (mayHaveEmbeds && el.classList.contains('beread-embed-card')) {
            embedCards.push(el);
            mountedEmbedCardsRef.current.add(el);
          }
          if (mayHaveWikilinks && tag === 'A' && el.classList.contains('beread-wikilink') && el.hasAttribute('data-wikilink-target')) {
            wikilinks.push(el as HTMLAnchorElement);
            mountedWikilinkElsRef.current.add(el as HTMLAnchorElement);
          }
        }
      }

      if (codeBlocks.length > 0) observeProseCodeBlocks(codeBlocks);
      if (mediaNodes.length > 0) observeProseRichMedia(proseEl, mediaNodes);
      if (debounceMs === 0) observeProseHeadings(headings);

      restoreFoldsInProse(proseEl, articleRef.current, foldedListItemsRef.current, foldedCalloutsRef.current, appliedHtml);

      const isChunk = proseEl.classList.contains('beread-prose-chunk');
      const tableDisposers = tableFrames.map((frameEl) => {
        const fillsColumn = isChunk && frameEl.parentElement === proseEl;
        if (fillsColumn && columnTableWidthRef.current === 0) columnTableWidthRef.current = frameEl.clientWidth;
        return attachSmartTableFrame(frameEl, fillsColumn ? { initialWidth: columnTableWidthRef.current } : undefined);
      });

      const disposeEmbeds = embedCards.length > 0 ? hydrateEmbedCards(embedCards) : null;

      const hitIds = spotlightHitIdsRef.current;
      if (hitIds.size > 0) {
        spotlightDomActiveRef.current = true;
        const articleElForSync = articleRef.current;
        const trackedState = articleElForSync ? spotlightDomStateByArticle.get(articleElForSync) : undefined;
        const proseKey = proseEl.dataset.proseKey ?? '';
        let chunkHasHit = false;
        for (let i = 0; i < proseEl.children.length; i++) {
          const child = proseEl.children[i];
          if (!(child instanceof HTMLElement)) continue;
          const bkStart = child.getAttribute('data-bk-start');
          const bkEnd = child.getAttribute('data-bk-end');
          if (bkStart === null || bkEnd === null) continue;
          if (hitIds.has(`prose:${proseKey}:${bkStart}:${bkEnd}`)) {
            child.setAttribute('data-spotlight-hit', 'true');
            chunkHasHit = true;
            trackedState?.hitEls.add(child);
          } else {
            child.removeAttribute('data-spotlight-hit');
            trackedState?.hitEls.delete(child);
          }
        }
        if (isChunk) {
          proseEl.classList.toggle('has-spotlight-hit', chunkHasHit);
          if (trackedState) {
            if (chunkHasHit) trackedState.hitChunks.add(proseEl);
            else trackedState.hitChunks.delete(proseEl);
          }
        }
        if (!isEdgeResizingRef.current && !isLassoDraggingRef.current && articleElForSync) {
          const union = measureSpotlightUnionBox(articleElForSync);
          setSpotlightBox((prev) => (sameSpotlightBox(prev, union) ? prev : union));
          if (union && capsuleOpenRef.current) {
            const nextTop = Math.max(12, Math.round(union.top + union.height + 16));
            setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
          }
        }
      }

      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        deleteAllFromSet(mountedPreElsRef.current, codeBlocks);
        deleteAllFromSet(mountedMediaElsRef.current, mediaNodes);
        deleteAllFromSet(mountedMermaidElsRef.current, mermaidNodes);
        deleteAllFromSet(mountedMediaElsRef.current, mermaidNodes);
        deleteAllFromSet(visibleMermaidElsRef.current, mermaidNodes);
        deleteAllFromSet(mountedHeadingElsRef.current, headings);
        deleteAllFromSet(mountedEmbedCardsRef.current, embedCards);
        deleteAllFromSet(mountedWikilinkElsRef.current, wikilinks);
        disposeEmbeds?.();
        for (const dispose of tableDisposers) dispose();
        tableDisposers.length = 0;
      };
    },
    [debounceMs, observeProseCodeBlocks, observeProseRichMedia, observeProseHeadings, hydrateEmbedCards]
  );

  // Lazily syntax-highlight fenced code blocks as they approach the reading viewport.
  useEffect(() => {
    if (!activeFilePath) { pendingObservePreElsRef.current.clear(); return; }
    if (typeof IntersectionObserver === 'undefined') {
      pendingObservePreElsRef.current.forEach((preEl) => triggerAsyncCodeHighlight(preEl));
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
        if (preEl.isConnected && preEl.hasAttribute('data-hljs-lang') && !inFlightHljsElsRef.current.has(preEl)) {
          triggerAsyncCodeHighlight(preEl);
        }
        if (performance.now() - sliceStart >= HLJS_SLICE_BUDGET_MS) break;
      }
      if (queueHead < queue.length) {
        if (queueHead > 64) { queue.splice(0, queueHead); queueHead = 0; }
        rafId = window.requestAnimationFrame(flushHighlightQueue);
      } else {
        queue.length = 0;
        queueHead = 0;
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed) return;
        let added = false;
        for (const entry of entries) {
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
        if (added && !disposed && rafId === null) rafId = window.requestAnimationFrame(flushHighlightQueue);
      },
      { root: scrollContainerRef.current, rootMargin: '1000px 0px' }
    );

    hljsObserverRef.current = observer;
    forEachLiveEl(mountedPreElsRef.current, (preEl) => {
      if (!inFlightHljsElsRef.current.has(preEl)) observer.observe(preEl);
    });
    pendingObservePreElsRef.current.forEach((preEl) => {
      if (preEl.isConnected && !inFlightHljsElsRef.current.has(preEl)) observer.observe(preEl);
    });
    pendingObservePreElsRef.current.clear();

    return () => {
      disposed = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      queue.length = 0;
      queuedSet.clear();
      observer.disconnect();
      if (hljsObserverRef.current === observer) hljsObserverRef.current = null;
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

    let disposed = false;
    const isDisposed = () => disposed;
    const hydrateAndKeep = (el: HTMLElement, mode: 'light' | 'dark') => {
      if (tryHydrateRichMediaElementSync(el, mode)) {
        keepReadingPlaceIfLive(el, activeFilePath, isDisposed);
        return;
      }
      void hydrateRichMediaElement(el, mode).then(() => keepReadingPlaceIfLive(el, activeFilePath, isDisposed));
    };

    if (typeof IntersectionObserver === 'undefined') {
      const effectiveMode = getEffectiveRichMediaColorMode();
      pendingObserveRichMediaElsRef.current.forEach((el) => { if (el.isConnected) hydrateAndKeep(el, effectiveMode); });
      pendingObserveRichMediaElsRef.current.clear();
      return () => { disposed = true; };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed || activeFilePathRef.current !== activeFilePath) return;
        const effectiveMode = getEffectiveRichMediaColorMode();
        for (const entry of entries) {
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
              if (target.classList.contains('beread-mermaid-pending') || target.hasAttribute('data-mermaid-stale') || needsThemeUpdate) {
                if (tryHydrateRichMediaElementSync(target, effectiveMode)) {
                  keepReadingPlaceIfLive(target, activeFilePath, isDisposed);
                } else {
                  target.removeAttribute('data-mermaid-stale');
                  target.classList.add('beread-mermaid-pending');
                  hydrateAndKeep(target, effectiveMode);
                }
              }
            } else {
              visibleMermaidElsRef.current.delete(target);
            }
            continue;
          }
          if (entry.isIntersecting && target.hasAttribute('data-math-src')) {
            observer.unobserve(target);
            if (target.classList.contains('beread-math-pending')) hydrateAndKeep(target, effectiveMode);
          }
        }
      },
      { root: scrollContainerRef.current, rootMargin: '800px 0px' }
    );

    richMediaObserverRef.current = observer;
    forEachLiveEl(mountedMediaElsRef.current, (el) => observer.observe(el));
    pendingObserveRichMediaElsRef.current.forEach((el) => { if (el.isConnected) observer.observe(el); });
    pendingObserveRichMediaElsRef.current.clear();

    return () => {
      disposed = true;
      observer.disconnect();
      if (richMediaObserverRef.current === observer) richMediaObserverRef.current = null;
      pendingObserveRichMediaElsRef.current.clear();
      visibleMermaidElsRef.current.clear();
    };
  }, [activeFilePath, getEffectiveRichMediaColorMode, keepReadingPlaceIfLive]);

  // Re-theme visible rendered or in-flight Mermaid diagrams when colorMode or `<html data-color-mode>` flips.
  useEffect(() => {
    let disposed = false;
    const isDisposed = () => disposed;
    resetElementComputedStyleCache();
    const handleResizeOrZoom = () => resetElementComputedStyleCache();
    window.addEventListener('resize', handleResizeOrZoom);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', handleResizeOrZoom);

    const applyMermaidTheme = () => {
      resetElementComputedStyleCache();
      if (disposed || !activeFilePath || activeFilePathRef.current !== activeFilePath) return;
      const articleEl = articleRef.current;
      if (!articleEl) return;

      const mermaidEls: HTMLElement[] = [];
      forEachLiveEl(mountedMermaidElsRef.current, (el) => mermaidEls.push(el));
      if (mermaidEls.length === 0) return;

      const effectiveColorMode = getEffectiveRichMediaColorMode();
      const hasObserver = typeof IntersectionObserver !== 'undefined';
      let needsBatchHydrate = false;

      for (const el of mermaidEls) {
        const upToDate =
          el.classList.contains('beread-mermaid-rendered') &&
          !el.classList.contains('beread-mermaid-pending') &&
          el.getAttribute('data-mermaid-theme') === effectiveColorMode;
        if (upToDate) { el.removeAttribute('data-mermaid-stale'); continue; }
        if (!hasObserver) {
          if (tryHydrateRichMediaElementSync(el, effectiveColorMode)) {
            keepReadingPlaceIfLive(el, activeFilePath, isDisposed);
            continue;
          }
          el.removeAttribute('data-mermaid-stale');
          el.classList.add('beread-mermaid-pending');
          needsBatchHydrate = true;
        } else if (visibleMermaidElsRef.current.has(el)) {
          if (tryHydrateRichMediaElementSync(el, effectiveColorMode)) {
            keepReadingPlaceIfLive(el, activeFilePath, isDisposed);
            continue;
          }
          el.removeAttribute('data-mermaid-stale');
          el.classList.add('beread-mermaid-pending');
          void hydrateRichMediaElement(el, effectiveColorMode).then(() =>
            keepReadingPlaceIfLive(el, activeFilePath, isDisposed)
          );
        } else if (el.classList.contains('beread-mermaid-rendered') || el.classList.contains('beread-mermaid-pending')) {
          el.setAttribute('data-mermaid-stale', 'true');
          richMediaObserverRef.current?.observe(el);
        }
      }
      if (needsBatchHydrate) {
        void hydrateRichMediaInContainer(articleEl, effectiveColorMode).then(() =>
          keepReadingPlaceIfLive(articleEl, activeFilePath, isDisposed)
        );
      }
    };

    applyMermaidTheme();

    let themeObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
      themeObserver = new MutationObserver(applyMermaidTheme);
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-color-mode', 'data-theme', 'data-page-width'],
      });
    }

    return () => {
      disposed = true;
      window.removeEventListener('resize', handleResizeOrZoom);
      vv?.removeEventListener('resize', handleResizeOrZoom);
      themeObserver?.disconnect();
    };
  }, [activeFilePath, colorMode, getEffectiveRichMediaColorMode, keepReadingPlaceIfLive]);

  // Track active TOC heading via IntersectionObserver without calling getBoundingClientRect on offscreen chunks.
  useEffect(() => {
    if (debounceMs > 0 || !activeFilePath) {
      pendingObserveHeadingElsRef.current.clear();
      observedHeadingsRef.current = [];
      headingBandStateRef.current.clear();
      setActiveHeadingId((prev) => (prev === null ? prev : null));
      return;
    }
    if (typeof IntersectionObserver === 'undefined') return;

    observedHeadingsRef.current = [];
    headingBandStateRef.current.clear();

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const target = entry.target;
          if (!(target instanceof HTMLElement)) continue;
          if (!target.isConnected) {
            observer.unobserve(target);
            headingBandStateRef.current.delete(target);
            continue;
          }
          headingBandStateRef.current.set(
            target,
            entry.isIntersecting ? 'in' : entry.boundingClientRect.top <= (entry.rootBounds?.top ?? 0) ? 'above' : 'below'
          );
        }
        recomputeActiveHeadingFromObserverState();
      },
      { root: scrollContainerRef.current, rootMargin: '0px 0px -80% 0px', threshold: 0 }
    );

    headingObserverRef.current = observer;
    forEachLiveEl(mountedHeadingElsRef.current, (h) => registerObservedHeading(observer, h));
    pendingObserveHeadingElsRef.current.forEach((h) => { if (h.isConnected) registerObservedHeading(observer, h); });
    pendingObserveHeadingElsRef.current.clear();
    if (observedHeadingsRef.current.length === 0) setActiveHeadingId((prev) => (prev === null ? prev : null));

    return () => {
      observer.disconnect();
      if (headingObserverRef.current === observer) headingObserverRef.current = null;
      pendingObserveHeadingElsRef.current.clear();
      observedHeadingsRef.current = [];
      headingBandStateRef.current.clear();
    };
  }, [activeFilePath, debounceMs, registerObservedHeading, recomputeActiveHeadingFromObserverState]);

  const showToast = useCallback((message: string, tone: 'info' | 'error' = 'info') => {
    setToastState({ message, tone });
    clearTimerRef(toastTimerRef);
    toastTimerRef.current = window.setTimeout(
      () => {
        toastTimerRef.current = null;
        if (isMountedRef.current) setToastState(null);
      },
      tone === 'error' ? 4500 : 2400
    );
  }, []);

  useEffect(() => {
    if (lastEditStatus) {
      showToast(lastEditStatus, isErrorStatusMessage(lastEditStatus) ? 'error' : 'info');
    }
  }, [lastEditStatus, statusMessageSeq, showToast]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearTimerRef(toastTimerRef);
      clearTimerRef(marqueeSnapTimerRef);
      clearTimerRef(spotlightSnapTimerRef);
      clearTimerRef(wheelSettleTimerRef);
      wheelActiveUntilRef.current = 0;
      cancelRafRef(selectionPillRafRef);
      cancelRafRef(activeHeadingRafRef);
      cancelHoverMove();
      resetCursorSync(false);
      lassoCleanupRef.current?.();
      edgeResizeCleanupRef.current?.();
      syncGlobalSpotlightDataset(spotlightOwnerId, null);
    };
  }, [spotlightOwnerId, cancelHoverMove, resetCursorSync]);

  const assetScope = useMemo(() => {
    const path = activeFilePath ?? '';
    if (path.startsWith('demo://')) return `${vaultPath ?? ''}\0demo://`;
    const lastSlash = path.lastIndexOf('/');
    return `${vaultPath ?? ''}\0${lastSlash > 0 ? path.slice(0, lastSlash) : path}`;
  }, [activeFilePath, vaultPath]);

  const segments = useMemo(
    () => getCachedByContent(documentSegmentsCache, activeFilePath, renderContent, () => segmentMarkdownDocument(renderContent)),
    [activeFilePath, renderContent]
  );

  // Lazily compute UTF-8 line byte spans for the rendered snapshot (AI diffs, renderPlan).
  const getRenderLineByteIndex = useMemo(() => {
    let localCached: LineByteIndex | null = null;
    return (): LineByteIndex => {
      if (localCached) return localCached;
      localCached = getCachedByContent(documentLineByteIndexCache, activeFilePath, renderContent, () =>
        computeLineByteSpans(renderContent)
      );
      return localCached;
    };
  }, [activeFilePath, renderContent]);

  // Always compute byte spans against the latest live store content for edits, saves, and Ask AI.
  const getLiveLineByteIndex = useCallback((): LineByteIndex => {
    const { activePath: livePath, content: liveContent } = useVaultStore.getState();
    return getCachedByContent(documentLineByteIndexCache, livePath, liveContent, () => computeLineByteSpans(liveContent));
  }, []);

  // Pick the latest turn's block diffs that match the active document and still align with its bytes.
  const activeFileDiffs = useMemo<ActiveBlockDiffEntry[]>(() => {
    if (!activeFilePath) return [];
    const entries = Object.entries(turnDiffsByTurnId);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [turnId, fileDiffs] = entries[i];
      const matched = fileDiffs.find((fd) => matchesDiffPath(fd.path, fd.relPath, activeFilePath, vaultPath ?? ''));
      if (!matched?.diffs.length) continue;
      const { bytes: contentBytes } = getRenderLineByteIndex();
      const aligned: ActiveBlockDiffEntry[] = [];
      matched.diffs.forEach((rawDiff, arrayIndex) => {
        const diff = rawDiff as DiffItemWithLines;
        if (isDiffAlignedWithBytes(diff, contentBytes)) {
          aligned.push({ key: `${turnId}:${diff.blockId ?? arrayIndex}`, turnId, filePath: matched.path, arrayIndex, diff });
        }
      });
      if (aligned.length > 0) return aligned;
    }
    return [];
  }, [activeFilePath, vaultPath, turnDiffsByTurnId, getRenderLineByteIndex]);

  const docDefs = useMemo<DocumentMarkdownDefs>(
    () => getCachedByContent(documentDefsCache, activeFilePath, renderContent, () => extractDocumentDefinitionsOnce(segments)),
    [activeFilePath, renderContent, segments]
  );

  const getReadingPlace = (): SavedAnchor | null => {
    const scrollEl = scrollContainerRef.current;
    const articleEl = articleRef.current;
    if (pendingAnchorRef.current) return pendingAnchorRef.current;
    if (scrollEl && articleEl) scrollAnchor.track(scrollEl, articleEl);
    return scrollAnchor.save();
  };

  // The text shown so far is still in the DOM while rendering, so note the place in it now.
  const shown = shownRef.current;
  if (shown.path && shown.path !== activeFilePath) {
    const place = getReadingPlace();
    if (place) readingAnchorByPath.set(shown.path, place);
    else readingAnchorByPath.delete(shown.path);
  } else if (shown.path && shown.content !== renderContent) {
    pendingAnchorRef.current = getReadingPlace();
  }

  const renderPlan = useMemo<DocumentRenderPlan>(() => {
    const currentWikilinkScope = wikilinkScopeRef.current;
    const currentEstimatedColumnWidthPx = getEstimatedColumnWidthPx(pageWidth);
    const isSameFile = Boolean(activeFilePath && prevReusableChunksRef.current.path === activeFilePath);

    // Fast path for tab switches: render cached complete HTML synchronously to avoid a 1-frame flash.
    if (activeFilePath && activeFileDiffs.length === 0) {
      const cachedDoc = documentRenderedItemsCache.get(activeFilePath);
      if (
        cachedDoc &&
        cachedDoc.content === renderContent &&
        cachedDoc.assetScope === assetScope &&
        cachedDoc.wikilinkScope === currentWikilinkScope &&
        cachedDoc.estimatedColumnWidthPx === currentEstimatedColumnWidthPx
      ) {
        return {
          initialItems: cachedDoc.items,
          pendingTasks: [],
          trailingRemoved: [],
          initialKeyCounts: new Map(cachedDoc.keyCounts),
          initialHeadingSlugger: cachedDoc.headingSlugger.clone(),
          initialFootnoteRefsSeen: new Map(),
          docDefs: cachedDoc.docDefs,
          reusableBySliceKey: new Map(cachedDoc.reusableBySliceKey),
          deferFill: shouldDeferFill(isSameFile, cachedDoc.items),
          estimatedColumnWidthPx: cachedDoc.estimatedColumnWidthPx,
        };
      }
    }

    const consumedDiffKeys = new Set<string>();
    const initialItems: RenderedItem[] = [];
    const pendingTasks: PendingRenderTask[] = [];
    const keyCounts = new Map<string, number>();
    const docHeadingSlugger = createHeadingSlugger();
    const nextReusableBySliceKey = new Map<string, ReusableSliceEntry>();
    const syncProseCtx: ProseRenderContext = {
      docDefs,
      resolveAssetUrl,
      resolveWikilinkAsset,
      isNoteResolved,
      assetScope,
      wikilinkScope: currentWikilinkScope,
      headingSlugger: docHeadingSlugger,
      keyCounts,
      footnoteRefsSeen: new Map(),
      estimatedColumnWidthPx: currentEstimatedColumnWidthPx,
    };

    const cachedForPath = !isSameFile && activeFilePath ? documentRenderedItemsCache.get(activeFilePath) : undefined;
    const prevReusableMap =
      isSameFile && prevReusableChunksRef.current.estimatedColumnWidthPx === currentEstimatedColumnWidthPx
        ? prevReusableChunksRef.current.bySliceKey
        : cachedForPath && cachedForPath.estimatedColumnWidthPx === currentEstimatedColumnWidthPx
          ? cachedForPath.reusableBySliceKey
          : null;

    let syncChangedBlocks = 0;
    const withinSyncBudget = () => syncChangedBlocks < INITIAL_SYNC_BLOCK_BUDGET;
    const canRenderSync = () => pendingTasks.length === 0 && withinSyncBudget();
    const lineByteIndexForDiffs = activeFileDiffs.length > 0 ? getRenderLineByteIndex() : null;

    segments.forEach((segment, idx) => {
      if (isFrontmatterSegment(segment)) return;

      if (segment.kind === 'markdown') {
        let segStartByte = 0;
        let segEndByte = 0;
        let segDiffs: ActiveBlockDiffEntry[] = [];

        if (lineByteIndexForDiffs) {
          const { bytes: contentBytes, lines: lineByteSpans } = lineByteIndexForDiffs;
          segStartByte = lineByteSpans[segment.startLine - 1]?.startByte ?? 0;
          segEndByte = lineByteSpans[segment.endLine - 1]?.endByte ?? contentBytes.length;
          const segNextStartByte =
            segment.endLine < lineByteSpans.length ? lineByteSpans[segment.endLine].startByte : contentBytes.length;
          const maxSegEndByte = Math.max(segEndByte, segNextStartByte);

          segDiffs = activeFileDiffs
            .filter(({ diff: { newStartByte, newEndByte, kind } }) =>
              kind === 'removed'
                ? newStartByte >= segStartByte && newStartByte <= maxSegEndByte
                : newStartByte >= segStartByte &&
                  newStartByte < maxSegEndByte &&
                  trimTrailingNewlineBytes(contentBytes, newStartByte, newEndByte) <= maxSegEndByte
            )
            .sort((a, b) => a.diff.newStartByte - b.diff.newStartByte);
        }

        if (segDiffs.length === 0) {
          if (!canRenderSync()) {
            pendingTasks.push({ kind: 'prose-unparsed', segment });
            return;
          }
          const slices = sliceMarkdownSegment(segment);
          let sliceIndex = 0;
          const cursor = { chunkSeq: 0, hasEmittedChunk: false };

          while (sliceIndex < slices.length && withinSyncBudget()) {
            const slice = slices[sliceIndex];
            const sliceStartLine = segment.startLine + slice.startLineOffset;
            const isLastSlice = sliceIndex === slices.length - 1;
            const reuseKey = computeSliceReuseKey(slice.content, assetScope, currentWikilinkScope, docDefs);
            const prevEntry = prevReusableMap?.get(reuseKey);
            let reused = false;

            if (prevEntry && prevEntry.items.length > 0) {
              let headingsMatch = true;
              if (prevEntry.headingTexts.length > 0) {
                const testSlugger = docHeadingSlugger.clone();
                headingsMatch = prevEntry.headingTexts.every((t, h) => testSlugger(t) === prevEntry.headingIds[h]);
              }
              if (headingsMatch) {
                for (const t of prevEntry.headingTexts) docHeadingSlugger(t);
                const reusedItems: ProseChunkItem[] = [];
                for (let cIdx = 0; cIdx < prevEntry.items.length; cIdx++) {
                  const prevItem = prevEntry.items[cIdx];
                  const html = numberFootnoteRefs(prevItem.html, syncProseCtx.footnoteRefsSeen);
                  const chunkKey = allocateStableKey(keyCounts, prevItem.key.slice(0, prevItem.key.lastIndexOf('-')));
                  const nextChunkIndex = cursor.chunkSeq++;
                  const nextIsFirst = !cursor.hasEmittedChunk;
                  const nextIsLast = isLastSlice && cIdx === prevEntry.items.length - 1;
                  const item =
                    prevItem.html === html &&
                    prevItem.key === chunkKey &&
                    prevItem.segStartLine === sliceStartLine &&
                    prevItem.chunkIndex === nextChunkIndex &&
                    prevItem.isFirstChunk === nextIsFirst &&
                    prevItem.isLastChunk === nextIsLast
                      ? prevItem
                      : { ...prevItem, html, key: chunkKey, proseKey: chunkKey, segStartLine: sliceStartLine, chunkIndex: nextChunkIndex, isFirstChunk: nextIsFirst, isLastChunk: nextIsLast };
                  initialItems.push(item);
                  reusedItems.push(item);
                  cursor.hasEmittedChunk = true;
                }
                nextReusableBySliceKey.set(reuseKey, {
                  items: reusedItems,
                  headingTexts: prevEntry.headingTexts,
                  headingIds: prevEntry.headingIds,
                });
                reused = true;
              }
            }

            if (!reused) {
              syncChangedBlocks += renderProseSliceIntoItems(
                slice,
                segment.startLine,
                isLastSlice,
                syncProseCtx,
                cursor,
                initialItems,
                nextReusableBySliceKey,
                reuseKey
              );
            }
            sliceIndex++;
          }

          if (sliceIndex < slices.length) {
            pendingTasks.push({
              kind: 'prose-slices-remaining',
              segStartLine: segment.startLine,
              slices,
              nextSliceIndex: sliceIndex,
              hasEmittedChunk: cursor.hasEmittedChunk,
            });
          }
          return;
        }

        for (const entry of segDiffs) consumedDiffKeys.add(entry.key);
        if (canRenderSync() && lineByteIndexForDiffs) {
          const { parts, blockCount } = renderDiffSplitParts(
            idx, segStartByte, segEndByte, segDiffs, lineByteIndexForDiffs.bytes, lineByteIndexForDiffs.lines, syncProseCtx
          );
          initialItems.push({
            kind: 'prose-split',
            key: allocateStableKey(keyCounts, `ps-${hashString(segment.content)}`),
            blockCount,
            parts,
          });
          syncChangedBlocks += blockCount;
        } else {
          pendingTasks.push({ kind: 'prose-split', segIdx: idx, segStartByte, segEndByte, segContent: segment.content, segDiffs });
        }
        return;
      }

      const matchingHtmlDiff = activeFileDiffs.find(
        (entry) =>
          entry.diff.kind !== 'removed' &&
          entry.diff.newStartByte < segment.slice.fileEndByte &&
          entry.diff.newEndByte > segment.slice.fileStartByte
      );
      if (matchingHtmlDiff) consumedDiffKeys.add(matchingHtmlDiff.key);

      if (canRenderSync()) {
        initialItems.push({
          kind: 'html',
          key: allocateStableKey(keyCounts, `html-${hashString(segment.slice.rawHtml)}`),
          slice: segment.slice,
          matchingDiff: matchingHtmlDiff,
        });
        if (!prevReusableMap) syncChangedBlocks += HTML_BLOCK_WEIGHT;
      } else {
        pendingTasks.push({ kind: 'html', slice: segment.slice, matchingDiff: matchingHtmlDiff });
      }
    });

    return {
      initialItems,
      pendingTasks,
      trailingRemoved: activeFileDiffs.filter((e) => e.diff.kind === 'removed' && !consumedDiffKeys.has(e.key)),
      initialKeyCounts: keyCounts,
      initialHeadingSlugger: docHeadingSlugger.clone(),
      initialFootnoteRefsSeen: new Map(syncProseCtx.footnoteRefsSeen),
      docDefs,
      reusableBySliceKey: nextReusableBySliceKey,
      deferFill: shouldDeferFill(isSameFile, initialItems),
      estimatedColumnWidthPx: currentEstimatedColumnWidthPx,
    };
  }, [
    activeFilePath, renderContent, segments, docDefs, activeFileDiffs,
    getRenderLineByteIndex, resolveAssetUrl, resolveWikilinkAsset, isNoteResolved, assetScope, pageWidth,
  ]);

  useInsertionEffect(() => {
    fillQueue.deferring = renderPlan.deferFill;
  }, [renderPlan, fillQueue]);

  const planDocDefs = renderPlan.docDefs;
  const footnoteRefCountKey = planDocDefs.footnoteRefs ? [...planDocDefs.footnoteRefs.values()].join() : '';
  const footnotesHtml = useMemo(() => {
    const { footnotes, footnoteRefs, references } = planDocDefs;
    if (!planDocDefs.footnoteDefsHash || !footnotes || !footnoteRefs) return '';
    return renderMarkdownFootnoteSection(footnotes, footnoteRefs, {
      resolveAssetUrl,
      resolveWikilinkAsset,
      isNoteResolved,
      deferCodeHighlight: true,
      initialReferences: references,
    });
  }, [planDocDefs.footnoteDefsHash, footnoteRefCountKey, planDocDefs.refDefsHash, resolveAssetUrl, resolveWikilinkAsset, isNoteResolved]);

  const [appendedState, setAppendedState] = useState<{
    plan: DocumentRenderPlan;
    batches: ReadonlyArray<ReadonlyArray<RenderedItem>>;
    itemCount: number;
    complete: boolean;
  }>(() => ({
    plan: renderPlan,
    batches: EMPTY_RENDERED_BATCHES,
    itemCount: 0,
    complete: isPlanComplete(renderPlan, fillQueue),
  }));

  const isCurrentPlanState = appendedState.plan === renderPlan;
  const appendedBatches = isCurrentPlanState ? appendedState.batches : EMPTY_RENDERED_BATCHES;
  const appendedItemCount = isCurrentPlanState ? appendedState.itemCount : 0;
  const isRenderComplete = isCurrentPlanState ? appendedState.complete : isPlanComplete(renderPlan, fillQueue);
  const allChunksMounted = isRenderComplete || renderPlan.pendingTasks.length === 0;

  const itemBatches = useMemo<ReadonlyArray<ReadonlyArray<RenderedItem>>>(
    () => (appendedBatches.length === 0 ? [renderPlan.initialItems] : [renderPlan.initialItems, ...appendedBatches]),
    [renderPlan.initialItems, appendedBatches]
  );
  const renderedItemsCount = renderPlan.initialItems.length + appendedItemCount;

  useLayoutEffect(() => {
    if (!activeFilePath) {
      prevReusableChunksRef.current = { path: null, estimatedColumnWidthPx: 0, bySliceKey: new Map() };
      return;
    }
    prevReusableChunksRef.current = {
      path: activeFilePath,
      estimatedColumnWidthPx: renderPlan.estimatedColumnWidthPx,
      bySliceKey: renderPlan.reusableBySliceKey,
    };
    if (isRenderComplete && activeFileDiffs.length === 0) {
      documentRenderedItemsCache.set(activeFilePath, {
        content: renderContent,
        assetScope,
        wikilinkScope: wikilinkScopeRef.current,
        estimatedColumnWidthPx: renderPlan.estimatedColumnWidthPx,
        items: itemBatches.length === 1 ? (itemBatches[0] as RenderedItem[]) : itemBatches.flat(),
        keyCounts: new Map(renderPlan.initialKeyCounts),
        headingSlugger: renderPlan.initialHeadingSlugger.clone(),
        docDefs: renderPlan.docDefs,
        reusableBySliceKey: new Map(renderPlan.reusableBySliceKey),
      });
    }
  }, [activeFilePath, renderContent, assetScope, activeFileDiffs.length, renderPlan, itemBatches, isRenderComplete]);

  // Stream remaining chunks & segments in ~8ms slices (max 8 HTML blocks per batch).
  useEffect(() => {
    if (renderPlan.pendingTasks.length === 0 && fillQueue.size === 0) {
      setAppendedState((prev) =>
        prev.plan === renderPlan && prev.itemCount === 0 && prev.complete
          ? prev
          : { plan: renderPlan, batches: EMPTY_RENDERED_BATCHES, itemCount: 0, complete: true }
      );
      return;
    }

    const tasks = renderPlan.pendingTasks;
    const planReusableMap = renderPlan.reusableBySliceKey;
    const scheduler = createBatchScheduler();
    const batchKeyCounts = new Map(renderPlan.initialKeyCounts);
    const batchProseCtx: ProseRenderContext = {
      docDefs: renderPlan.docDefs,
      resolveAssetUrl,
      resolveWikilinkAsset,
      isNoteResolved,
      assetScope,
      wikilinkScope: wikilinkScopeRef.current,
      headingSlugger: renderPlan.initialHeadingSlugger.clone(),
      keyCounts: batchKeyCounts,
      footnoteRefsSeen: new Map(renderPlan.initialFootnoteRefsSeen),
      estimatedColumnWidthPx: renderPlan.estimatedColumnWidthPx,
    };
    let cancelled = false;
    let taskIdx = 0;
    let activeSlices: {
      segStartLine: number;
      slices: ProseSourceSlice[];
      nextSliceIdx: number;
      hasEmittedChunk: boolean;
      chunkSeq: number;
    } | null = null;
    const batches: RenderedItem[][] = [];
    let appendedCount = 0;

    const runBatch = () => {
      if (cancelled) return;
      if (fillQueue.size > 0) {
        const scrollEl = scrollContainerRef.current;
        if (scrollEl) fillQueue.writeNear(scrollEl, scrollEl.clientHeight * 1.5);
        else fillQueue.writeAll();
        fillQueue.writeFor(FILL_TIME_BUDGET_MS);
        if (fillQueue.size > 0) { scheduler.schedule(runBatch); return; }
      }

      const batchStart = performance.now();
      const batchProduced: RenderedItem[] = [];
      let htmlBlocksInBatch = 0;

      while (taskIdx < tasks.length || activeSlices !== null) {
        if (activeSlices !== null) {
          renderProseSliceIntoItems(
            activeSlices.slices[activeSlices.nextSliceIdx],
            activeSlices.segStartLine,
            activeSlices.nextSliceIdx === activeSlices.slices.length - 1,
            batchProseCtx,
            activeSlices,
            batchProduced,
            planReusableMap
          );
          if (++activeSlices.nextSliceIdx >= activeSlices.slices.length) activeSlices = null;
        } else {
          const task = tasks[taskIdx++];
          if (task.kind === 'html') {
            batchProduced.push({
              kind: 'html',
              key: allocateStableKey(batchKeyCounts, `html-${hashString(task.slice.rawHtml)}`),
              slice: task.slice,
              matchingDiff: task.matchingDiff,
            });
            htmlBlocksInBatch++;
          } else if (task.kind === 'prose-split') {
            const { bytes, lines } = getRenderLineByteIndex();
            const { parts, blockCount } = renderDiffSplitParts(
              task.segIdx, task.segStartByte, task.segEndByte, task.segDiffs, bytes, lines, batchProseCtx
            );
            batchProduced.push({
              kind: 'prose-split',
              key: allocateStableKey(batchKeyCounts, `ps-${hashString(task.segContent)}`),
              blockCount,
              parts,
            });
          } else if (task.kind === 'prose-slices-remaining' && task.nextSliceIndex < task.slices.length) {
            activeSlices = {
              segStartLine: task.segStartLine,
              slices: task.slices,
              nextSliceIdx: task.nextSliceIndex,
              hasEmittedChunk: task.hasEmittedChunk,
              chunkSeq: task.nextSliceIndex,
            };
          } else if (task.kind === 'prose-unparsed') {
            const slices = sliceMarkdownSegment(task.segment);
            if (slices.length > 0) {
              activeSlices = {
                segStartLine: task.segment.startLine,
                slices,
                nextSliceIdx: 0,
                hasEmittedChunk: false,
                chunkSeq: 0,
              };
            }
          }
        }
        if (htmlBlocksInBatch >= MAX_HTML_BLOCKS_PER_BATCH || performance.now() - batchStart >= BATCH_TIME_BUDGET_MS) break;
      }

      if (cancelled) return;
      const done = taskIdx >= tasks.length && activeSlices === null && fillQueue.size === 0;
      if (batchProduced.length > 0 || done) {
        if (batchProduced.length > 0) {
          batches.push(batchProduced);
          appendedCount += batchProduced.length;
        }
        setAppendedState({ plan: renderPlan, batches: batches.slice(), itemCount: appendedCount, complete: done });
      }
      if (!done) scheduler.schedule(runBatch);
    };

    scheduler.schedule(runBatch);
    return () => { cancelled = true; scheduler.cancel(); };
  }, [renderPlan, fillQueue, getRenderLineByteIndex, resolveAssetUrl, resolveWikilinkAsset, isNoteResolved, assetScope]);

  const activeHtmlSlicesById = useMemo(() => {
    const map = new Map<string, HtmlBlockSlice>();
    for (const seg of segments) {
      if (seg.kind !== 'html') continue;
      map.set(`${seg.slice.blockId}:${seg.slice.startLine}`, seg.slice);
      if (!map.has(seg.slice.blockId)) map.set(seg.slice.blockId, seg.slice);
    }
    return map;
  }, [segments]);

  const clearSpotlightFrameOnly = useCallback(() => {
    clearTimerRef(marqueeSnapTimerRef);
    resetMarqueeElement(lassoMarqueeRef.current);
    clearTimerRef(spotlightSnapTimerRef);
    setIsSpotlightSnapping(false);
    setSpotlightTargets((prev) => (prev.length === 0 ? prev : []));
    setSpotlightBox(null);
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
    if (agentState.capsuleActiveTurnId && typeof agentState.promoteCapsuleTurnToSidebar === 'function') {
      agentState.promoteCapsuleTurnToSidebar(agentState.capsuleActiveTurnId);
    }
    clearSpotlightFrameOnly();
    useAgentStore.getState().openAssistant();
  }, [clearSpotlightFrameOnly]);

  const prevCapsuleOpenRef = useRef(capsuleOpen);
  useEffect(() => {
    const wasOpen = prevCapsuleOpenRef.current;
    prevCapsuleOpenRef.current = capsuleOpen;
    if (wasOpen && !capsuleOpen) clearSpotlightFrameOnly();
  }, [capsuleOpen, clearSpotlightFrameOnly]);

  useEffect(() => () => {
    if (useAgentStore.getState().capsuleOpen) useAgentStore.getState().setCapsuleOpen(false);
  }, []);

  // Reset UI states when switching files
  const prevActiveFilePathForResetRef = useRef<string | null>(activeFilePath);
  useEffect(() => {
    const prevPath = prevActiveFilePathForResetRef.current;
    prevActiveFilePathForResetRef.current = activeFilePath;
    setComparingDiffKeys((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    cancelHoverMove();
    resetCursorSync(false);
    cancelRafRef(selectionPillRafRef);
    cancelRafRef(activeHeadingRafRef);
    marginDotHandleRef.current?.update(null);
    setTextSelPill(null);
    lastHoveredBlockElRef.current = null;
    lassoCleanupRef.current?.();
    edgeResizeCleanupRef.current?.();
    if (prevPath !== activeFilePath) clearSpotlightAndCapsule();
  }, [activeFilePath, clearSpotlightAndCapsule, cancelHoverMove, resetCursorSync]);

  useEffect(() => {
    if (!beforeModeChangeRef) return;
    const allowChange = async () => true;
    beforeModeChangeRef.current = allowChange;
    return () => {
      if (beforeModeChangeRef.current === allowChange) beforeModeChangeRef.current = null;
    };
  }, [beforeModeChangeRef]);

  useEffect(() => {
    const register = useVaultStore.getState().registerPreAiFlush;
    if (typeof register !== 'function') return;
    return register(`reading-surface-${spotlightOwnerId}`, async () => {
      const activeEl = document.activeElement;
      if (!(activeEl instanceof HTMLElement)) return;
      if (activeEl.shadowRoot?.activeElement instanceof HTMLElement) activeEl.shadowRoot.activeElement.blur();
      else if (activeEl.closest('.beread-html-block')) activeEl.blur();
    });
  }, [spotlightOwnerId]);

  const isCapsuleTurnStreaming = useAgentStore((s) =>
    Boolean(s.isStreaming && s.capsuleActiveTurnId && s.activeTurnId === s.capsuleActiveTurnId)
  );
  const isCapsuleTurnStreamingRef = useRef(isCapsuleTurnStreaming);
  isCapsuleTurnStreamingRef.current = isCapsuleTurnStreaming;

  const syncCapsuleTopFromSpotlight = useCallback(
    (articleEl: HTMLElement, union: SpotlightBox | null, fallbackLastHitEl?: HTMLElement | null, fallbackQuoteTop?: number | null) => {
      if (union) {
        const nextTop = Math.max(12, Math.round(union.top + union.height + 16));
        setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
        return;
      }
      let lastHit = fallbackLastHitEl ?? null;
      if (fallbackLastHitEl === undefined) {
        const hitEls = articleEl.querySelectorAll<HTMLElement>(SPOTLIGHT_HIT_SELECTOR);
        lastHit = hitEls[hitEls.length - 1] ?? null;
      }
      if (lastHit) {
        const nextTop = Math.max(12, Math.round(lastHit.getBoundingClientRect().bottom - articleEl.getBoundingClientRect().top + 16));
        setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
      } else if (fallbackQuoteTop != null) {
        const nextTop = Math.max(12, Math.round(fallbackQuoteTop));
        setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
      }
    },
    []
  );

  const hasSpotlight = spotlightTargets.length > 0;

  useLayoutEffect(() => {
    const articleEl = articleRef.current;
    if (!articleEl || isLassoDraggingRef.current) return;
    if (isEdgeResizingRef.current) {
      syncGlobalSpotlightDataset(spotlightOwnerId, hasSpotlight ? 'locked' : null);
      return;
    }

    const { lastHitEl } = applySpotlightToDom(articleEl, spotlightHitIds, spotlightDomActiveRef, { fullSync: true });
    syncGlobalSpotlightDataset(spotlightOwnerId, hasSpotlight ? 'locked' : null);

    if (hasSpotlight) {
      const union = measureSpotlightUnionBox(articleEl);
      if (union) applySpotlightBoxToDom(spotlightPlateRef.current, spotlightFrameRef.current, union);
      setSpotlightBox((prev) => (sameSpotlightBox(prev, union) ? prev : union));
      if (capsuleOpen) syncCapsuleTopFromSpotlight(articleEl, union, lastHitEl, quoteAnchorTop);
    } else {
      setSpotlightBox(null);
      if (capsuleOpen && quoteAnchorTop !== null) {
        const nextTop = Math.max(12, Math.round(quoteAnchorTop));
        setCapsuleTop((prev) => (prev === nextTop ? prev : nextTop));
      }
    }
  }, [
    spotlightOwnerId, hasSpotlight, spotlightHitIds, capsuleOpen, quoteAnchorTop,
    renderContent, appendedItemCount, isRenderComplete, syncCapsuleTopFromSpotlight,
  ]);

  // Keep spotlight union box & capsule anchored on window resize and article layout changes
  useEffect(() => {
    if (!hasSpotlight) return;
    let rafId: number | null = null;
    const scheduleRecomputeUnion = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (isEdgeResizingRef.current || isLassoDraggingRef.current) return;
        const articleEl = articleRef.current;
        if (!articleEl) return;
        const union = measureSpotlightUnionBox(articleEl);
        setSpotlightBox((prev) => (sameSpotlightBox(prev, union) ? prev : union));
        if (capsuleOpenRef.current) syncCapsuleTopFromSpotlight(articleEl, union);
      });
    };

    window.addEventListener('resize', scheduleRecomputeUnion);
    const articleEl = articleRef.current;
    const resizeObserver = typeof ResizeObserver !== 'undefined' && articleEl ? new ResizeObserver(scheduleRecomputeUnion) : null;
    if (resizeObserver && articleEl) resizeObserver.observe(articleEl);

    return () => {
      window.removeEventListener('resize', scheduleRecomputeUnion);
      resizeObserver?.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [hasSpotlight, syncCapsuleTopFromSpotlight]);

  // Pause locked-state dual-orbit SVG animations when window blurs or document hides
  useEffect(() => {
    if (!hasSpotlight) { setIsSpotlightAnimPaused(false); return; }
    let isBlurred = typeof document !== 'undefined' && typeof document.hasFocus === 'function' && !document.hasFocus();
    const syncPaused = () => setIsSpotlightAnimPaused((typeof document !== 'undefined' && document.hidden) || isBlurred);
    const handleBlur = () => { isBlurred = true; syncPaused(); };
    const handleFocus = () => { isBlurred = false; syncPaused(); };
    syncPaused();
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', syncPaused);
    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', syncPaused);
    };
  }, [hasSpotlight]);

  // Hide text-selection pill when selection clears or user presses Escape
  useEffect(() => {
    const handleSelectionChange = () => {
      if (!textSelPillRef.current) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) setTextSelPill((prev) => (prev ? null : prev));
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.key !== 'Escape') return;
      if (textSelPillRef.current) { e.preventDefault(); setTextSelPill(null); return; }
      if (capsuleOpenRef.current || spotlightTargetsRef.current.length > 0 || attachedQuoteRef.current) {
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
  }, [clearSpotlightAndCapsule]);

  // Capture-phase outside-click & window-blur auto-dismissal for SpotlightCapsule and textSelPill
  const hasDismissibleOverlay = hasSpotlight || capsuleOpen || Boolean(attachedQuote) || textSelPill !== null;
  useEffect(() => {
    if (!hasDismissibleOverlay) return;
    const matchesSelectorInEvent = (event: PointerEvent, selector: string): boolean => {
      if (getEventTargetElement(event.target)?.closest(selector)) return true;
      return typeof event.composedPath === 'function' &&
        event.composedPath().some((item) => item instanceof Element && item.matches(selector));
    };
    const hasSpotlightOrCapsule = () =>
      capsuleOpenRef.current || spotlightTargetsRef.current.length > 0 || Boolean(attachedQuoteRef.current);

    const handleOutsidePointerDownCapture = (e: PointerEvent) => {
      if (isLassoDraggingRef.current || isEdgeResizingRef.current) return;
      const insideTextSelPill = matchesSelectorInEvent(e, '.beread-text-sel-pill, .beread-text-ask-ai-pill');
      if (textSelPillRef.current && !insideTextSelPill) setTextSelPill(null);
      if (!hasSpotlightOrCapsule()) return;
      const insideSpotlightUi =
        insideTextSelPill ||
        matchesSelectorInEvent(e, '.beread-s1-capsule, .beread-spotlight-capsule, .beread-spotlight-edge-handle, .beread-s1-margin-dot');
      if (!insideSpotlightUi && !isCapsuleTurnStreamingRef.current) clearSpotlightAndCapsule();
    };
    const handleWindowBlur = () => {
      if (textSelPillRef.current) setTextSelPill(null);
      if (hasSpotlightOrCapsule() && !isCapsuleTurnStreamingRef.current) clearSpotlightAndCapsule();
    };
    document.addEventListener('pointerdown', handleOutsidePointerDownCapture, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDownCapture, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [hasDismissibleOverlay, clearSpotlightAndCapsule]);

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
      const quoteRange = explicitQuoteRange !== undefined ? explicitQuoteRange : attachedQuoteRange;
      const fileName = activeFilePath.split('/').pop() ?? activeFilePath;
      const overrideChips: ContextChip[] = [];
      const liveContent = useVaultStore.getState().content;

      for (const target of targets) {
        if (target.kind === 'prose') {
          const range = resolveBlockByteRange(liveContent, target.segStartLine, target.bkStart, target.bkEnd, {
            index: getLiveLineByteIndex(),
          });
          if (range) {
            overrideChips.push({
              id: `selection:${activeFilePath}:${range.startLine}-${range.endLine}`,
              kind: 'selection',
              label: formatLineLabel(fileName, range.startLine, range.endLine),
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
          if (slice) overrideChips.push(buildHtmlBlockChip(activeFilePath, slice));
        }
      }

      const trimmedQuote = quote.trim();
      if (trimmedQuote) {
        const hasLines = quoteRange?.startLine !== undefined && quoteRange?.endLine !== undefined;
        overrideChips.push({
          id: hasLines
            ? `selection:${activeFilePath}:${quoteRange!.startLine}-${quoteRange!.endLine}`
            : `selection:${activeFilePath}:quote:${trimmedQuote.slice(0, 80)}`,
          kind: 'selection',
          label: hasLines ? formatLineLabel(fileName, quoteRange!.startLine!, quoteRange!.endLine!) : `${fileName} 划选文字`,
          path: activeFilePath,
          ...(hasLines ? { startLine: quoteRange!.startLine, endLine: quoteRange!.endLine } : {}),
          excerpt: trimmedQuote.slice(0, 1200),
        });
      }

      void useAgentStore.getState().sendPrompt(trimmed, { overrideChips, surface: 'capsule' });
      return true;
    },
    [activeFilePath, spotlightTargets, attachedQuote, attachedQuoteRange, getLiveLineByteIndex, activeHtmlSlicesById, showToast]
  );

  // Mode 1 AI Marquee Box-Selection
  const startMarqueeDragCandidate = useCallback(
    (startX: number, startClientY: number, articleEl: HTMLElement, scrollEl: HTMLElement, inputMode: 'pointer' | 'mouse') => {
      cancelHoverMove();
      const colRect = articleEl.getBoundingClientRect();
      const colStyle = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(articleEl) : null;
      const contentLeft = colRect.left + (colStyle ? parseFloat(colStyle.paddingLeft) || 0 : 0);
      const contentRight = colRect.right - (colStyle ? parseFloat(colStyle.paddingRight) || 0 : 0);
      const startedInMargin = contentRight > contentLeft
        ? startX < contentLeft - 4 || startX > contentRight + 4
        : startX < colRect.left - 8 || startX > colRect.right + 8;

      const initialScrollRect = scrollEl.getBoundingClientRect();
      let allBlocks = getSelectableBlockElements(articleEl);

      window.getSelection()?.removeAllRanges();
      setTextSelPill(null);
      marginDotHandleRef.current?.update(null);
      lastHoveredBlockElRef.current = null;
      lassoCleanupRef.current?.();
      clearTimerRef(marqueeSnapTimerRef);
      resetMarqueeElement(lassoMarqueeRef.current);

      marqueeCandidateActiveRef.current = true;
      const startDocY = startClientY - colRect.top;
      let curClientX = startX;
      let curClientY = startClientY;
      let moved = false;
      let blocksDirty = false;
      let currentSelectedEls: HTMLElement[] = [];
      let lastBadgeCount = -1;

      const mutationObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => { blocksDirty = true; }) : null;
      mutationObserver?.observe(articleEl, { childList: true, subtree: true });

      const cleanupListeners = (hideMarquee = true) => {
        marqueeCandidateActiveRef.current = false;
        session.stop();
        mutationObserver?.disconnect();
        isLassoDraggingRef.current = false;
        setIsLassoDragging(false);
        scrollEl.classList.remove('is-lasso-dragging');
        if (hideMarquee) resetMarqueeElement(lassoMarqueeRef.current);
        if (lassoCleanupRef.current === cancelCleanup) lassoCleanupRef.current = null;
      };
      const cancelCleanup = () => cleanupListeners(true);

      const session = createAutoScrollDragSession({
        scrollEl,
        articleEl,
        inputMode,
        edgeZone: 60,
        maxSpeed: 14,
        initialArticleRect: colRect,
        initialScrollRect,
        onMove(ev) { curClientX = ev.clientX; curClientY = ev.clientY; },
        shouldScheduleOnScroll: () => moved,
        onFrame(allowAutoScroll, helpers) {
          const justMoved = !moved && Math.hypot(curClientX - startX, curClientY - startClientY) > 5;
          if (justMoved) moved = true;
          if (!moved) return false;

          // === Phase 1: READ ===
          const scrollRect = scrollEl.getBoundingClientRect();
          const { nextScrollTop, actualScrollDelta, didScroll } = helpers.computeAutoScroll(allowAutoScroll, scrollRect, curClientY);
          const articleRect = articleEl.getBoundingClientRect();

          if (mutationObserver && mutationObserver.takeRecords().length > 0) blocksDirty = true;
          if (blocksDirty) {
            allBlocks = getSelectableBlockElements(articleEl);
            helpers.blockMeasurer.invalidateContainers();
            blocksDirty = false;
            helpers.markNeedsProbe();
          }
          helpers.probeBand(articleRect, scrollRect);

          const effectiveArticleTop = articleRect.top - actualScrollDelta;
          const anchorViewportY = effectiveArticleTop + startDocY;
          const curDocY = curClientY - effectiveArticleTop;
          const left = Math.min(startX, curClientX);
          const width = Math.max(1, Math.abs(curClientX - startX));
          const relLeft = left - articleRect.left;
          const relRight = left + width - articleRect.left;
          const visTop = Math.max(scrollRect.top - 4, Math.min(scrollRect.bottom, Math.min(anchorViewportY, curClientY)));
          const visBottom = Math.min(scrollRect.bottom + 4, Math.max(scrollRect.top, Math.max(anchorViewportY, curClientY)));
          const visHeight = Math.max(2, visBottom - visTop);
          const docTop = Math.min(startDocY, curDocY);
          const docBottom = Math.max(startDocY, curDocY);
          const docHeight = docBottom - docTop;

          let minIdx = -1;
          let maxIdx = -1;
          const directHitEls: HTMLElement[] = [];
          for (let i = 0; i < allBlocks.length; i++) {
            const box = helpers.docRectCache.get(allBlocks[i]);
            if (!box) continue;
            const vOverlap = docBottom >= box.top && docTop <= box.bottom;
            const hOverlap = relRight >= box.left && relLeft <= box.right;
            if (startedInMargin ? vOverlap && (docHeight >= 6 || hOverlap) : vOverlap && hOverlap) {
              if (startedInMargin) { if (minIdx === -1) minIdx = i; maxIdx = i; }
              else directHitEls.push(allBlocks[i]);
            }
          }

          const selectedEls = startedInMargin ? (minIdx !== -1 && maxIdx !== -1 ? allBlocks.slice(minIdx, maxIdx + 1) : []) : directHitEls;
          const { hitIds, validEls: validSelectedEls } = collectValidHitIds(selectedEls);
          currentSelectedEls = validSelectedEls;

          // === Phase 2: WRITE ===
          if (justMoved) {
            isLassoDraggingRef.current = true;
            setIsLassoDragging(true);
            resetCursorSync(true);
            scrollEl.classList.add('is-lasso-dragging');
            const marqueeEl = lassoMarqueeRef.current;
            if (marqueeEl) {
              marqueeEl.classList.remove('is-snapping');
              marqueeEl.style.opacity = '';
              marqueeEl.style.display = 'block';
            }
          }
          if (didScroll) { scrollEl.scrollTop = nextScrollTop; helpers.markNeedsProbe(); }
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
            lassoBadgeRef.current.textContent = `已命中 ${hitIds.size} 个块`;
          }
          syncGlobalSpotlightDataset(spotlightOwnerId, hitIds.size > 0 ? 'dragging' : null);
          applySpotlightToDom(articleEl, hitIds, spotlightDomActiveRef, { hitElements: validSelectedEls });
          return didScroll;
        },
        onUp(ev) {
          curClientX = ev.clientX;
          curClientY = ev.clientY;
          session.runFrameNow(false);

          const { targets: currentHits, ids: finalHitIds } = dedupeSpotlightTargets(currentSelectedEls);
          cleanupListeners(!(moved && currentHits.length > 0));
          if (!moved) { clearSpotlightAndCapsule(); return; }

          if (currentHits.length > 0) {
            applySpotlightToDom(articleEl, finalHitIds, spotlightDomActiveRef, { fullSync: true });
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
                resetMarqueeElement(marqueeEl);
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
            applySpotlightToDom(articleEl, new Set(), spotlightDomActiveRef, { fullSync: true });
          }
        },
        onCancel() {
          cleanupListeners(true);
          applySpotlightToDom(articleEl, spotlightHitIdsRef.current, spotlightDomActiveRef, { fullSync: true });
          syncGlobalSpotlightDataset(spotlightOwnerId, spotlightTargetsRef.current.length > 0 ? 'locked' : null);
        },
      });

      lassoCleanupRef.current = cancelCleanup;
      session.start();
    },
    [cancelHoverMove, clearSpotlightAndCapsule, openCapsuleForSelection, resetCursorSync, spotlightOwnerId]
  );

  const handleScrollMarqueeDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>, inputMode: 'pointer' | 'mouse') => {
      if (e.button !== 0 || !activeFilePath || isEdgeResizingRef.current) return;
      if (inputMode === 'mouse' && marqueeCandidateActiveRef.current) { e.preventDefault(); return; }
      const articleEl = articleRef.current;
      const scrollEl = scrollContainerRef.current;
      if (!articleEl || !scrollEl) return;
      if (isMarqueeExcludedControlTarget(getEventTargetElement(e.target), articleEl, e.clientX, e.clientY)) return;
      if (isPointOverSelectableTextGlyph(e.clientX, e.clientY, e.target) && !e.shiftKey) return;
      e.preventDefault();
      startMarqueeDragCandidate(e.clientX, e.clientY, articleEl, scrollEl, inputMode);
    },
    [activeFilePath, startMarqueeDragCandidate]
  );

  // Locked-state top/bottom edge dragging to expand or trim spotlight selection
  const handleSpotlightEdgePointerDown = useCallback(
    (edge: 'top' | 'bottom', e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !activeFilePath) return;
      e.stopPropagation();
      e.preventDefault();
      justFinishedEdgeDragRef.current = true;
      const resetEdgeDragFlag = () => window.requestAnimationFrame(() => { justFinishedEdgeDragRef.current = false; });

      const articleEl = articleRef.current;
      const scrollEl = scrollContainerRef.current;
      if (!articleEl || !scrollEl) { resetEdgeDragFlag(); return; }
      resetCursorSync(true);

      const initialBlocks = getSelectableBlockElements(articleEl);
      const currentIds = spotlightHitIdsRef.current;
      let initialFirstIdx = -1;
      let initialLastIdx = -1;
      for (let i = 0; i < initialBlocks.length; i++) {
        if (currentIds.has(getSpotlightIdForElement(initialBlocks[i]))) {
          if (initialFirstIdx === -1) initialFirstIdx = i;
          initialLastIdx = i;
        }
      }
      if (initialFirstIdx === -1 || initialLastIdx === -1) { resetEdgeDragFlag(); return; }

      const anchorFirstId = getSpotlightIdForElement(initialBlocks[initialFirstIdx]);
      const anchorLastId = getSpotlightIdForElement(initialBlocks[initialLastIdx]);
      const previousTargets = spotlightTargetsRef.current;
      const previousHitIds = new Set(previousTargets.map((t) => t.id));
      const initialArticleRect = articleEl.getBoundingClientRect();
      const initialScrollRect = scrollEl.getBoundingClientRect();

      clearTimerRef(spotlightSnapTimerRef);
      cancelHoverMove();
      setIsSpotlightSnapping(false);
      edgeResizeCleanupRef.current?.();

      const initialCount = initialLastIdx - initialFirstIdx + 1;
      isEdgeResizingRef.current = true;
      liveEdgeBoxRef.current = spotlightBoxRef.current;
      liveEdgeCountRef.current = initialCount;
      scrollEl.classList.add('is-edge-resizing');
      setEdgeResizeEdge(edge);
      setEdgeResizeCount(initialCount);
      marginDotHandleRef.current?.update(null);
      setTextSelPill(null);

      let curClientY = e.clientY;
      let lastAnchorFirstIdx = initialFirstIdx;
      let lastAnchorLastIdx = initialLastIdx;
      let lastRangeStart = initialFirstIdx;
      let lastRangeEnd = initialLastIdx;
      let lastStartEl: HTMLElement | null = initialBlocks[initialFirstIdx] ?? null;
      let lastEndEl: HTMLElement | null = initialBlocks[initialLastIdx] ?? null;
      let lastSelectedEls: HTMLElement[] = initialBlocks.slice(initialFirstIdx, initialLastIdx + 1);
      let lastLiveHitIds = new Set<string>(previousHitIds);
      let lastLiveCount = initialCount;
      let lastAppliedBox: SpotlightBox | null = spotlightBoxRef.current;
      let lastAllBlocksLen = initialBlocks.length;

      const findCenterBlockIndex = (
        allBlocks: HTMLElement[],
        curDocY: number,
        articleRect: DOMRect,
        fallbackIdx: number,
        docRectCache: Map<HTMLElement, CachedBlockRect>
      ): number => {
        let lo = 0;
        let hi = allBlocks.length - 1;
        let bestIdx = Math.max(0, Math.min(allBlocks.length - 1, fallbackIdx));
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          let probeIdx = mid;
          let rect = docRectCache.get(allBlocks[mid]) ?? measureElementDocRect(allBlocks[mid], articleRect, docRectCache);
          if (!rect) {
            for (let step = 1; mid - step >= lo || mid + step <= hi; step++) {
              if (mid - step >= lo && docRectCache.has(allBlocks[mid - step])) {
                probeIdx = mid - step;
                rect = docRectCache.get(allBlocks[probeIdx]);
                break;
              }
              if (mid + step <= hi && docRectCache.has(allBlocks[mid + step])) {
                probeIdx = mid + step;
                rect = docRectCache.get(allBlocks[probeIdx]);
                break;
              }
            }
          }
          if (!rect) break;
          bestIdx = probeIdx;
          if (rect.bottom < curDocY) lo = probeIdx + 1;
          else if (rect.top > curDocY) hi = probeIdx - 1;
          else return probeIdx;
        }
        return bestIdx;
      };

      const cleanupListeners = (restorePrevious: boolean) => {
        session.stop();
        scrollEl.classList.remove('is-edge-resizing');
        isEdgeResizingRef.current = false;
        liveEdgeBoxRef.current = null;
        liveEdgeCountRef.current = 0;
        setEdgeResizeEdge(null);
        resetEdgeDragFlag();
        if (restorePrevious) {
          if (spotlightBoxRef.current) applySpotlightBoxToDom(spotlightPlateRef.current, spotlightFrameRef.current, spotlightBoxRef.current);
          applySpotlightToDom(articleEl, previousHitIds, spotlightDomActiveRef, { fullSync: true });
          setSpotlightTargets(previousTargets);
        }
        if (edgeResizeCleanupRef.current === cancelAndRestore) edgeResizeCleanupRef.current = null;
      };
      const cancelAndRestore = () => cleanupListeners(true);

      const session = createAutoScrollDragSession({
        scrollEl,
        articleEl,
        inputMode: 'pointer',
        edgeZone: 64,
        maxSpeed: 15,
        initialArticleRect,
        initialScrollRect,
        onMove(ev) { curClientY = ev.clientY; },
        onFrame(allowAutoScroll, helpers) {
          const { docRectCache, blockMeasurer } = helpers;
          const scrollRect = scrollEl.getBoundingClientRect();
          const { nextScrollTop, actualScrollDelta, didScroll } = helpers.computeAutoScroll(allowAutoScroll, scrollRect, curClientY);
          const articleRect = articleEl.getBoundingClientRect();
          const curDocY = curClientY - (articleRect.top - actualScrollDelta);
          const allBlocks = getSelectableBlockElements(articleEl);
          if (allBlocks.length === 0) {
            if (didScroll) { scrollEl.scrollTop = nextScrollTop; helpers.markNeedsProbe(); }
            return didScroll;
          }
          if (allBlocks.length !== lastAllBlocksLen) {
            lastAllBlocksLen = allBlocks.length;
            blockMeasurer.invalidateContainers();
            helpers.markNeedsProbe();
          }
          helpers.probeBand(articleRect, scrollRect);

          const resolveAnchor = (hint: number, targetId: string) =>
            hint >= 0 && hint < allBlocks.length && getSpotlightIdForElement(allBlocks[hint]) === targetId ? hint : -1;
          let anchorFirstIdx = resolveAnchor(lastAnchorFirstIdx, anchorFirstId);
          let anchorLastIdx = resolveAnchor(lastAnchorLastIdx, anchorLastId);
          if (anchorFirstIdx === -1 || anchorLastIdx === -1) {
            for (let i = 0; i < allBlocks.length; i++) {
              const id = getSpotlightIdForElement(allBlocks[i]);
              if (anchorFirstIdx === -1 && id === anchorFirstId) anchorFirstIdx = i;
              if (id === anchorLastId) anchorLastIdx = i;
            }
          }
          anchorFirstIdx = anchorFirstIdx === -1 ? Math.min(initialFirstIdx, allBlocks.length - 1) : anchorFirstIdx;
          anchorLastIdx = anchorLastIdx === -1 ? Math.min(initialLastIdx, allBlocks.length - 1) : anchorLastIdx;
          lastAnchorFirstIdx = anchorFirstIdx;
          lastAnchorLastIdx = anchorLastIdx;

          const EDGE_MEASURE_RADIUS = 40;
          const centerIdx = findCenterBlockIndex(allBlocks, curDocY, articleRect, edge === 'bottom' ? lastRangeEnd : lastRangeStart, docRectCache);
          const winStart = Math.max(0, centerIdx - EDGE_MEASURE_RADIUS);
          const winEnd = Math.min(allBlocks.length - 1, centerIdx + EDGE_MEASURE_RADIUS);
          for (let i = winStart; i <= winEnd; i++) measureElementDocRect(allBlocks[i], articleRect, docRectCache);
          const tailIdx = allBlocks.length - 1;
          for (const requiredIdx of [anchorFirstIdx, anchorLastIdx, tailIdx]) {
            if ((requiredIdx < winStart || requiredIdx > winEnd) && !docRectCache.has(allBlocks[requiredIdx])) {
              measureElementDocRect(allBlocks[requiredIdx], articleRect, docRectCache);
            }
          }

          let startIdx = anchorFirstIdx;
          let endIdx = anchorLastIdx;
          if (edge === 'bottom') {
            const startRect = docRectCache.get(allBlocks[startIdx]);
            endIdx = startIdx;
            if (!startRect || curDocY >= startRect.bottom) {
              for (let i = startIdx; i < allBlocks.length; i++) {
                const r = docRectCache.get(allBlocks[i]);
                if (r && r.top <= curDocY) endIdx = i;
              }
            }
          } else {
            const endRect = docRectCache.get(allBlocks[endIdx]);
            startIdx = endIdx;
            if (!endRect || curDocY <= endRect.top) {
              for (let i = 0; i <= endIdx; i++) {
                const r = docRectCache.get(allBlocks[i]);
                if (r && r.bottom >= curDocY) { startIdx = i; break; }
              }
            }
          }

          const rangeChanged =
            startIdx !== lastRangeStart || endIdx !== lastRangeEnd ||
            allBlocks[startIdx] !== lastStartEl || allBlocks[endIdx] !== lastEndEl;
          if (rangeChanged) {
            const { hitIds: nextHitIds, validEls: nextSelectedEls } = collectValidHitIds(allBlocks.slice(startIdx, endIdx + 1));
            lastRangeStart = startIdx;
            lastRangeEnd = endIdx;
            lastStartEl = allBlocks[startIdx] ?? null;
            lastEndEl = allBlocks[endIdx] ?? null;
            if (nextHitIds.size > 0) { lastLiveHitIds = nextHitIds; lastSelectedEls = nextSelectedEls; }
          }

          let minLeft = Infinity;
          let minTop = Infinity;
          let maxRight = -Infinity;
          let maxBottom = -Infinity;
          for (let i = startIdx; i <= endIdx; i++) {
            const r = docRectCache.get(allBlocks[i]) ?? measureElementDocRect(allBlocks[i], articleRect, docRectCache);
            if (!r) continue;
            minLeft = Math.min(minLeft, r.left);
            minTop = Math.min(minTop, r.top);
            maxRight = Math.max(maxRight, r.right);
            maxBottom = Math.max(maxBottom, r.bottom);
          }

          let nextBox: SpotlightBox | null = null;
          if (Number.isFinite(minLeft) && Number.isFinite(minTop)) {
            const union = computeSpotlightBoxFromBounds(minLeft, minTop, maxRight, maxBottom);
            const unionBottom = Math.round(maxBottom + 10);
            const lastDocRect = docRectCache.get(allBlocks[tailIdx]);
            const maxAllowedBottom = Math.round((lastDocRect ? lastDocRect.bottom + 10 : unionBottom) + 14);
            let liveTop = union.top;
            let liveBottom = unionBottom;
            if (edge === 'bottom') {
              liveBottom = Math.min(Math.max(unionBottom, Math.round(curDocY + 6)), Math.max(unionBottom, maxAllowedBottom));
            } else {
              liveTop = Math.max(0, Math.min(union.top, Math.round(curDocY - 6), unionBottom - 28));
            }
            nextBox = { left: union.left, top: liveTop, width: union.width, height: Math.max(28, liveBottom - liveTop) };
          }

          if (didScroll) { scrollEl.scrollTop = nextScrollTop; helpers.markNeedsProbe(); }
          if (rangeChanged && lastLiveHitIds.size > 0) {
            applySpotlightToDom(articleEl, lastLiveHitIds, spotlightDomActiveRef, { hitElements: lastSelectedEls });
            if (lastLiveHitIds.size !== lastLiveCount) {
              lastLiveCount = lastLiveHitIds.size;
              liveEdgeCountRef.current = lastLiveCount;
              if (edgeResizeBadgeTextRef.current) edgeResizeBadgeTextRef.current.textContent = `已覆盖 ${lastLiveCount} 个块`;
            }
          }
          if (nextBox && !sameSpotlightBox(lastAppliedBox, nextBox)) {
            lastAppliedBox = nextBox;
            liveEdgeBoxRef.current = nextBox;
            applySpotlightBoxToDom(spotlightPlateRef.current, spotlightFrameRef.current, nextBox);
          }
          return didScroll;
        },
        onUp(ev) {
          curClientY = ev.clientY;
          session.runFrameNow(false);
          const { targets: builtHits } = dedupeSpotlightTargets(lastSelectedEls);
          const committedHits = builtHits.length > 0 ? builtHits : [...previousTargets];
          cleanupListeners(false);
          if (!prefersReducedMotion()) {
            setIsSpotlightSnapping(true);
            spotlightSnapTimerRef.current = window.setTimeout(() => {
              spotlightSnapTimerRef.current = null;
              if (isMountedRef.current) setIsSpotlightSnapping(false);
            }, 190);
          }
          setSpotlightTargets(committedHits);
          setLockPulseSeq((n) => n + 1);
        },
        onCancel: cancelAndRestore,
      });

      for (const anchorIdx of [initialFirstIdx, initialLastIdx]) {
        const anchorEl = initialBlocks[anchorIdx];
        if (anchorEl && !session.docRectCache.has(anchorEl)) {
          measureElementDocRect(anchorEl, initialArticleRect, session.docRectCache);
        }
      }
      edgeResizeCleanupRef.current = cancelAndRestore;
      session.start();
    },
    [activeFilePath, cancelHoverMove, resetCursorSync]
  );

  // Glyph-tight cursor sync (coalesced to at most one evaluation per animation frame).
  const handleArticlePointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (isLassoDraggingRef.current || isEdgeResizingRef.current) return;
    cursorMoveLatestRef.current = { clientX: e.clientX, clientY: e.clientY, target: e.target };
    if (cursorMoveRafRef.current !== null) return;
    cursorMoveRafRef.current = window.requestAnimationFrame(() => {
      cursorMoveRafRef.current = null;
      const latest = cursorMoveLatestRef.current;
      cursorMoveLatestRef.current = null;
      if (!latest || isLassoDraggingRef.current || isEdgeResizingRef.current) return;
      const articleEl = articleRef.current;
      if (!articleEl) return;

      const { clientX, clientY, target } = latest;
      if (target === lastCursorTargetRef.current) {
        if (lastCursorStaticDefaultRef.current) return;
        const r = lastCursorHitRectRef.current;
        if (r && clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) return;
        const p = lastCursorPosRef.current;
        if (p && Math.abs(clientX - p.x) < 1 && Math.abs(clientY - p.y) < 1) return;
      }

      const evalResult = evaluatePointOverSelectableTextGlyph(clientX, clientY, target);
      lastCursorTargetRef.current = target;
      lastCursorStaticDefaultRef.current = evalResult.staticDefault;
      lastCursorHitRectRef.current = evalResult.hitRect ?? null;
      lastCursorPosRef.current = { x: clientX, y: clientY };

      const nextCursor = evalResult.overGlyph ? 'text' : 'default';
      if (lastCursorAppliedRef.current !== nextCursor) {
        lastCursorAppliedRef.current = nextCursor;
        if (articleEl.style.cursor !== nextCursor) articleEl.style.cursor = nextCursor;
      }
    });
  }, []);

  const handleArticlePointerLeave = useCallback(() => resetCursorSync(true), [resetCursorSync]);

  // Single-block quiet margin dot hover tracking (rAF-throttled)
  const handleArticleMouseMove = useCallback((e: React.MouseEvent<HTMLElement>) => {
    if (isLassoDraggingRef.current || isEdgeResizingRef.current) return;
    latestHoverPosRef.current = { clientX: e.clientX, clientY: e.clientY, target: e.target };
    if (hoverMoveRafRef.current !== null) return;
    hoverMoveRafRef.current = window.requestAnimationFrame(() => {
      hoverMoveRafRef.current = null;
      const latest = latestHoverPosRef.current;
      latestHoverPosRef.current = null;
      if (!latest || isLassoDraggingRef.current || isEdgeResizingRef.current) return;

      const resolvedTarget = latest.target instanceof Node && latest.target.isConnected ? getEventTargetElement(latest.target) : null;
      const targetEl = resolvedTarget ?? (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(latest.clientX, latest.clientY) : null);
      if (!targetEl || targetEl.closest('.beread-s1-margin-dot')) return;
      if (targetEl.closest('.beread-s1-capsule, .beread-text-sel-pill, .beread-ai-mod-gutter, .beread-spotlight-edge-handle, .beread-edge-resize-badge')) {
        if (lastHoveredBlockElRef.current) {
          lastHoveredBlockElRef.current = null;
          marginDotHandleRef.current?.update(null);
        }
        return;
      }
      const articleEl = articleRef.current;
      if (!articleEl) return;

      const htmlEl = targetEl.closest('.beread-html-block');
      if (htmlEl instanceof HTMLElement && articleEl.contains(htmlEl)) {
        if (lastHoveredBlockElRef.current === htmlEl || !getValidSpotlightIdForElement(htmlEl)) return;
        lastHoveredBlockElRef.current = htmlEl;
        const articleRect = articleEl.getBoundingClientRect();
        const blockRect = htmlEl.getBoundingClientRect();
        marginDotHandleRef.current?.update({
          blockEl: htmlEl,
          proseEl: null,
          top: Math.round(blockRect.top - articleRect.top + 8),
          left: Math.max(6, Math.round(blockRect.left - articleRect.left - 38)),
        });
        return;
      }

      const hit = findProseBlockTarget(targetEl);
      if (hit && lastHoveredBlockElRef.current !== hit.blockEl && getValidSpotlightIdForElement(hit.blockEl)) {
        lastHoveredBlockElRef.current = hit.blockEl;
        const articleRect = articleEl.getBoundingClientRect();
        const blockRect = hit.blockEl.getBoundingClientRect();
        marginDotHandleRef.current?.update({
          blockEl: hit.blockEl,
          proseEl: hit.proseEl,
          top: Math.round(blockRect.top - articleRect.top + Math.min(4, Math.max(0, blockRect.height / 2 - 9))),
          left: Math.max(6, Math.round(blockRect.left - articleRect.left - 38)),
        });
      }
    });
  }, []);

  const handleArticleMouseLeave = useCallback(() => {
    cancelHoverMove();
    lastHoveredBlockElRef.current = null;
    marginDotHandleRef.current?.update(null);
  }, [cancelHoverMove]);

  const handleMarginDotSelectTarget = useCallback(
    (target: SpotlightTarget) => {
      setSpotlightTargets([target]);
      setLockPulseSeq((n) => n + 1);
      setAttachedQuote('');
      setAttachedQuoteRange(null);
      setQuoteAnchorTop(null);
      setTextSelPill(null);
      setCapsuleInputResetSeq((n) => n + 1);
      openCapsuleForSelection();
      setCapsuleFocusSeq((n) => n + 1);
    },
    [openCapsuleForSelection]
  );

  // Text selection floating pill
  const handleArticleMouseUp = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (isLassoDraggingRef.current || isEdgeResizingRef.current) return;
      if (getEventTargetElement(e.target)?.closest('.beread-text-sel-pill, .beread-s1-capsule, .beread-s1-margin-dot, .beread-spotlight-edge-handle, button, input, textarea')) {
        return;
      }
      cancelRafRef(selectionPillRafRef);
      const expectedPath = activeFilePathRef.current;
      selectionPillRafRef.current = window.requestAnimationFrame(() => {
        selectionPillRafRef.current = null;
        if (!isMountedRef.current || activeFilePathRef.current !== expectedPath || isLassoDraggingRef.current) return;
        const articleEl = articleRef.current;
        if (!articleEl) return;
        const sel = window.getSelection();
        const trimmed = sel?.toString().trim() ?? '';
        if (
          !sel || sel.isCollapsed || !trimmed || sel.rangeCount === 0 ||
          !isNodeInsideContainer(sel.anchorNode, articleEl) ||
          !isNodeInsideContainer(sel.focusNode, articleEl)
        ) {
          setTextSelPill(null);
          return;
        }
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) { setTextSelPill(null); return; }

        const lineRange = resolveSelectionLineRange(range, useVaultStore.getState().content, getLiveLineByteIndex());
        const articleRect = articleEl.getBoundingClientRect();
        const relTop = rect.top - articleRect.top;
        const pillHalfWidth = Math.min(126, Math.max(0, articleRect.width / 2));
        setTextSelPill({
          text: trimmed,
          startLine: lineRange?.startLine,
          endLine: lineRange?.endLine,
          top: Math.round(relTop >= 44 ? relTop - 38 : rect.bottom - articleRect.top + 8),
          left: Math.round(
            Math.max(pillHalfWidth, Math.min(articleRect.width - pillHalfWidth, rect.left + rect.width / 2 - articleRect.left))
          ),
          anchorBottom: Math.round(rect.bottom - articleRect.top + 12),
        });
      });
    },
    [getLiveLineByteIndex]
  );

  const toggleCompareDiff = useCallback((diffKey: string) => {
    setComparingDiffKeys((prev) => ({ ...prev, [diffKey]: !prev[diffKey] }));
  }, []);

  const handleInlineDiffAction = useCallback(
    async (action: 'accept' | 'reject', entry: ActiveBlockDiffEntry) => {
      const prevError = useAgentStore.getState().lastError;
      const fallbackMsg = action === 'accept' ? '接受修改失败' : '撤回修改失败';
      try {
        const result: unknown =
          action === 'accept'
            ? await acceptBlock(entry.turnId, entry.filePath, entry.arrayIndex)
            : await rejectBlock(entry.turnId, entry.filePath, entry.arrayIndex);
        if (!isMountedRef.current) return;
        const nextState = useAgentStore.getState();
        if (!nextState.assistantOpen) {
          if (nextState.lastError && nextState.lastError !== prevError) {
            showToast(nextState.lastError.message, 'error');
          } else if (result === false) {
            showToast(fallbackMsg, 'error');
          }
        }
      } catch (err) {
        if (isMountedRef.current && !useAgentStore.getState().assistantOpen) {
          showToast(err instanceof Error && err.message ? err.message : fallbackMsg, 'error');
        }
      }
    },
    [acceptBlock, rejectBlock, showToast]
  );

  const renderModifiedWrapper = useCallback(
    (entry: ActiveBlockDiffEntry, body: React.ReactNode) => {
      const trimmedOldText = entry.diff.oldText.trim();
      const hasOldText = trimmedOldText.length > 0;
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
              onClick={() => void handleInlineDiffAction('accept', entry)}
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
              onClick={() => void handleInlineDiffAction('reject', entry)}
            >
              撤回
            </button>
          </div>
          {body}
          {isComparing && hasOldText && (
            <div className="beread-ai-old-version" aria-label="修改前内容">
              <span className="beread-ai-old-tag">修改前</span>
              <span className="beread-ai-old-text">{trimmedOldText}</span>
            </div>
          )}
        </div>
      );
    },
    [comparingDiffKeys, toggleCompareDiff, handleInlineDiffAction]
  );

  const pinReadingBlock = useCallback(
    (block: HTMLElement, offset: number) => {
      const scrollEl = scrollContainerRef.current;
      if (!scrollEl) return;
      scrollAnchor.pin(scrollEl, block, offset);
      lastProgrammaticScrollTopRef.current = scrollEl.scrollTop;
    },
    [scrollAnchor]
  );

  // Return to the place where this note was left, or keep the place when its text changed.
  useLayoutEffect(() => {
    const isOtherFile = shownRef.current.path !== activeFilePath;
    shownRef.current = { path: activeFilePath, content: renderContent };
    const scrollEl = scrollContainerRef.current;
    const articleEl = articleRef.current;
    if (!scrollEl || !articleEl || !activeFilePath) {
      pendingAnchorRef.current = null;
      return;
    }

    if (isOtherFile) {
      clearTimerRef(wheelSettleTimerRef);
      wheelActiveUntilRef.current = 0;
      pendingAnchorRef.current = readingAnchorByPath.get(activeFilePath) ?? null;
      scrollAnchor.clear();
      scrollEl.scrollTop = 0;
      lastProgrammaticScrollTopRef.current = 0;
    }
    if (
      useVaultStore.getState().pendingScrollTarget?.path === activeFilePath ||
      peekModeSwitchViewportAnchor(activeFilePath) ||
      pendingModeAnchorRef.current?.path === activeFilePath
    ) {
      pendingAnchorRef.current = null;
    }

    const place = pendingAnchorRef.current;
    if (!place || !renderContent) return;
    const block = findSavedBlock(articleEl, place, fillQueue, allChunksMounted);
    if (block) pinReadingBlock(block, place.offset);
    if (block || allChunksMounted) pendingAnchorRef.current = null;
  }, [activeFilePath, renderContent, itemBatches, allChunksMounted, fillQueue, scrollAnchor, pinReadingBlock]);

  useLayoutEffect(
    () => () => {
      const { path } = shownRef.current;
      const place = pendingAnchorRef.current ?? scrollAnchor.save();
      if (path && place) readingAnchorByPath.set(path, place);
      else if (path) readingAnchorByPath.delete(path);
    },
    [scrollAnchor]
  );

  const cancelPendingScrollRestore = useCallback(() => {
    markViewportPaneInteracted('reading');
    pendingAnchorRef.current = null;
    if (pendingModeAnchorRef.current) {
      if (debounceMs === 0 && activeFilePath) consumeModeSwitchViewportAnchor(activeFilePath);
      pendingModeAnchorRef.current = null;
    }
  }, [activeFilePath, debounceMs]);

  const handleReadingWheel = useCallback(() => {
    cancelPendingScrollRestore();
    markWheelGestureActive();
  }, [cancelPendingScrollRestore, markWheelGestureActive]);

  const handleReadingTouchMove = useCallback(() => {
    cancelPendingScrollRestore();
    markWheelGestureActive();
  }, [cancelPendingScrollRestore, markWheelGestureActive]);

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
      if (h.getBoundingClientRect().top <= threshold) currentId = h.id || currentId;
      else break;
    }
    setActiveHeadingId((prev) => (prev === currentId ? prev : currentId));
  }, [debounceMs]);

  const scheduleActiveHeadingSync = useCallback(() => {
    if (debounceMs > 0 || typeof IntersectionObserver !== 'undefined') return;
    if (activeHeadingRafRef.current !== null) return;
    const expectedPath = activeFilePathRef.current;
    activeHeadingRafRef.current = window.requestAnimationFrame(() => {
      activeHeadingRafRef.current = null;
      if (!isMountedRef.current || activeFilePathRef.current !== expectedPath) return;
      syncActiveHeadingNow();
    });
  }, [debounceMs, syncActiveHeadingNow]);

  // Register viewport sampler on ReadingSurface (including split preview pane) so mode switches preserve scroll
  useLayoutEffect(() => {
    if (!activeFilePath) return;
    return registerActiveViewportSampler(() => {
      const scrollEl = scrollContainerRef.current;
      const articleEl = articleRef.current;
      if (!scrollEl || !articleEl) return null;
      if (scrollEl.scrollTop <= 2) {
        return { path: activeFilePath, line: 1, intraBlockRatio: 0, atTop: true };
      }
      scrollAnchor.track(scrollEl, articleEl);
      const { block, offset } = scrollAnchor;
      if (!block) return null;
      const { startLine, endLine } = getBlockLines(block);
      const lineCount = endLine - startLine + 1;
      const height = Math.max(1, block.getBoundingClientRect().height);
      const linesAbove = lineCount * clampViewportRatio((getScrollInset(scrollEl) - offset) / height);
      const wholeLines = Math.min(lineCount - 1, Math.floor(linesAbove));
      return {
        path: activeFilePath,
        line: startLine + wholeLines,
        intraBlockRatio: linesAbove - wholeLines,
        atTop: false,
      };
    }, 'reading');
  }, [activeFilePath, scrollAnchor]);

  // Restore viewport position when switching into Read / Split mode on the same document
  useLayoutEffect(() => {
    if (!activeFilePath) {
      pendingModeAnchorRef.current = null;
      return;
    }
    if (useVaultStore.getState().pendingScrollTarget?.path === activeFilePath) {
      pendingModeAnchorRef.current = null;
      if (debounceMs === 0) consumeModeSwitchViewportAnchor(activeFilePath);
      return;
    }

    const storedAnchor = peekModeSwitchViewportAnchor(activeFilePath);
    if (storedAnchor) pendingModeAnchorRef.current = storedAnchor;
    const anchor = pendingModeAnchorRef.current?.path === activeFilePath ? pendingModeAnchorRef.current : null;
    if (!anchor) return;

    const scrollEl = scrollContainerRef.current;
    const articleEl = articleRef.current;
    if (!scrollEl || !articleEl) return;

    const finish = () => {
      pendingModeAnchorRef.current = null;
      if (debounceMs === 0) {
        consumeModeSwitchViewportAnchor(activeFilePath);
        scheduleActiveHeadingSync();
      }
      scrollEl.dispatchEvent(new Event('scroll'));
    };

    fillQueue.writeLine(anchor.line);
    const block = anchor.atTop ? null : findBlockByLine(articleEl, anchor.line, allChunksMounted);
    if (block) {
      revealChunk(block);
      const { startLine, endLine } = getBlockLines(block);
      const linesAbove = Math.floor(anchor.line) - startLine + anchor.intraBlockRatio;
      const ratio = clampViewportRatio(linesAbove / (endLine - startLine + 1));
      pinReadingBlock(block, getScrollInset(scrollEl) - ratio * block.getBoundingClientRect().height);
      finish();
    } else if (anchor.atTop || allChunksMounted) {
      scrollEl.scrollTop = 0;
      lastProgrammaticScrollTopRef.current = 0;
      finish();
    }
  }, [
    activeFilePath,
    itemBatches,
    allChunksMounted,
    pendingScrollTarget,
    debounceMs,
    fillQueue,
    pinReadingBlock,
    scheduleActiveHeadingSync,
  ]);

  // Runs after scroll restore and mode anchor restore so writeNear uses the final viewport position.
  useLayoutEffect(() => {
    fillQueue.deferring = false;
    if (fillQueue.size === 0) return;
    const scrollEl = scrollContainerRef.current;
    if (scrollEl) fillQueue.writeNear(scrollEl, scrollEl.clientHeight * 1.5);
    else fillQueue.writeAll();
  }, [renderPlan, fillQueue]);

  useEffect(() => {
    if (debounceMs > 0 || !activeFilePath || typeof IntersectionObserver !== 'undefined') return;
    scheduleActiveHeadingSync();
  }, [debounceMs, activeFilePath, renderedItemsCount, isRenderComplete, scheduleActiveHeadingSync]);

  const scrollReadingTo = useCallback(
    (target: Element | Range, options: ScrollToTargetOptions) => {
      const scrollEl = scrollContainerRef.current;
      if (!scrollEl) return;
      revealChunk(target instanceof Element ? target : target.startContainer);
      scrollToTarget(scrollEl, target, options);
    },
    []
  );

  const handleSelectOutlineHeading = useCallback(
    (item: OutlineHeadingItem) => {
      if (!activeFilePath) return;
      const articleEl = articleRef.current;
      const headingEl = articleEl ? findHeadingBySlugInArticle(articleEl, item.id, fillQueue) : null;
      if (headingEl) {
        pendingAnchorRef.current = null;
        scrollReadingTo(headingEl, { align: 'start' });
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
    [activeFilePath, fillQueue, scrollReadingTo]
  );

  // Consume PendingScrollTarget (from wikilinks, outline TOC, vault search, etc.)
  useEffect(() => {
    if (!pendingScrollTarget || !activeFilePath || pendingScrollTarget.path !== activeFilePath) return;
    const articleEl = articleRef.current;
    if (!articleEl) return;

    // Prevent saved scrollTop restoration from fighting the requested jump target.
    pendingAnchorRef.current = null;

    let targetEl: HTMLElement | null = pendingScrollTarget.headingSlug
      ? findHeadingBySlugInArticle(articleEl, pendingScrollTarget.headingSlug, fillQueue)
      : null;

    if (!targetEl && pendingScrollTarget.line !== undefined) {
      if (fillQueue.size > 0) fillQueue.writeLine(pendingScrollTarget.line);
      targetEl = findBlockByLine(articleEl, pendingScrollTarget.line, allChunksMounted);
    }

    if (pendingScrollTarget.highlightQuery && (targetEl || allChunksMounted)) {
      if (!targetEl && fillQueue.size > 0) fillQueue.writeAll();
      const matchedRange = collectInlineRunRangesInElement(
        targetEl ?? articleEl,
        pendingScrollTarget.highlightQuery,
        false,
        1
      )[0];
      if (matchedRange) {
        const containerNode = matchedRange.startContainer;
        const matchedEl =
          containerNode instanceof HTMLElement ? containerNode : containerNode.parentElement;
        if (matchedEl) targetEl = matchedEl;
      }
    }

    if (!targetEl && !allChunksMounted) return;

    if (targetEl) {
      scrollReadingTo(targetEl, { align: 'center' });
      flashReadingTargetElement(targetEl, 1600);
      if (pendingScrollTarget.headingSlug && targetEl.id) setActiveHeadingId(targetEl.id);
    }

    if (debounceMs === 0) clearPendingScrollTarget(pendingScrollTarget.seq);
  }, [
    pendingScrollTarget,
    activeFilePath,
    itemBatches,
    allChunksMounted,
    debounceMs,
    fillQueue,
    scrollReadingTo,
    clearPendingScrollTarget,
  ]);

  // In-page Find & Replace (primary Reading view when debounceMs === 0)
  const scrollFindRangeIntoView = useCallback(
    (range: Range) => scrollReadingTo(range, { align: 'center', marginPx: 0 }),
    [scrollReadingTo]
  );

  // Effect A: collect match ranges (including open HTML block ShadowRoots) and update the
  // 'beread-find' highlight without re-scanning on active-match navigation.
  useEffect(() => {
    const resetFindState = () => {
      findMatchesRef.current = [];
      findRangesQueryKeyRef.current = '';
      prevFindMatchCountRef.current = 0;
      shouldForceScrollOnMatchesRef.current = false;
      setFindMatchCount(0);
      setFindActiveIndex(-1);
      clearCssFindHighlights();
    };

    if (debounceMs > 0 || !inPageFind.open || !activeFilePath || !findQuery) {
      resetFindState();
      return;
    }

    let cancelled = false;
    const queryKey = `${activeFilePath}:${findCaseSensitive ? '1' : '0'}:${findQuery}`;

    const runScan = () => {
      if (cancelled || !isMountedRef.current || activeFilePathRef.current !== activeFilePath) return;
      if (fillQueue.size > 0) fillQueue.writeAll();
      const articleEl = articleRef.current;
      if (!articleEl) {
        resetFindState();
        return;
      }

      const matches = collectReadingFindMatches(articleEl, findQuery, findCaseSensitive);
      findMatchesRef.current = matches;
      findRangesQueryKeyRef.current = queryKey;
      const count = matches.length;
      const prevCount = prevFindMatchCountRef.current;
      prevFindMatchCountRef.current = count;
      if (prevCount === 0 && count > 0) shouldForceScrollOnMatchesRef.current = true;
      setFindMatchCount(count);
      setFindActiveIndex(count === 0 ? -1 : (prev) => (prev >= 0 && prev < count ? prev : 0));

      const highlightApi = getCssHighlightApi();
      if (highlightApi) {
        if (count > 0) {
          syncShadowFindHighlightStyles(matches);
          highlightApi.registry.set('beread-find', new highlightApi.HighlightCtor(...matches));
        } else {
          clearShadowFindHighlightStyles();
          highlightApi.registry.delete('beread-find');
          highlightApi.registry.delete('beread-find-current');
        }
      }
      setFindRangesVersion((v) => v + 1);
    };

    if (renderContent.length > LARGE_FIND_DEBOUNCE_THRESHOLD) {
      const timerId = window.setTimeout(runScan, LARGE_FIND_DEBOUNCE_MS);
      return () => {
        cancelled = true;
        window.clearTimeout(timerId);
      };
    }

    runScan();
    return () => {
      cancelled = true;
    };
  }, [
    debounceMs,
    inPageFind.open,
    activeFilePath,
    findQuery,
    findCaseSensitive,
    renderContent,
    itemBatches,
    isRenderComplete,
    fillQueue,
  ]);

  // Effect B: update only 'beread-find-current' and scroll to the active range in O(1).
  useEffect(() => {
    if (debounceMs > 0 || !inPageFind.open || !activeFilePath || !findQuery) return;
    const queryKey = `${activeFilePath}:${findCaseSensitive ? '1' : '0'}:${findQuery}`;
    if (findRangesQueryKeyRef.current !== queryKey) return;

    const matches = findMatchesRef.current;
    const count = matches.length;
    const resolvedIdx =
      count === 0 ? -1 : findActiveIndex >= 0 && findActiveIndex < count ? findActiveIndex : 0;
    const activeRange = resolvedIdx >= 0 ? matches[resolvedIdx] : null;

    const highlightApi = getCssHighlightApi();
    if (highlightApi) {
      if (activeRange) {
        highlightApi.registry.set('beread-find-current', new highlightApi.HighlightCtor(activeRange));
      } else {
        highlightApi.registry.delete('beread-find-current');
      }
    }

    const scrollKey = `${inPageFind.openSeq}:${findScrollSeq}`;
    if (
      activeRange &&
      (lastAppliedFindScrollKeyRef.current !== scrollKey || shouldForceScrollOnMatchesRef.current)
    ) {
      shouldForceScrollOnMatchesRef.current = false;
      lastAppliedFindScrollKeyRef.current = scrollKey;
      scrollFindRangeIntoView(activeRange);
      if (!highlightApi) {
        const parentEl =
          activeRange.startContainer instanceof HTMLElement
            ? activeRange.startContainer
            : activeRange.startContainer.parentElement;
        if (parentEl) flashReadingTargetElement(parentEl, 1200);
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

  useEffect(() => () => clearCssFindHighlights(), []);

  const handleFindQueryChange = useCallback((q: string) => {
    setFindQuery(q);
    setFindActiveIndex(q ? 0 : -1);
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleToggleFindCaseSensitive = useCallback(() => {
    setFindCaseSensitive((prev) => !prev);
    setFindActiveIndex(0);
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleFindNext = useCallback(() => {
    const count = findMatchesRef.current.length;
    if (count === 0) return;
    setFindActiveIndex((prev) => (prev < 0 ? 0 : (prev + 1) % count));
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleFindPrev = useCallback(() => {
    const count = findMatchesRef.current.length;
    if (count === 0) return;
    setFindActiveIndex((prev) => (prev < 0 ? count - 1 : (prev - 1 + count) % count));
    setFindScrollSeq((n) => n + 1);
  }, []);

  const handleCloseFind = useCallback(() => {
    clearCssFindHighlights();
    closeInPageFind();
  }, [closeInPageFind]);

  const handleScroll = useCallback(() => {
    const scrollEl = scrollContainerRef.current;
    const articleEl = articleRef.current;
    if (!scrollEl || !articleEl) return;
    const isUserScroll = Math.abs(scrollEl.scrollTop - lastProgrammaticScrollTopRef.current) > 1;
    if (fillQueue.size > 0) fillQueue.writeNear(scrollEl, scrollEl.clientHeight * 1.5);
    if (!isWheelGestureActive()) keepReadingPlace();
    scrollAnchor.track(scrollEl, articleEl);
    if (debounceMs === 0) scheduleActiveHeadingSync();
    if (isUserScroll) {
      if (textSelPillRef.current) setTextSelPill(null);
      lastProgrammaticScrollTopRef.current = -1;
      markViewportPaneInteracted('reading');
    }
  }, [debounceMs, fillQueue, isWheelGestureActive, keepReadingPlace, scheduleActiveHeadingSync, scrollAnchor]);

  // Flush waiting chunks before copy or print reads the full DOM.
  useEffect(() => {
    const flushWaitingChunks = () => {
      if (fillQueue.size > 0) fillQueue.writeAll();
    };
    document.addEventListener('copy', flushWaitingChunks, true);
    window.addEventListener('beforeprint', flushWaitingChunks);
    return () => {
      document.removeEventListener('copy', flushWaitingChunks, true);
      window.removeEventListener('beforeprint', flushWaitingChunks);
    };
  }, [fillQueue]);

  // Capture sendSelectionToAi shortcut when prose text inside ReadingSurface is selected.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.body?.dataset?.bereadShortcutRecording === 'true') return;
      const sendToAiBinding = resolveShortcut(
        'sendSelectionToAi',
        useVaultStore.getState().shortcutOverrides
      );
      if (!matchesShortcut(e, sendToAiBinding)) return;
      if (!activeFilePath) return;
      const container = scrollContainerRef.current;
      if (!container) return;
      if (fillQueue.size > 0) fillQueue.writeAll();

      const selection = window.getSelection();
      const selectedText = selection?.toString().trim() ?? '';
      if (!selectedText || !selection || selection.rangeCount === 0) return;
      if (
        !isNodeInsideContainer(selection.anchorNode, container) &&
        !isNodeInsideContainer(selection.focusNode, container)
      ) {
        return;
      }

      e.preventDefault();
      const lineRange = resolveSelectionLineRange(
        selection.getRangeAt(0),
        useVaultStore.getState().content,
        getLiveLineByteIndex()
      );
      const fileName = activeFilePath.split('/').pop() ?? activeFilePath;
      addContextChip({
        id: lineRange
          ? `selection:${activeFilePath}:${lineRange.startLine}-${lineRange.endLine}`
          : `selection:${activeFilePath}:${selectedText.slice(0, 80)}`,
        kind: 'selection',
        label: lineRange
          ? formatLineLabel(fileName, lineRange.startLine, lineRange.endLine)
          : `${fileName} selection`,
        path: activeFilePath,
        ...(lineRange ? { startLine: lineRange.startLine, endLine: lineRange.endLine } : {}),
        excerpt: selectedText.slice(0, 800),
      });
      onOpenAiSidebar();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeFilePath, addContextChip, fillQueue, onOpenAiSidebar, getLiveLineByteIndex]);

  const handleReadingPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) {
      pointerDownRef.current = null;
      return;
    }
    pointerDownRef.current = { x: e.clientX, y: e.clientY };
    const targetEl = getEventTargetElement(e.target);
    if (textSelPillRef.current && targetEl && !targetEl.closest('.beread-text-sel-pill')) {
      setTextSelPill(null);
    }
  }, []);

  const scrollToInDocumentAnchor = useCallback(
    (rawHref: string): boolean => {
      const rawFragment = rawHref.startsWith('#') ? rawHref.slice(1) : rawHref;
      const articleEl = articleRef.current;
      if (!rawFragment || !articleEl || !scrollContainerRef.current) return false;
      const decodedId = safeDecodeUriComponent(rawFragment);
      const target = findElementByIdsInArticle(
        articleEl,
        [decodedId, rawFragment, slugifyHeading(decodedId)],
        fillQueue
      );
      if (!target) return false;
      scrollReadingTo(target, { align: 'start', marginPx: 72 });
      return true;
    },
    [fillQueue, scrollReadingTo]
  );

  const openMarkdownPathAtHash = useCallback(
    (resolvedPath: string, rawHref: string, newTab: boolean) => {
      const headingSlug = decodeHashHeadingSlug(rawHref);
      if (headingSlug) {
        void useVaultStore.getState().openFileAtTarget(resolvedPath, {
          headingSlug,
          ...(newTab ? { newTab: true } : {}),
        });
      } else if (newTab) {
        void selectFile(resolvedPath, { newTab: true });
      } else {
        void selectFile(resolvedPath);
      }
    },
    [selectFile]
  );

  const openRelativeMarkdownHref = useCallback(
    (rawHref: string, options?: { newTab?: boolean; baseFilePath?: string }) => {
      const sourceFilePath = options?.baseFilePath || activeFilePath;
      if (!sourceFilePath) return;
      const resolved = resolveRelativeMarkdownLink(rawHref, sourceFilePath, vaultPath);
      if (resolved) openMarkdownPathAtHash(resolved, rawHref, Boolean(options?.newTab));
    },
    [activeFilePath, vaultPath, openMarkdownPathAtHash]
  );

  const openWikilinkAnchor = useCallback(
    (anyLink: Element, newTab: boolean) => {
      const target = anyLink.getAttribute('data-wikilink-target') ?? '';
      const heading = anyLink.getAttribute('data-wikilink-heading') ?? '';
      const baseFilePath = getEnclosingEmbedPath(anyLink) || activeFilePath || '';
      const state = useVaultStore.getState();
      const resolved = resolveWikilinkTarget(target, heading, state.tree, baseFilePath, vaultPath);
      if (resolved.exists && resolved.path) {
        if (resolved.path === activeFilePath && resolved.headingSlug) {
          const articleEl = articleRef.current;
          const headingEl = articleEl
            ? findHeadingBySlugInArticle(articleEl, resolved.headingSlug, fillQueue)
            : null;
          if (headingEl) {
            pendingAnchorRef.current = null;
            scrollReadingTo(headingEl, { align: 'start' });
            flashReadingTargetElement(headingEl, 1500);
            setActiveHeadingId(headingEl.id || resolved.headingSlug);
          } else {
            state.requestScrollTarget({ path: activeFilePath, headingSlug: resolved.headingSlug });
          }
        } else {
          const targetOpts: { headingSlug?: string; newTab?: boolean } = {};
          if (resolved.headingSlug) targetOpts.headingSlug = resolved.headingSlug;
          if (newTab) targetOpts.newTab = true;
          void state.openFileAtTarget(
            resolved.path,
            Object.keys(targetOpts).length > 0 ? targetOpts : undefined
          );
        }
      } else if (!resolved.exists && resolved.suggestedCreateRelPath) {
        void (newTab
          ? state.createNote(resolved.suggestedCreateRelPath, { newTab: true })
          : state.createNote(resolved.suggestedCreateRelPath));
      }
    },
    [activeFilePath, vaultPath, fillQueue, scrollReadingTo]
  );

  const handleReadingMouseDown = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (e.button !== 1 || !activeFilePath) return;
      const targetEl = getEventTargetElement(e.target);
      if (!targetEl) return;
      if (targetEl.closest('.beread-embed-open-btn')) {
        e.preventDefault();
        return;
      }
      const anyLink = targetEl.closest('a');
      if (!anyLink) return;
      const mdLink = targetEl.closest('a[data-beread-md-link]');
      const rawAnchorHref = (anyLink.getAttribute('href') ?? '').trim();
      const isLocalFileMdLink =
        isSafeLocalFileUrl(rawAnchorHref) &&
        isMarkdownFilePath(decodeFileUrlToPosixPath(rawAnchorHref) ?? '');
      if (isWikilinkAnchor(anyLink) || Boolean(mdLink?.closest('.beread-prose')) || isLocalFileMdLink) {
        e.preventDefault();
      }
    },
    [activeFilePath]
  );

  const openExternalUrl = useCallback((url: string) => {
    const fallbackOpen = () => {
      if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer');
    };
    if (isTauriRuntime()) {
      void import('@tauri-apps/plugin-opener')
        .then(({ openUrl }) => openUrl(url))
        .catch(fallbackOpen);
    } else {
      fallbackOpen();
    }
  }, []);

  const openFileUrlHref = useCallback(
    (rawHref: string, newTab: boolean) => {
      const absPath = decodeFileUrlToPosixPath(rawHref);
      if (!absPath) return;
      if (isMarkdownFilePath(absPath)) {
        openMarkdownPathAtHash(absPath, rawHref, newTab);
      } else {
        const vaultState = useVaultStore.getState();
        const fileName = absPath.split('/').pop() ?? absPath;
        void vaultState.revealInFinder(absPath).catch(() => {
          vaultState.notifyStatus(`无法在 Finder 中定位：${fileName}`);
        });
      }
    },
    [openMarkdownPathAtHash]
  );

  const handleReadingAuxClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (e.button !== 1 || !activeFilePath) return;
      const targetEl = getEventTargetElement(e.target);
      if (!targetEl) return;

      const embedOpenBtn = targetEl.closest('.beread-embed-open-btn');
      if (embedOpenBtn) {
        e.preventDefault();
        openWikilinkAnchor(embedOpenBtn, true);
        return;
      }

      const anyLink = targetEl.closest('a');
      if (!anyLink) return;
      if (isWikilinkAnchor(anyLink)) {
        e.preventDefault();
        openWikilinkAnchor(anyLink, true);
        return;
      }

      const mdLink = targetEl.closest('a[data-beread-md-link]');
      if (mdLink?.closest('.beread-prose')) {
        const rawHref = mdLink.getAttribute('data-beread-md-link') ?? mdLink.getAttribute('href') ?? '';
        if (rawHref) {
          e.preventDefault();
          openRelativeMarkdownHref(rawHref, { newTab: true, baseFilePath: getEnclosingEmbedPath(mdLink) });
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
      } else if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) {
        openExternalUrl(trimmed);
      } else if (isSafeLocalFileUrl(trimmed)) {
        openFileUrlHref(trimmed, false);
      } else if (activeFilePath && isRelativeMarkdownLink(trimmed)) {
        openRelativeMarkdownHref(trimmed);
      }
    },
    [activeFilePath, openExternalUrl, openFileUrlHref, openRelativeMarkdownHref, scrollToInDocumentAnchor]
  );

  const handleReadingClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!activeFilePath) return;
      const targetEl = getEventTargetElement(e.target);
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
        if (isWikilinkAnchor(anyLink)) {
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
        if (mdLink?.closest('.beread-prose')) {
          const rawHref = mdLink.getAttribute('data-beread-md-link') ?? mdLink.getAttribute('href') ?? '';
          if (rawHref) {
            e.preventDefault();
            const embedBase = getEnclosingEmbedPath(mdLink);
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
        } else if (isSafeLocalFileUrl(trimmedHref)) {
          e.preventDefault();
          openFileUrlHref(trimmedHref, openInNewTab);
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
            copyBtn.dataset.bereadCopyPrevLabel = copyBtn.textContent ?? '复制';
          }
          const prevTimer = Number(copyBtn.dataset.bereadCopyTimerId ?? '');
          if (Number.isFinite(prevTimer) && prevTimer > 0) window.clearTimeout(prevTimer);
          copyBtn.textContent = '已复制';
          copyBtn.setAttribute('data-copied', 'true');
          copyBtn.dataset.bereadCopyTimerId = String(
            window.setTimeout(() => {
              if (copyBtn.isConnected) {
                copyBtn.textContent = copyBtn.dataset.bereadCopyPrevLabel ?? '复制';
                copyBtn.removeAttribute('data-copied');
              }
              delete copyBtn.dataset.bereadCopyTimerId;
            }, 1500)
          );
        });
        return;
      }

      // 1c. Foldable callout toggle (pure UI state, preserved across chunk hash changes).
      const calloutTitle = targetEl.closest(
        '.beread-callout[data-callout-foldable="true"] > .beread-callout-title'
      );
      if (calloutTitle instanceof HTMLElement && calloutTitle.parentElement instanceof HTMLElement) {
        const calloutEl = calloutTitle.parentElement;
        e.preventDefault();
        e.stopPropagation();
        const nextCollapsed = calloutEl.getAttribute('data-callout-collapsed') !== 'true';
        calloutEl.setAttribute('data-callout-collapsed', nextCollapsed ? 'true' : 'false');
        const calloutKey = getFoldableElementKey(
          calloutEl,
          articleRef.current,
          'callout',
          '.beread-prose .beread-callout[data-callout-foldable="true"]',
          getFoldableCalloutLabel
        );
        foldedCalloutsRef.current.set(calloutKey, nextCollapsed);
        return;
      }

      const down = pointerDownRef.current;
      pointerDownRef.current = null;
      const wasDrag = down !== null && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
      const selection = window.getSelection();
      const hasNonCollapsedSelection = Boolean(
        selection && !selection.isCollapsed && selection.toString().trim().length > 0
      );

      // 2. Nested list folding (preserved across chunk hash changes).
      if (
        !wasDrag &&
        !hasNonCollapsedSelection &&
        !targetEl.closest(
          '.beread-s1-capsule, .beread-s1-margin-dot, .beread-text-sel-pill, .beread-html-block'
        )
      ) {
        const foldableLi = findFoldableLiAtPoint(articleRef.current, targetEl, e.clientX, e.clientY);
        if (foldableLi) {
          const isFolded = foldableLi.getAttribute('data-folded') === 'true';
          const foldKey = getFoldableElementKey(
            foldableLi,
            articleRef.current,
            'li',
            '.beread-prose li.beread-li-foldable',
            getFoldableListItemLabel
          );
          if (isFolded) {
            foldableLi.removeAttribute('data-folded');
            foldedListItemsRef.current.delete(foldKey);
          } else {
            foldableLi.setAttribute('data-folded', 'true');
            foldedListItemsRef.current.add(foldKey);
          }
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      // 3. Ignore clicks inside HTML blocks, overlays, or diff controls.
      if (
        justFinishedEdgeDragRef.current ||
        targetEl.closest(
          '.beread-html-block, .beread-s1-capsule, .beread-text-sel-pill, .beread-s1-margin-dot, .beread-spotlight-edge-handle, .beread-edge-resize-badge, .beread-ai-mod-gutter, button, input, textarea, select'
        )
      ) {
        return;
      }

      // 4. Do not dismiss spotlight when user dragged or highlighted text.
      if (wasDrag || hasNonCollapsedSelection) return;

      // 5. Clicking outside capsule dismisses active spotlight.
      if (capsuleOpen || spotlightTargets.length > 0 || attachedQuote) {
        clearSpotlightAndCapsule();
      }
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
    ]
  );

  const handleCommitTextEdit = useCallback(
    (patch: SurgicalPatchRequest, label: string) =>
      // Return the promise so HtmlBlockElement can roll back on failure.
      applyHtmlBlockPatch(patch, label)
        .then(() => {
          if (isMountedRef.current) showToast(label || 'Saved surgical edit');
        })
        .catch((err) => {
          if (isMountedRef.current) showToast(formatSurgicalPatchError(err), 'error');
          throw err;
        }),
    [applyHtmlBlockPatch, showToast]
  );

  const handleAskAiForBlock = useCallback(
    (slice: HtmlBlockSlice, focusedNodeText?: string | null) => {
      if (!activeFilePath) return;
      addContextChip(buildHtmlBlockChip(activeFilePath, slice, focusedNodeText));
      onOpenAiSidebar();
    },
    [activeFilePath, addContextChip, onOpenAiSidebar]
  );

  const handleTextSelectionAction = useCallback(
    (presetPrompt?: string) => {
      const pill = textSelPillRef.current;
      if (!pill) return;
      if (useAgentStore.getState().isStreaming) {
        showToast('AI 正在回复中，请稍候或先停止当前任务', 'info');
        return;
      }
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
      if (!presetPrompt) {
        setCapsuleInputResetSeq((n) => n + 1);
        setCapsuleFocusSeq((n) => n + 1);
        return;
      }
      if (dispatchCapsulePrompt(presetPrompt, [], pill.text, pillRange)) {
        setCapsuleInputResetSeq((n) => n + 1);
      }
    },
    [dispatchCapsulePrompt, openCapsuleForSelection, showToast]
  );

  const handleCreateNewNote = useCallback(() => {
    const existing = new Set(useVaultStore.getState().tree.map((n) => n.name.toLowerCase()));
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
      if (isMountedRef.current) {
        showToast(`Failed to create note: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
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

  if (!activeFilePath) {
    return (
      <div className="beread-empty-state">
        <span>选择一篇 Markdown 文档开始阅读</span>
        <div className="beread-empty-state-actions">
          <button type="button" className="beread-open-folder-btn" onClick={() => void openFolderPicker()}>
            打开文件夹
          </button>
          <button type="button" className="beread-open-folder-btn" onClick={handleCreateNewNote}>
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
  const capsuleTargetKind = resolveSpotlightTargetKind(spotlightTargets);

  const activeSpotlightBox =
    isEdgeResizing && liveEdgeBoxRef.current ? liveEdgeBoxRef.current : spotlightBox;
  const isSpotlightLocked = !isLassoDragging && spotlightTargets.length > 0 && activeSpotlightBox !== null;
  const spotlightBoxStyle = activeSpotlightBox
    ? {
        left: `${activeSpotlightBox.left}px`,
        top: `${activeSpotlightBox.top}px`,
        width: `${activeSpotlightBox.width}px`,
        height: `${activeSpotlightBox.height}px`,
      }
    : undefined;

  return (
    <>
      <div
        className="beread-reading-scroll"
        ref={scrollContainerRef}
        data-surface-mode="read"
        data-render-complete={isRenderComplete ? 'true' : undefined}
        onScroll={handleScroll}
        onWheel={handleReadingWheel}
        onTouchStart={cancelPendingScrollRestore}
        onTouchMove={handleReadingTouchMove}
        onPointerDownCapture={() => {
          if (fillQueue.size > 0) fillQueue.writeAll();
          markViewportPaneInteracted('reading');
        }}
        onPointerDown={(e) => handleScrollMarqueeDown(e, 'pointer')}
        onMouseDown={(e) => handleScrollMarqueeDown(e, 'mouse')}
      >
        <article
          ref={articleRef}
          className={`beread-reading-column${spotlightTargets.length > 0 ? ' has-spotlight' : ''}${capsuleOpen ? ' has-s1-capsule' : ''}`}
          data-surface-mode="read"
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
                style={spotlightBoxStyle}
                aria-hidden="true"
              />
              <div
                ref={spotlightFrameRef}
                className={`beread-spotlight-frame${isCapsuleTurnStreaming ? ' is-thinking' : ''}${isEdgeResizing ? ' is-resizing' : ''}${isSpotlightSnapping ? ' is-snapping' : ''}`}
                style={spotlightBoxStyle}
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
                  {isCapsuleTurnStreaming &&
                    SPOTLIGHT_ORBIT_RECTS.map((orbit) => (
                      <rect
                        key={orbit.className}
                        className={orbit.className}
                        x="0"
                        y="0"
                        width="100%"
                        height="100%"
                        rx="12"
                        ry="12"
                        fill="none"
                        strokeWidth={orbit.strokeWidth}
                        strokeLinecap="round"
                        pathLength={100}
                        strokeDasharray={orbit.strokeDasharray}
                      />
                    ))}
                </svg>
                {lockPulseSeq > 0 && (
                  <div key={lockPulseSeq} className="beread-spotlight-pulse" aria-hidden="true" />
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
                  onPointerDown={(e) => handleSpotlightEdgePointerDown('bottom', e)}
                >
                  <span className="beread-spotlight-edge-grip" />
                </div>
                {isEdgeResizing && edgeResizeEdge && (
                  <div className={`beread-edge-resize-badge is-${edgeResizeEdge}`} aria-live="polite">
                    <span className="beread-edge-resize-badge-dot" aria-hidden="true" />
                    <span ref={edgeResizeBadgeTextRef}>{`已覆盖 ${liveEdgeCountRef.current || edgeResizeCount} 个块`}</span>
                  </div>
                )}
              </div>
            </>
          )}

          <ReadingDocumentBody
            itemBatches={itemBatches}
            trailingRemoved={renderPlan.trailingRemoved}
            footnotesHtml={footnotesHtml}
            isRenderComplete={isRenderComplete}
            activeFilePath={activeFilePath}
            proseDocKey={proseDocKey}
            fillQueue={fillQueue}
            onProseHtmlApplied={handleProseHtmlApplied}
            renderModifiedWrapper={renderModifiedWrapper}
            resolveAssetUrl={resolveAssetUrl}
            onCommitTextEdit={handleCommitTextEdit}
            onAskAiForBlock={handleAskAiForBlock}
            onOpenShadowLink={handleOpenShadowLink}
          />

          <MarginDotOverlay
            ref={marginDotHandleRef}
            onSelectTarget={handleMarginDotSelectTarget}
          />

          {textSelPill && (
            <div
              className="beread-text-sel-pill"
              style={{ top: `${textSelPill.top}px`, left: `${textSelPill.left}px` }}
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
                onClick={() => handleTextSelectionAction()}
              >
                <SparklesAiIcon size={13} />
                <span>问 AI</span>
              </button>
              <span className="beread-text-sel-sep" aria-hidden="true" />
              <button
                type="button"
                className="beread-text-sel-btn"
                onClick={() => handleTextSelectionAction('请改写所选内容，使其表达更清晰自然。')}
              >
                改写
              </button>
              <span className="beread-text-sel-sep" aria-hidden="true" />
              <button
                type="button"
                className="beread-text-sel-btn"
                onClick={() => handleTextSelectionAction('请用简洁易懂的语言解释所选内容。')}
              >
                解释
              </button>
              <span className="beread-text-sel-sep" aria-hidden="true" />
              <button
                type="button"
                className="beread-text-sel-btn"
                onClick={() => handleTextSelectionAction(TEXT_SEL_TO_VISUAL_CARD_PROMPT)}
              >
                转视觉卡
              </button>
            </div>
          )}

          {capsuleOpen &&
            (spotlightTargets.length > 0 || attachedQuote.length > 0 || Boolean(capsuleActiveTurnId)) && (
              <SpotlightCapsule
                top={capsuleTop}
                isHiddenForResize={isEdgeResizing || isLassoDragging}
                headerTitle={capsuleHeaderTitle}
                attachedQuote={attachedQuote}
                targetKind={capsuleTargetKind}
                capsuleTurnId={capsuleActiveTurnId}
                isCapsuleTurnStreaming={isCapsuleTurnStreaming}
                focusSeq={capsuleFocusSeq}
                resetSeq={capsuleInputResetSeq}
                onClose={clearSpotlightAndCapsule}
                onOpenInFullPanel={handleOpenCapsuleInFullPanel}
                onSubmitPrompt={dispatchCapsulePrompt}
              />
            )}
        </article>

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

      <style>{READING_CURSOR_SYNC_CSS}</style>

      {debounceMs === 0 && inPageFind.open && <style>{READING_FIND_HIGHLIGHT_CSS}</style>}

      {debounceMs === 0 && (
        <InPageFindBar
          open={inPageFind.open}
          showReplace={inPageFind.showReplace}
          seedQuery={inPageFind.seedQuery}
          openSeq={inPageFind.openSeq}
          canReplace={false}
          matchCount={findMatchCount}
          activeMatchIndex={findActiveIndex}
          query={findQuery}
          replaceText=""
          caseSensitive={findCaseSensitive}
          onQueryChange={handleFindQueryChange}
          onReplaceTextChange={NOOP_STRING}
          onToggleCaseSensitive={handleToggleFindCaseSensitive}
          onToggleReplace={() => setInPageFindReplace(!inPageFind.showReplace)}
          onFindNext={handleFindNext}
          onFindPrev={handleFindPrev}
          onReplaceCurrent={NOOP}
          onReplaceAll={NOOP}
          onClose={handleCloseFind}
        />
      )}
    </>
  );
};

export const ReadingSurface = React.memo(ReadingSurfaceInner);
ReadingSurface.displayName = 'ReadingSurface';
