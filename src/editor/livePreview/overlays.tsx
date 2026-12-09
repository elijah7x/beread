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
import { SparklesAiIcon } from '../../components/ChromeIcons';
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
  label: string,
  keywords: string[],
  description: string,
  insert: string,
  cursorOffset?: number
): SlashMenuItem {
  return {
    id,
    label,
    keywords,
    description,
    icon: id,
    apply: (view, from, to) => replaceSlashRange(view, from, to, insert, cursorOffset),
  };
}

export const SLASH_MENU_ITEMS: SlashMenuItem[] = [
  createSlashItem('h1', '标题 1', ['h1', 'heading', 'title', 'biaoti', '#'], '大号主标题', '# '),
  createSlashItem('h2', '标题 2', ['h2', 'heading', 'subtitle', 'biaoti', '##'], '章节标题', '## '),
  createSlashItem('h3', '标题 3', ['h3', 'heading', 'subheading', 'biaoti', '###'], '小节标题', '### '),
  createSlashItem('task', '待办列表', ['todo', 'task', 'checkbox', 'check', 'daiban', '[]'], '带勾选框的任务清单', '- [ ] '),
  createSlashItem('bullet', '无序列表', ['ul', 'bullet', 'list', 'liebiao', '-'], '圆点项目列表', '- '),
  createSlashItem('ordered', '有序列表', ['ol', 'ordered', 'number', 'list', 'liebiao', '1.'], '自动编号列表', '1. '),
  createSlashItem(
    'table',
    '表格 3x3',
    ['table', 'grid', 'biaoge', '3x3', '|'],
    '插入 3 列 Markdown 表格',
    '| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |',
    2
  ),
  createSlashItem('code', '代码块', ['code', 'fence', 'snippet', 'daima', '```'], '语法高亮多行代码', '```\n\n```', 4),
  createSlashItem('callout', '提示框 Callout', ['callout', 'admonition', 'note', 'tip', 'tishi', 'alert'], '高亮标注提示块', '> [!note] \n> ', 10),
  createSlashItem('quote', '引用块', ['quote', 'blockquote', 'yinyong', '>'], '引用文本或摘录', '> '),
  createSlashItem('hr', '分割线', ['hr', 'divider', 'line', 'rule', 'fengexian', '---'], '水平内容分隔线', '---\n'),
  createSlashItem('math', '数学公式块', ['math', 'latex', 'katex', 'formula', 'gongshi', '$$'], 'LaTeX 块级数学公式', '$$\n\n$$', 3),
  createSlashItem(
    'mermaid',
    'Mermaid 图表',
    ['mermaid', 'diagram', 'chart', 'flow', 'tubiao'],
    '流程图、时序图与架构图',
    '```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```',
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
      if (e.key === 'Escape') {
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
  title: string;
  ariaLabel: string;
  Icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
  strokeWidth: number;
}> = [
  { marker: '**', title: '加粗 (⌘B)', ariaLabel: '加粗', Icon: Bold, strokeWidth: 2.2 },
  { marker: '*', title: '斜体 (⌘I)', ariaLabel: '斜体', Icon: Italic, strokeWidth: 2 },
  { marker: '~~', title: '删除线 (⌘⇧X)', ariaLabel: '删除线', Icon: Strikethrough, strokeWidth: 2 },
  { marker: '`', title: '行内代码', ariaLabel: '行内代码', Icon: Code, strokeWidth: 2 },
  { marker: '==', title: '高亮 (⌘⇧H)', ariaLabel: '高亮', Icon: Highlighter, strokeWidth: 2 },
];

export const BubbleToolbar: React.FC<BubbleToolbarProps> = ({
  view,
  rect,
  onOpenLinkPopover,
  onSendToAi,
  onClose,
}) => {
  const shortcutOverrides = useVaultStore((s) => s.shortcutOverrides);
  const sendToAiTooltip = formatShortcutTooltip(
    '发送选中内容到 AI',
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
      aria-label="文本格式工具栏"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onMouseDown={preventMouseDownBlur}
    >
      {INLINE_FORMAT_BUTTONS.map(({ marker, title, ariaLabel, Icon, strokeWidth }) => {
        const active = hasInlineWrap(view, marker);
        return (
          <button
            key={marker}
            type="button"
            className={`beread-lp-bubble-btn${active ? ' is-active' : ''}`}
            title={title}
            aria-label={ariaLabel}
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
        title="链接 (⌘K)"
        aria-label="链接"
        onMouseDown={preventMouseDownBlur}
        onClick={onOpenLinkPopover}
      >
        <Link2 size={14} strokeWidth={2} />
      </button>

      <button
        type="button"
        className={`beread-lp-bubble-btn is-heading${headingLevel > 0 ? ' is-active' : ''}`}
        title="切换标题 H1 / H2 / H3"
        aria-label="切换标题层级"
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
        title="引用块"
        aria-label="引用块"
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
            aria-label="问 AI"
            onMouseDown={preventMouseDownBlur}
            onClick={onSendToAi}
          >
            <SparklesAiIcon size={13} />
            <span>问 AI</span>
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
  const items = useMemo(() => filterSlashItems(query), [query]);

  return (
    <SuggestMenu
      active={Boolean(view && anchorRect)}
      anchorRect={anchorRect}
      items={items}
      selectedIndex={selectedIndex}
      className="beread-lp-slash-menu"
      ariaLabel="插入块"
      emptyText="没有匹配的块类型"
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
}) => (
  <SuggestMenu
    active
    anchorRect={anchorRect}
    items={items}
    selectedIndex={selectedIndex}
    className="beread-lp-slash-menu beread-lp-wikilink-menu"
    ariaLabel="双链补全"
    emptyText="没有匹配的笔记或标题"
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
          aria-label="关闭"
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
      title="编辑链接"
      fallbackWidth={312}
      fallbackHeight={168}
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      <PopoverField
        label="显示文本"
        value={label}
        placeholder="链接标题"
        inputRef={labelInputRef}
        onChange={setLabel}
      />

      <PopoverField
        label="链接地址"
        value={href}
        placeholder="https:// 或相对路径"
        inputRef={hrefInputRef}
        mono
        onChange={setHref}
      />

      <div className="beread-lp-popover-actions">
        <div className="beread-lp-popover-actions-left">
          <button
            type="button"
            className="beread-lp-popover-icon-btn"
            title="打开链接"
            aria-label="打开链接"
            disabled={!trimmedHref}
            onClick={() => trimmedHref && onOpen(trimmedHref)}
          >
            <ExternalLink size={13} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="beread-lp-popover-icon-btn"
            title={copied ? '已复制' : '复制链接'}
            aria-label="复制链接"
            disabled={!trimmedHref}
            onClick={handleCopy}
          >
            {copied ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={2} />}
          </button>
          <button
            type="button"
            className="beread-lp-popover-icon-btn is-danger"
            title="取消链接"
            aria-label="取消链接"
            onClick={onUnlink}
          >
            <Unlink size={13} strokeWidth={2} />
          </button>
        </div>

        <button type="submit" className="beread-lp-popover-btn is-primary">
          保存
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
      title="编辑图片"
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
            alt={alt || '图片预览'}
            onError={() => setImgError(true)}
          />
        ) : (
          <span className="beread-lp-popover-thumb-fallback">无法加载预览</span>
        )}
      </div>

      <PopoverField
        label="替代文本 (Alt)"
        value={alt}
        placeholder="图片说明"
        inputRef={altInputRef}
        onChange={setAlt}
      />

      <PopoverField
        label="图片路径"
        value={src}
        placeholder="./assets/image.png 或 URL"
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
          <span>删除</span>
        </button>

        <button type="submit" className="beread-lp-popover-btn is-primary">
          保存
        </button>
      </div>
    </OverlayPopoverShell>
  );
};
