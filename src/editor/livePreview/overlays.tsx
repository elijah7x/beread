import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import {
  Bold,
  Check,
  Code,
  Copy,
  ExternalLink,
  FileText,
  Hash,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  Minus,
  Quote,
  Sigma,
  Strikethrough,
  Table,
  Trash2,
  Unlink,
  Workflow,
  FileCode2,
  Info,
  X,
} from 'lucide-react';
import {
  toggleBlockquote,
  toggleHeadingLevel,
  toggleInlineWrap,
  type HeadingLevel,
} from './commands';
import { resolveLocalAssetUrl } from '../../services/bridge';
import { useVaultStore } from '../../stores/vaultStore';
import { isEscapeDismissEvent } from '../../utils/overlayUtils';
import { SparklesAiIcon } from '../../components/ChromeIcons';
import { t as translate, useI18n } from '../../i18n';
import {
  formatShortcutTooltip,
  resolveShortcut,
} from '../../utils/shortcuts';

/* ==========================================================================
   Slash Menu Definitions & Filtering
   ========================================================================== */

export interface SlashMenuItem {
  id: string;
  label: string;
  keywords: string[];
  description: string;
  icon: string;
  apply: (view: EditorView, slashFrom: number, slashTo: number) => void;
}

function replaceSlashRange(
  view: EditorView,
  slashFrom: number,
  slashTo: number,
  insert: string,
  cursorOffset = insert.length
): void {
  const clampedOffset = Math.max(0, Math.min(insert.length, cursorOffset));
  view.dispatch({
    changes: { from: slashFrom, to: slashTo, insert },
    selection: EditorSelection.cursor(slashFrom + clampedOffset),
    scrollIntoView: true,
    userEvent: 'input',
  });
  view.focus();
}

function createSlashItem(
  id: string,
  labelZh: string,
  labelEn: string,
  keywords: string[],
  descriptionZh: string,
  descriptionEn: string,
  insert: string | (() => string),
  cursorOffset?: number
): SlashMenuItem {
  return {
    id,
    get label() {
      return translate(labelZh, labelEn);
    },
    keywords: [...keywords, labelZh, labelEn],
    get description() {
      return translate(descriptionZh, descriptionEn);
    },
    icon: id,
    apply: (view, from, to) => {
      const text = typeof insert === 'function' ? insert() : insert;
      replaceSlashRange(view, from, to, text, cursorOffset);
    },
  };
}

export const SLASH_MENU_ITEMS: SlashMenuItem[] = [
  createSlashItem('h1', '标题 1', 'Heading 1', ['h1', 'heading', 'title', 'biaoti', '#'], '大号主标题', 'Large section heading', '# '),
  createSlashItem('h2', '标题 2', 'Heading 2', ['h2', 'heading', 'subtitle', 'biaoti', '##'], '章节标题', 'Medium section heading', '## '),
  createSlashItem('h3', '标题 3', 'Heading 3', ['h3', 'heading', 'subheading', 'biaoti', '###'], '小节标题', 'Small subsection heading', '### '),
  createSlashItem('task', '待办列表', 'Task List', ['todo', 'task', 'checkbox', 'check', 'daiban', '[]'], '带勾选框的任务清单', 'Checklist with checkboxes', '- [ ] '),
  createSlashItem('bullet', '无序列表', 'Bullet List', ['ul', 'bullet', 'list', 'liebiao', '-'], '圆点项目列表', 'Bulleted item list', '- '),
  createSlashItem('ordered', '有序列表', 'Numbered List', ['ol', 'ordered', 'number', 'list', 'liebiao', '1.'], '自动编号列表', 'Auto-numbered list', '1. '),
  createSlashItem(
    'table',
    '表格 3x3',
    'Table 3x3',
    ['table', 'grid', 'biaoge', '3x3', '|'],
    '插入 3 列 Markdown 表格',
    'Insert a 3-column Markdown table',
    () =>
      translate(
        '| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |',
        '| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |'
      ),
    2
  ),
  createSlashItem('code', '代码块', 'Code Block', ['code', 'fence', 'snippet', 'daima', '```'], '语法高亮多行代码', 'Syntax-highlighted fenced code', '```\n\n```', 4),
  createSlashItem('callout', '提示框 Callout', 'Callout', ['callout', 'admonition', 'note', 'tip', 'tishi', 'alert'], '高亮标注提示块', 'Highlighted note or tip block', '> [!note] \n> ', 10),
  createSlashItem('quote', '引用块', 'Quote', ['quote', 'blockquote', 'yinyong', '>'], '引用文本或摘录', 'Blockquote or excerpt', '> '),
  createSlashItem('hr', '分割线', 'Divider', ['hr', 'divider', 'line', 'rule', 'fengexian', '---'], '水平内容分隔线', 'Horizontal divider rule', '---\n'),
  createSlashItem('math', '数学公式块', 'Math Block', ['math', 'latex', 'katex', 'formula', 'gongshi', '$$'], 'LaTeX 块级数学公式', 'LaTeX block equation', '$$\n\n$$', 3),
  createSlashItem(
    'mermaid',
    'Mermaid 图表',
    'Mermaid Diagram',
    ['mermaid', 'diagram', 'chart', 'flow', 'tubiao'],
    '流程图、时序图与架构图',
    'Flowcharts, sequence & architecture diagrams',
    () =>
      translate(
        '```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```',
        '```mermaid\ngraph TD\n  A[Start] --> B[End]\n```'
      ),
    11
  ),
];

export function filterSlashItems(query: string): SlashMenuItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return SLASH_MENU_ITEMS;
  return SLASH_MENU_ITEMS.filter((item) => {
    if (item.label.toLowerCase().includes(q)) return true;
    if (item.id.toLowerCase().includes(q)) return true;
    if (item.description.toLowerCase().includes(q)) return true;
    return item.keywords.some((kw) => kw.toLowerCase().includes(q));
  });
}

const SLASH_ICON_MAP: Record<
  string,
  React.ComponentType<{ size?: number; strokeWidth?: number }>
> = {
  h1: Heading1,
  h2: Heading2,
  h3: Heading3,
  task: ListTodo,
  bullet: List,
  ordered: ListOrdered,
  table: Table,
  code: FileCode2,
  callout: Info,
  quote: Quote,
  hr: Minus,
  math: Sigma,
  mermaid: Workflow,
};

function renderSlashIcon(icon: string): React.ReactNode {
  const Icon = SLASH_ICON_MAP[icon] ?? Code;
  return <Icon size={15} strokeWidth={1.8} />;
}

/* ==========================================================================
   Shared Viewport Positioning Helpers
   ========================================================================== */

const VIEWPORT_MARGIN = 12;
const TOP_CLEARANCE = Math.max(VIEWPORT_MARGIN, 58);

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function getVisibleRect(selector: string): DOMRect | null {
  if (typeof document === 'undefined') return null;
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}

function getOverlayBounds(): {
  minLeft: number;
  maxRight: number;
  minTop: number;
  maxBottom: number;
} {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;

  let minLeft = VIEWPORT_MARGIN;
  let maxRight = vw - VIEWPORT_MARGIN;
  let minTop = TOP_CLEARANCE;
  let maxBottom = vh - VIEWPORT_MARGIN;

  const containerRect =
    getVisibleRect('.beread-live-preview-host') ??
    getVisibleRect('.beread-editor-viewport');

  if (containerRect) {
    const visibleLeft = Math.max(0, containerRect.left);
    const visibleRight = Math.min(vw, containerRect.right);
    const visibleTop = Math.max(0, containerRect.top);
    const visibleBottom = Math.min(vh, containerRect.bottom);

    if (visibleRight - visibleLeft > VIEWPORT_MARGIN * 2) {
      minLeft = Math.max(VIEWPORT_MARGIN, visibleLeft + VIEWPORT_MARGIN);
      maxRight = Math.min(vw - VIEWPORT_MARGIN, visibleRight - VIEWPORT_MARGIN);
    }
    if (visibleBottom - visibleTop > VIEWPORT_MARGIN * 2) {
      minTop = Math.max(TOP_CLEARANCE, visibleTop + VIEWPORT_MARGIN);
      maxBottom = Math.min(vh - VIEWPORT_MARGIN, visibleBottom - VIEWPORT_MARGIN);
    }
  }

  const findBarRect = getVisibleRect('.beread-find-bar');
  if (findBarRect) {
    const overlapsHorizontally =
      findBarRect.right > minLeft && findBarRect.left < maxRight;
    if (overlapsHorizontally && findBarRect.bottom < maxBottom) {
      minTop = Math.max(minTop, findBarRect.bottom + 8);
    }
  }

  return { minLeft, maxRight, minTop, maxBottom };
}

export function computeAnchoredPosition(
  anchorRect: DOMRect,
  boxWidth: number,
  boxHeight: number,
  preferAbove: boolean,
  gap = 8,
  align: 'center' | 'start' = 'center'
): { left: number; top: number; placement: 'above' | 'below' } {
  const { minLeft, maxRight, minTop, maxBottom } = getOverlayBounds();

  const rawLeft =
    align === 'start'
      ? anchorRect.left
      : anchorRect.left + anchorRect.width / 2 - boxWidth / 2;
  const left = clamp(rawLeft, minLeft, maxRight - boxWidth);

  const aboveTop = anchorRect.top - boxHeight - gap;
  const belowTop = anchorRect.bottom + gap;

  let placement: 'above' | 'below' = preferAbove ? 'above' : 'below';
  if (preferAbove) {
    if (aboveTop < minTop && belowTop + boxHeight <= maxBottom) {
      placement = 'below';
    }
  } else {
    if (belowTop + boxHeight > maxBottom && aboveTop >= minTop) {
      placement = 'above';
    }
  }

  const rawTop = placement === 'above' ? aboveTop : belowTop;
  const top = clamp(rawTop, minTop, maxBottom - boxHeight);

  return { left, top, placement };
}

const preventMouseDownBlur = (e: React.MouseEvent) => {
  e.preventDefault();
};

interface AnchoredOverlayOptions {
  active: boolean;
  anchorRect: DOMRect | null;
  fallbackWidth: number;
  fallbackHeight: number;
  preferAbove: boolean;
  gap: number;
  align: 'center' | 'start';
  extraDep?: unknown;
}

function useOverlayReposition(
  overlayRef: React.RefObject<HTMLElement | null>,
  {
    active,
    anchorRect,
    fallbackWidth,
    fallbackHeight,
    preferAbove,
    gap,
    align,
    extraDep,
  }: AnchoredOverlayOptions
): { left: number; top: number } {
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const recompute = useCallback(() => {
    if (!anchorRect) return;
    const el = overlayRef.current;
    const width = el?.offsetWidth || fallbackWidth;
    const height = el?.offsetHeight || fallbackHeight;
    const next = computeAnchoredPosition(anchorRect, width, height, preferAbove, gap, align);
    setPos((prev) =>
      prev.left === next.left && prev.top === next.top
        ? prev
        : { left: next.left, top: next.top }
    );
  }, [overlayRef, anchorRect, fallbackWidth, fallbackHeight, preferAbove, gap, align]);

  useLayoutEffect(() => {
    if (!active) return;
    recompute();
  }, [active, recompute, extraDep]);

  useEffect(() => {
    if (!active) return;
    window.addEventListener('resize', recompute);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(recompute);
      const host = document.querySelector<HTMLElement>('.beread-live-preview-host');
      const viewport = document.querySelector<HTMLElement>('.beread-editor-viewport');
      const findBar = document.querySelector<HTMLElement>('.beread-find-bar');
      if (host) ro.observe(host);
      if (viewport && viewport !== host) ro.observe(viewport);
      if (findBar) ro.observe(findBar);
      if (overlayRef.current) ro.observe(overlayRef.current);
    }

    return () => {
      window.removeEventListener('resize', recompute);
      ro?.disconnect();
    };
  }, [active, overlayRef, recompute]);

  return pos;
}

function useDismissOnOutsideAndEscape(
  active: boolean,
  overlayRef: React.RefObject<HTMLElement | null>,
  onDismiss: (() => void) | undefined,
  options?: { escape?: boolean; stopEscape?: boolean }
): void {
  const handleEscape = options?.escape ?? true;
  const stopEscape = options?.stopEscape ?? false;

  useEffect(() => {
    if (!active || !onDismiss) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (overlayRef.current && (!target || !overlayRef.current.contains(target))) {
        onDismiss();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEscapeDismissEvent(e)) {
        if (stopEscape) {
          e.preventDefault();
          e.stopPropagation();
        }
        onDismiss();
      }
    };
    const handleWindowBlur = () => {
      onDismiss();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    if (handleEscape) {
      document.addEventListener('keydown', handleKeyDown, true);
    }
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      if (handleEscape) {
        document.removeEventListener('keydown', handleKeyDown, true);
      }
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [active, overlayRef, onDismiss, handleEscape, stopEscape]);
}

/* ==========================================================================
   BubbleToolbar
   ========================================================================== */

export interface BubbleToolbarProps {
  view: EditorView | null;
  rect: DOMRect | null;
  onOpenLinkPopover: () => void;
  onSendToAi?: () => void;
  onClose?: () => void;
}

function countConsecutive(text: string, start: number, step: -1 | 1, ch: string): number {
  let count = 0;
  for (let i = start; i >= 0 && i < text.length && text[i] === ch; i += step) {
    count += 1;
  }
  return count;
}

function hasInlineWrap(view: EditorView, marker: string): boolean {
  const { from, to } = view.state.selection.main;
  const mLen = marker.length;
  if (from === to) return false;
  const selected = view.state.doc.sliceString(from, to);
  if (
    selected.length >= mLen * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker)
  ) {
    if (marker !== '*') return true;
    const leftCount = countConsecutive(selected, 0, 1, '*');
    const rightCount = countConsecutive(selected, selected.length - 1, -1, '*');
    if (leftCount % 2 === 1 && rightCount % 2 === 1) return true;
  }
  if (from >= mLen && to + mLen <= view.state.doc.length) {
    const before = view.state.doc.sliceString(from - mLen, from);
    const after = view.state.doc.sliceString(to, to + mLen);
    if (before === marker && after === marker) {
      if (marker !== '*') return true;
      const startLine = view.state.doc.lineAt(from);
      const leftCount = countConsecutive(startLine.text, from - startLine.from - 1, -1, '*');
      const endLine = view.state.doc.lineAt(to);
      const rightCount = countConsecutive(endLine.text, to - endLine.from, 1, '*');
      return leftCount % 2 === 1 && rightCount % 2 === 1;
    }
  }
  return false;
}

function getCurrentHeadingLevel(view: EditorView): HeadingLevel {
  const line = view.state.doc.lineAt(view.state.selection.main.from);
  const match = line.text.match(/^[ \t]{0,3}(#{1,6})(?:[ \t]+|$)/);
  if (!match) return 0;
  return match[1].length as HeadingLevel;
}

function isSelectionQuoted(view: EditorView): boolean {
  const line = view.state.doc.lineAt(view.state.selection.main.from);
  return /^[ \t]*>[ \t]?/.test(line.text);
}

const INLINE_FORMAT_BUTTONS: ReadonlyArray<{
  marker: string;
  titleZh: string;
  titleEn: string;
  ariaLabelZh: string;
  ariaLabelEn: string;
  Icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
  strokeWidth: number;
}> = [
  { marker: '**', titleZh: '加粗 (⌘B)', titleEn: 'Bold (⌘B)', ariaLabelZh: '加粗', ariaLabelEn: 'Bold', Icon: Bold, strokeWidth: 2.2 },
  { marker: '*', titleZh: '斜体 (⌘I)', titleEn: 'Italic (⌘I)', ariaLabelZh: '斜体', ariaLabelEn: 'Italic', Icon: Italic, strokeWidth: 2 },
  { marker: '~~', titleZh: '删除线 (⌘⇧X)', titleEn: 'Strikethrough (⌘⇧X)', ariaLabelZh: '删除线', ariaLabelEn: 'Strikethrough', Icon: Strikethrough, strokeWidth: 2 },
  { marker: '`', titleZh: '行内代码', titleEn: 'Inline Code', ariaLabelZh: '行内代码', ariaLabelEn: 'Inline Code', Icon: Code, strokeWidth: 2 },
  { marker: '==', titleZh: '高亮 (⌘⇧H)', titleEn: 'Highlight (⌘⇧H)', ariaLabelZh: '高亮', ariaLabelEn: 'Highlight', Icon: Highlighter, strokeWidth: 2 },
];

export const BubbleToolbar: React.FC<BubbleToolbarProps> = ({
  view,
  rect,
  onOpenLinkPopover,
  onSendToAi,
  onClose,
}) => {
  const { t } = useI18n();
  const shortcutOverrides = useVaultStore((s) => s.shortcutOverrides);
  const sendToAiTooltip = formatShortcutTooltip(
    t('发送选中内容到 AI', 'Send selection to AI'),
    resolveShortcut('sendSelectionToAi', shortcutOverrides)
  );
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [dismissedRect, setDismissedRect] = useState<DOMRect | null>(null);

  const isDismissed = rect !== null && dismissedRect === rect;
  const isVisible = Boolean(view && rect && !isDismissed);

  const dismiss = useCallback(() => {
    if (rect) {
      setDismissedRect(rect);
    }
    onClose?.();
  }, [rect, onClose]);

  const pos = useOverlayReposition(toolbarRef, {
    active: isVisible,
    anchorRect: rect,
    fallbackWidth: onSendToAi ? 352 : 284,
    fallbackHeight: 36,
    preferAbove: true,
    gap: 10,
    align: 'center',
  });

  useDismissOnOutsideAndEscape(isVisible, toolbarRef, dismiss, { escape: true });

  if (!view || !rect || isDismissed) return null;

  const headingLevel = getCurrentHeadingLevel(view);
  const isQuote = isSelectionQuoted(view);

  const handleHeadingCycle = () => {
    const nextLevel: HeadingLevel =
      headingLevel < 3 ? ((headingLevel + 1) as HeadingLevel) : 0;
    toggleHeadingLevel(view, nextLevel);
  };

  return (
    <div
      ref={toolbarRef}
      className="beread-lp-bubble"
      role="toolbar"
      aria-label={t('文本格式工具栏', 'Text formatting toolbar')}
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onMouseDown={preventMouseDownBlur}
    >
      {INLINE_FORMAT_BUTTONS.map(({ marker, titleZh, titleEn, ariaLabelZh, ariaLabelEn, Icon, strokeWidth }) => {
        const active = hasInlineWrap(view, marker);
        return (
          <button
            key={marker}
            type="button"
            className={`beread-lp-bubble-btn${active ? ' is-active' : ''}`}
            title={t(titleZh, titleEn)}
            aria-label={t(ariaLabelZh, ariaLabelEn)}
            aria-pressed={active}
            onMouseDown={preventMouseDownBlur}
            onClick={() => toggleInlineWrap(view, marker)}
          >
            <Icon size={14} strokeWidth={strokeWidth} />
          </button>
        );
      })}

      <span className="beread-lp-bubble-sep" aria-hidden="true" />

      <button
        type="button"
        className="beread-lp-bubble-btn"
        title={t('链接 (⌘K)', 'Link (⌘K)')}
        aria-label={t('链接', 'Link')}
        onMouseDown={preventMouseDownBlur}
        onClick={onOpenLinkPopover}
      >
        <Link2 size={14} strokeWidth={2} />
      </button>

      <button
        type="button"
        className={`beread-lp-bubble-btn is-heading${headingLevel > 0 ? ' is-active' : ''}`}
        title={t('切换标题 H1 / H2 / H3', 'Cycle heading H1 / H2 / H3')}
        aria-label={t('切换标题层级', 'Cycle heading level')}
        aria-pressed={headingLevel > 0}
        onMouseDown={preventMouseDownBlur}
        onClick={handleHeadingCycle}
      >
        <span className="beread-lp-bubble-heading-label">
          {headingLevel >= 1 && headingLevel <= 3 ? `H${headingLevel}` : 'H'}
        </span>
      </button>

      <button
        type="button"
        className={`beread-lp-bubble-btn${isQuote ? ' is-active' : ''}`}
        title={t('引用块', 'Blockquote')}
        aria-label={t('引用块', 'Blockquote')}
        aria-pressed={isQuote}
        onMouseDown={preventMouseDownBlur}
        onClick={() => toggleBlockquote(view)}
      >
        <Quote size={14} strokeWidth={2} />
      </button>

      {onSendToAi && (
        <>
          <span className="beread-lp-bubble-sep" aria-hidden="true" />
          <button
            type="button"
            className="beread-lp-bubble-btn is-ai"
            title={sendToAiTooltip}
            aria-label={t('问 AI', 'Ask AI')}
            onMouseDown={preventMouseDownBlur}
            onClick={onSendToAi}
          >
            <SparklesAiIcon size={13} />
            <span>{t('问 AI', 'Ask AI')}</span>
          </button>
        </>
      )}
    </div>
  );
};

/* ==========================================================================
   Shared SuggestMenu (SlashMenu & WikilinkSuggestMenu)
   ========================================================================== */

interface SuggestMenuProps<T extends { id: string }> {
  active: boolean;
  anchorRect: DOMRect | null;
  items: T[];
  selectedIndex: number;
  className: string;
  ariaLabel: string;
  emptyText: string;
  fallbackWidth: number;
  minFallbackHeight: number;
  onHover: (idx: number) => void;
  onSelect: (item: T, idx: number) => void;
  onClose?: () => void;
  renderIcon: (item: T) => React.ReactNode;
  renderMeta: (item: T) => React.ReactNode;
}

function SuggestMenu<T extends { id: string }>({
  active,
  anchorRect,
  items,
  selectedIndex,
  className,
  ariaLabel,
  emptyText,
  fallbackWidth,
  minFallbackHeight,
  onHover,
  onSelect,
  onClose,
  renderIcon,
  renderMeta,
}: SuggestMenuProps<T>): React.ReactElement | null {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  const safeIndex =
    items.length === 0 ? -1 : ((selectedIndex % items.length) + items.length) % items.length;

  const pos = useOverlayReposition(menuRef, {
    active,
    anchorRect,
    fallbackWidth,
    fallbackHeight: Math.min(340, Math.max(minFallbackHeight, items.length * 42 + 12)),
    preferAbove: false,
    gap: 6,
    align: 'start',
  });

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: 'nearest' });
  }, [safeIndex]);

  useDismissOnOutsideAndEscape(active, menuRef, onClose, { escape: false });

  if (!active || !anchorRect) return null;

  return (
    <div
      ref={menuRef}
      className={className}
      role="listbox"
      aria-label={ariaLabel}
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onMouseDown={preventMouseDownBlur}
    >
      {items.length === 0 ? (
        <div className="beread-lp-slash-empty">{emptyText}</div>
      ) : (
        <div className="beread-lp-slash-list">
          {items.map((item, idx) => {
            const isActive = idx === safeIndex;
            return (
              <button
                key={item.id}
                ref={isActive ? activeItemRef : null}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`beread-lp-slash-item${isActive ? ' is-active' : ''}`}
                onMouseDown={preventMouseDownBlur}
                onMouseEnter={() => onHover(idx)}
                onClick={() => onSelect(item, idx)}
              >
                <span className="beread-lp-slash-icon" aria-hidden="true">
                  {renderIcon(item)}
                </span>
                <span className="beread-lp-slash-meta">{renderMeta(item)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ==========================================================================
   SlashMenu
   ========================================================================== */

export interface SlashMenuProps {
  view: EditorView | null;
  anchorRect: DOMRect | null;
  query: string;
  slashFrom: number;
  slashTo: number;
  selectedIndex: number;
  onSelectIndex: (idx: number) => void;
  onClose: () => void;
}

export const SlashMenu: React.FC<SlashMenuProps> = ({
  view,
  anchorRect,
  query,
  slashFrom,
  slashTo,
  selectedIndex,
  onSelectIndex,
  onClose,
}) => {
  const { t, resolvedLocale } = useI18n();
  const items = useMemo(() => filterSlashItems(query), [query, resolvedLocale]);

  return (
    <SuggestMenu
      active={Boolean(view && anchorRect)}
      anchorRect={anchorRect}
      items={items}
      selectedIndex={selectedIndex}
      className="beread-lp-slash-menu"
      ariaLabel={t('插入块', 'Insert block')}
      emptyText={t('没有匹配的块类型', 'No matching block types')}
      fallbackWidth={264}
      minFallbackHeight={80}
      onHover={onSelectIndex}
      onSelect={(item) => {
        if (!view) return;
        item.apply(view, slashFrom, slashTo);
        onClose();
      }}
      onClose={onClose}
      renderIcon={(item) => renderSlashIcon(item.icon)}
      renderMeta={(item) => (
        <>
          <span className="beread-lp-slash-label">{item.label}</span>
          <span className="beread-lp-slash-desc">{item.description}</span>
        </>
      )}
    />
  );
};

/* ==========================================================================
   WikilinkSuggestMenu
   ========================================================================== */

export interface WikilinkSuggestItem {
  id: string;
  title: string;
  subtitle?: string;
  insertText: string;
}

export interface WikilinkSuggestMenuProps {
  items: WikilinkSuggestItem[];
  selectedIndex: number;
  anchorRect: DOMRect;
  onSelect: (index: number) => void;
  onHover: (index: number) => void;
  onClose?: () => void;
}

export const WikilinkSuggestMenu: React.FC<WikilinkSuggestMenuProps> = ({
  items,
  selectedIndex,
  anchorRect,
  onSelect,
  onHover,
  onClose,
}) => {
  const { t } = useI18n();
  return (
    <SuggestMenu
      active
      anchorRect={anchorRect}
      items={items}
      selectedIndex={selectedIndex}
      className="beread-lp-slash-menu beread-lp-wikilink-menu"
      ariaLabel={t('双链补全', 'Wikilink suggestions')}
      emptyText={t('没有匹配的笔记或标题', 'No matching notes or headings')}
      fallbackWidth={300}
      minFallbackHeight={72}
      onHover={onHover}
      onSelect={(_item, idx) => onSelect(idx)}
      onClose={onClose}
      renderIcon={(item) =>
        item.subtitle?.startsWith('#') ? (
          <Hash size={14} strokeWidth={1.8} />
        ) : (
          <FileText size={14} strokeWidth={1.8} />
        )
      }
      renderMeta={(item) => (
        <>
          <span className="beread-lp-slash-label">{item.title}</span>
          {item.subtitle &&
            (item.subtitle.startsWith('#') ? (
              <span className="beread-lp-wikilink-badge">{item.subtitle}</span>
            ) : (
              <span className="beread-lp-slash-desc">{item.subtitle}</span>
            ))}
        </>
      )}
    />
  );
};

/* ==========================================================================
   Shared Popover Shell (LinkPopover & ImagePopover)
   ========================================================================== */

interface OverlayPopoverShellProps {
  anchorRect: DOMRect;
  className: string;
  title: string;
  fallbackWidth: number;
  fallbackHeight: number;
  repositionDep?: unknown;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  children: React.ReactNode;
}

const OverlayPopoverShell: React.FC<OverlayPopoverShellProps> = ({
  anchorRect,
  className,
  title,
  fallbackWidth,
  fallbackHeight,
  repositionDep,
  onClose,
  onSubmit,
  children,
}) => {
  const { t } = useI18n();
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const pos = useOverlayReposition(popoverRef, {
    active: true,
    anchorRect,
    fallbackWidth,
    fallbackHeight,
    preferAbove: false,
    gap: 8,
    align: 'center',
    extraDep: repositionDep,
  });

  useDismissOnOutsideAndEscape(true, popoverRef, onClose, {
    escape: true,
    stopEscape: true,
  });

  return (
    <div
      ref={popoverRef}
      className={className}
      role="dialog"
      aria-label={title}
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
    >
      <div className="beread-lp-popover-header">
        <span className="beread-lp-popover-title">{title}</span>
        <button
          type="button"
          className="beread-lp-popover-close"
          aria-label={t('关闭', 'Close')}
          onClick={onClose}
        >
          <X size={13} strokeWidth={2} />
        </button>
      </div>

      <form className="beread-lp-popover-body" onSubmit={onSubmit}>
        {children}
      </form>
    </div>
  );
};

interface PopoverFieldProps {
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  mono?: boolean;
}

const PopoverField: React.FC<PopoverFieldProps> = ({
  label,
  value,
  placeholder,
  onChange,
  inputRef,
  mono,
}) => (
  <label className="beread-lp-popover-field">
    <span className="beread-lp-popover-label">{label}</span>
    <input
      ref={inputRef}
      type="text"
      className={mono ? 'beread-lp-popover-input is-mono' : 'beread-lp-popover-input'}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
    />
  </label>
);

/* ==========================================================================
   LinkPopover
   ========================================================================== */

export interface LinkPopoverProps {
  anchorRect: DOMRect;
  initialLabel: string;
  initialHref: string;
  onApply: (label: string, href: string) => void;
  onUnlink: () => void;
  onOpen: (href: string) => void;
  onClose: () => void;
}

export const LinkPopover: React.FC<LinkPopoverProps> = ({
  anchorRect,
  initialLabel,
  initialHref,
  onApply,
  onUnlink,
  onOpen,
  onClose,
}) => {
  const { t } = useI18n();
  const hrefInputRef = useRef<HTMLInputElement | null>(null);
  const labelInputRef = useRef<HTMLInputElement | null>(null);

  const [label, setLabel] = useState(initialLabel);
  const [href, setHref] = useState(initialHref);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setLabel(initialLabel);
    setHref(initialHref);
  }, [initialLabel, initialHref]);

  useEffect(() => {
    const target = initialHref ? labelInputRef.current : hrefInputRef.current;
    target?.focus();
    target?.select();
  }, [initialHref]);

  const handleSubmit = useCallback(
    (e?: React.FormEvent) => {
      e?.preventDefault();
      onApply(label.trim(), href.trim());
    },
    [label, href, onApply]
  );

  const handleCopy = useCallback(async () => {
    const target = href.trim();
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable in restricted context
    }
  }, [href]);

  const trimmedHref = href.trim();

  return (
    <OverlayPopoverShell
      anchorRect={anchorRect}
      className="beread-lp-popover is-link beread-lp-link-popover"
      title={t('编辑链接', 'Edit Link')}
      fallbackWidth={312}
      fallbackHeight={168}
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      <PopoverField
        label={t('显示文本', 'Display Text')}
        value={label}
        placeholder={t('链接标题', 'Link text')}
        inputRef={labelInputRef}
        onChange={setLabel}
      />

      <PopoverField
        label={t('链接地址', 'URL')}
        value={href}
        placeholder={t('https:// 或相对路径', 'https:// or relative path')}
        inputRef={hrefInputRef}
        mono
        onChange={setHref}
      />

      <div className="beread-lp-popover-actions">
        <div className="beread-lp-popover-actions-left">
          <button
            type="button"
            className="beread-lp-popover-icon-btn"
            title={t('打开链接', 'Open link')}
            aria-label={t('打开链接', 'Open link')}
            disabled={!trimmedHref}
            onClick={() => trimmedHref && onOpen(trimmedHref)}
          >
            <ExternalLink size={13} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="beread-lp-popover-icon-btn"
            title={copied ? t('已复制', 'Copied') : t('复制链接', 'Copy link')}
            aria-label={t('复制链接', 'Copy link')}
            disabled={!trimmedHref}
            onClick={handleCopy}
          >
            {copied ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={2} />}
          </button>
          <button
            type="button"
            className="beread-lp-popover-icon-btn is-danger"
            title={t('取消链接', 'Remove link')}
            aria-label={t('取消链接', 'Remove link')}
            onClick={onUnlink}
          >
            <Unlink size={13} strokeWidth={2} />
          </button>
        </div>

        <button type="submit" className="beread-lp-popover-btn is-primary">
          {t('保存', 'Save')}
        </button>
      </div>
    </OverlayPopoverShell>
  );
};

/* ==========================================================================
   ImagePopover
   ========================================================================== */

export interface ImagePopoverProps {
  anchorRect: DOMRect;
  initialAlt: string;
  initialSrc: string;
  resolvedSrc: string;
  resolveAssetUrl?: (src: string) => string;
  onApply: (alt: string, src: string) => void;
  onDelete: () => void;
  onClose: () => void;
}

export const ImagePopover: React.FC<ImagePopoverProps> = ({
  anchorRect,
  initialAlt,
  initialSrc,
  resolvedSrc,
  resolveAssetUrl,
  onApply,
  onDelete,
  onClose,
}) => {
  const { t } = useI18n();
  const altInputRef = useRef<HTMLInputElement | null>(null);

  const [alt, setAlt] = useState(initialAlt);
  const [src, setSrc] = useState(initialSrc);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setAlt(initialAlt);
    setSrc(initialSrc);
  }, [initialAlt, initialSrc]);

  const trimmedSrc = src.trim();
  const previewUrl = useMemo(() => {
    if (!trimmedSrc) return '';
    if (trimmedSrc === initialSrc.trim() && resolvedSrc) {
      return resolvedSrc;
    }
    if (resolveAssetUrl) {
      return resolveAssetUrl(trimmedSrc);
    }
    const vaultState = useVaultStore.getState();
    return resolveLocalAssetUrl(
      trimmedSrc,
      vaultState.activePath ?? '',
      vaultState.vaultPath
    );
  }, [trimmedSrc, initialSrc, resolvedSrc, resolveAssetUrl]);

  useEffect(() => {
    setImgError(false);
  }, [previewUrl]);

  useEffect(() => {
    altInputRef.current?.focus();
    altInputRef.current?.select();
  }, []);

  const handleSubmit = useCallback(
    (e?: React.FormEvent) => {
      e?.preventDefault();
      onApply(alt.trim(), src.trim());
    },
    [alt, src, onApply]
  );

  return (
    <OverlayPopoverShell
      anchorRect={anchorRect}
      className="beread-lp-popover is-image beread-lp-image-popover"
      title={t('编辑图片', 'Edit Image')}
      fallbackWidth={320}
      fallbackHeight={270}
      repositionDep={imgError}
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      <div className="beread-lp-popover-thumb">
        {previewUrl && !imgError ? (
          <img
            src={previewUrl}
            alt={alt || t('图片预览', 'Image preview')}
            onError={() => setImgError(true)}
          />
        ) : (
          <span className="beread-lp-popover-thumb-fallback">
            {t('无法加载预览', 'Preview unavailable')}
          </span>
        )}
      </div>

      <PopoverField
        label={t('替代文本 (Alt)', 'Alt Text')}
        value={alt}
        placeholder={t('图片说明', 'Image description')}
        inputRef={altInputRef}
        onChange={setAlt}
      />

      <PopoverField
        label={t('图片路径', 'Image Path')}
        value={src}
        placeholder={t('./assets/image.png 或 URL', './assets/image.png or URL')}
        mono
        onChange={setSrc}
      />

      <div className="beread-lp-popover-actions">
        <button
          type="button"
          className="beread-lp-popover-btn is-danger"
          onClick={onDelete}
        >
          <Trash2 size={12} strokeWidth={2} />
          <span>{t('删除', 'Delete')}</span>
        </button>

        <button type="submit" className="beread-lp-popover-btn is-primary">
          {t('保存', 'Save')}
        </button>
      </div>
    </OverlayPopoverShell>
  );
};
