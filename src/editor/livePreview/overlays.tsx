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

export const FRONTMATTER_HEAD_RE =
  /^(?:\uFEFF)?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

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

export const SLASH_MENU_ITEMS: SlashMenuItem[] = [
  {
    id: 'h1',
    label: '标题 1',
    keywords: ['h1', 'heading', 'title', 'biaoti', '#'],
    description: '大号主标题',
    icon: 'h1',
    apply: (view, from, to) => replaceSlashRange(view, from, to, '# '),
  },
  {
    id: 'h2',
    label: '标题 2',
    keywords: ['h2', 'heading', 'subtitle', 'biaoti', '##'],
    description: '章节标题',
    icon: 'h2',
    apply: (view, from, to) => replaceSlashRange(view, from, to, '## '),
  },
  {
    id: 'h3',
    label: '标题 3',
    keywords: ['h3', 'heading', 'subheading', 'biaoti', '###'],
    description: '小节标题',
    icon: 'h3',
    apply: (view, from, to) => replaceSlashRange(view, from, to, '### '),
  },
  {
    id: 'task',
    label: '待办列表',
    keywords: ['todo', 'task', 'checkbox', 'check', 'daiban', '[]'],
    description: '带勾选框的任务清单',
    icon: 'task',
    apply: (view, from, to) => replaceSlashRange(view, from, to, '- [ ] '),
  },
  {
    id: 'bullet',
    label: '无序列表',
    keywords: ['ul', 'bullet', 'list', 'liebiao', '-'],
    description: '圆点项目列表',
    icon: 'bullet',
    apply: (view, from, to) => replaceSlashRange(view, from, to, '- '),
  },
  {
    id: 'ordered',
    label: '有序列表',
    keywords: ['ol', 'ordered', 'number', 'list', 'liebiao', '1.'],
    description: '自动编号列表',
    icon: 'ordered',
    apply: (view, from, to) => replaceSlashRange(view, from, to, '1. '),
  },
  {
    id: 'table',
    label: '表格 3x3',
    keywords: ['table', 'grid', 'biaoge', '3x3', '|'],
    description: '插入 3 列 Markdown 表格',
    icon: 'table',
    apply: (view, from, to) => {
      const snippet = [
        '| 列 1 | 列 2 | 列 3 |',
        '| --- | --- | --- |',
        '|  |  |  |',
        '|  |  |  |',
      ].join('\n');
      replaceSlashRange(view, from, to, snippet, 2);
    },
  },
  {
    id: 'code',
    label: '代码块',
    keywords: ['code', 'fence', 'snippet', 'daima', '```'],
    description: '语法高亮多行代码',
    icon: 'code',
    apply: (view, from, to) => {
      const snippet = '```\n\n```';
      replaceSlashRange(view, from, to, snippet, 4);
    },
  },
  {
    id: 'callout',
    label: '提示框 Callout',
    keywords: ['callout', 'admonition', 'note', 'tip', 'tishi', 'alert'],
    description: '高亮标注提示块',
    icon: 'callout',
    apply: (view, from, to) => {
      const snippet = '> [!note] \n> ';
      replaceSlashRange(view, from, to, snippet, 10);
    },
  },
  {
    id: 'quote',
    label: '引用块',
    keywords: ['quote', 'blockquote', 'yinyong', '>'],
    description: '引用文本或摘录',
    icon: 'quote',
    apply: (view, from, to) => replaceSlashRange(view, from, to, '> '),
  },
  {
    id: 'hr',
    label: '分割线',
    keywords: ['hr', 'divider', 'line', 'rule', 'fengexian', '---'],
    description: '水平内容分隔线',
    icon: 'hr',
    apply: (view, from, to) => replaceSlashRange(view, from, to, '---\n'),
  },
  {
    id: 'math',
    label: '数学公式块',
    keywords: ['math', 'latex', 'katex', 'formula', 'gongshi', '$$'],
    description: 'LaTeX 块级数学公式',
    icon: 'math',
    apply: (view, from, to) => {
      const snippet = '$$\n\n$$';
      replaceSlashRange(view, from, to, snippet, 3);
    },
  },
  {
    id: 'mermaid',
    label: 'Mermaid 图表',
    keywords: ['mermaid', 'diagram', 'chart', 'flow', 'tubiao'],
    description: '流程图、时序图与架构图',
    icon: 'mermaid',
    apply: (view, from, to) => {
      const snippet = '```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```';
      replaceSlashRange(view, from, to, snippet, 11);
    },
  },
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

function renderSlashIcon(icon: string): React.ReactNode {
  const props = { size: 15, strokeWidth: 1.8 };
  switch (icon) {
    case 'h1':
      return <Heading1 {...props} />;
    case 'h2':
      return <Heading2 {...props} />;
    case 'h3':
      return <Heading3 {...props} />;
    case 'task':
      return <ListTodo {...props} />;
    case 'bullet':
      return <List {...props} />;
    case 'ordered':
      return <ListOrdered {...props} />;
    case 'table':
      return <Table {...props} />;
    case 'code':
      return <FileCode2 {...props} />;
    case 'callout':
      return <Info {...props} />;
    case 'quote':
      return <Quote {...props} />;
    case 'hr':
      return <Minus {...props} />;
    case 'math':
      return <Sigma {...props} />;
    case 'mermaid':
      return <Workflow {...props} />;
    default:
      return <Code {...props} />;
  }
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

function useOverlayReposition(
  active: boolean,
  overlayRef: React.RefObject<HTMLElement | null>,
  recompute: () => void
): void {
  useLayoutEffect(() => {
    if (!active) return;
    recompute();
  }, [active, recompute]);

  useEffect(() => {
    if (!active) return;
    const handleResize = () => {
      recompute();
    };
    window.addEventListener('resize', handleResize);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        recompute();
      });
      const host = document.querySelector<HTMLElement>('.beread-live-preview-host');
      const viewport = document.querySelector<HTMLElement>('.beread-editor-viewport');
      const findBar = document.querySelector<HTMLElement>('.beread-find-bar');
      if (host) ro.observe(host);
      if (viewport && viewport !== host) ro.observe(viewport);
      if (findBar) ro.observe(findBar);
      if (overlayRef.current) ro.observe(overlayRef.current);
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      ro?.disconnect();
    };
  }, [active, overlayRef, recompute]);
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
    if (marker === '*') {
      const startsBold = selected.startsWith('**') && !selected.startsWith('***');
      const endsBold = selected.endsWith('**') && !selected.endsWith('***');
      if (startsBold && endsBold) return false;
    }
    return true;
  }
  if (from >= mLen && to + mLen <= view.state.doc.length) {
    const before = view.state.doc.sliceString(from - mLen, from);
    const after = view.state.doc.sliceString(to, to + mLen);
    if (before === marker && after === marker) {
      if (marker === '*') {
        const before2 = from >= 2 ? view.state.doc.sliceString(from - 2, from) : '';
        const after2 =
          to + 2 <= view.state.doc.length ? view.state.doc.sliceString(to, to + 2) : '';
        if (before2 === '**' && after2 === '**') return false;
      }
      return true;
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

export const BubbleToolbar: React.FC<BubbleToolbarProps> = ({
  view,
  rect,
  onOpenLinkPopover,
  onSendToAi,
  onClose,
}) => {
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [dismissedRect, setDismissedRect] = useState<DOMRect | null>(null);

  const isDismissed = rect !== null && dismissedRect === rect;
  const isVisible = Boolean(view && rect && !isDismissed);

  const dismiss = useCallback(() => {
    if (rect) {
      setDismissedRect(rect);
    }
    onClose?.();
  }, [rect, onClose]);

  const recomputePosition = useCallback(() => {
    if (!rect) return;
    const el = toolbarRef.current;
    const width = el?.offsetWidth || (onSendToAi ? 352 : 284);
    const height = el?.offsetHeight || 36;
    const next = computeAnchoredPosition(rect, width, height, true, 10, 'center');
    setPos((prev) =>
      prev.left === next.left && prev.top === next.top
        ? prev
        : { left: next.left, top: next.top }
    );
  }, [rect, onSendToAi]);

  useOverlayReposition(isVisible, toolbarRef, recomputePosition);

  useEffect(() => {
    if (!isVisible) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (toolbarRef.current && (!target || !toolbarRef.current.contains(target))) {
        dismiss();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        dismiss();
      }
    };
    const handleWindowBlur = () => {
      dismiss();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [isVisible, dismiss]);

  if (!view || !rect || isDismissed) return null;

  const isBold = hasInlineWrap(view, '**');
  const isItalic = hasInlineWrap(view, '*');
  const isStrike = hasInlineWrap(view, '~~');
  const isCode = hasInlineWrap(view, '`');
  const isHighlight = hasInlineWrap(view, '==');
  const headingLevel = getCurrentHeadingLevel(view);
  const isQuote = isSelectionQuoted(view);

  const preventBlur = (e: React.MouseEvent) => {
    e.preventDefault();
  };

  const handleHeadingCycle = () => {
    const nextLevel: HeadingLevel =
      headingLevel === 0
        ? 1
        : headingLevel === 1
          ? 2
          : headingLevel === 2
            ? 3
            : 0;
    toggleHeadingLevel(view, nextLevel);
  };

  return (
    <div
      ref={toolbarRef}
      className="beread-lp-bubble"
      role="toolbar"
      aria-label="文本格式工具栏"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onMouseDown={preventBlur}
    >
      <button
        type="button"
        className={`beread-lp-bubble-btn${isBold ? ' is-active' : ''}`}
        title="加粗 (⌘B)"
        aria-label="加粗"
        aria-pressed={isBold}
        onMouseDown={preventBlur}
        onClick={() => toggleInlineWrap(view, '**')}
      >
        <Bold size={14} strokeWidth={2.2} />
      </button>

      <button
        type="button"
        className={`beread-lp-bubble-btn${isItalic ? ' is-active' : ''}`}
        title="斜体 (⌘I)"
        aria-label="斜体"
        aria-pressed={isItalic}
        onMouseDown={preventBlur}
        onClick={() => toggleInlineWrap(view, '*')}
      >
        <Italic size={14} strokeWidth={2} />
      </button>

      <button
        type="button"
        className={`beread-lp-bubble-btn${isStrike ? ' is-active' : ''}`}
        title="删除线 (⌘⇧X)"
        aria-label="删除线"
        aria-pressed={isStrike}
        onMouseDown={preventBlur}
        onClick={() => toggleInlineWrap(view, '~~')}
      >
        <Strikethrough size={14} strokeWidth={2} />
      </button>

      <button
        type="button"
        className={`beread-lp-bubble-btn${isCode ? ' is-active' : ''}`}
        title="行内代码"
        aria-label="行内代码"
        aria-pressed={isCode}
        onMouseDown={preventBlur}
        onClick={() => toggleInlineWrap(view, '`')}
      >
        <Code size={14} strokeWidth={2} />
      </button>

      <button
        type="button"
        className={`beread-lp-bubble-btn${isHighlight ? ' is-active' : ''}`}
        title="高亮 (⌘⇧H)"
        aria-label="高亮"
        aria-pressed={isHighlight}
        onMouseDown={preventBlur}
        onClick={() => toggleInlineWrap(view, '==')}
      >
        <Highlighter size={14} strokeWidth={2} />
      </button>

      <span className="beread-lp-bubble-sep" aria-hidden="true" />

      <button
        type="button"
        className="beread-lp-bubble-btn"
        title="链接 (⌘K)"
        aria-label="链接"
        onMouseDown={preventBlur}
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
        onMouseDown={preventBlur}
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
        onMouseDown={preventBlur}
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
            title="发送选中内容到 AI (⌘L)"
            aria-label="问 AI"
            onMouseDown={preventBlur}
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
  const menuRef = useRef<HTMLDivElement | null>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const items = useMemo(() => filterSlashItems(query), [query]);
  const safeIndex =
    items.length === 0 ? -1 : ((selectedIndex % items.length) + items.length) % items.length;

  const recomputePosition = useCallback(() => {
    if (!anchorRect) return;
    const el = menuRef.current;
    const width = el?.offsetWidth || 264;
    const height = el?.offsetHeight || Math.min(340, Math.max(80, items.length * 42 + 12));
    const next = computeAnchoredPosition(anchorRect, width, height, false, 6, 'start');
    setPos((prev) =>
      prev.left === next.left && prev.top === next.top
        ? prev
        : { left: next.left, top: next.top }
    );
  }, [anchorRect, items.length]);

  useOverlayReposition(Boolean(view && anchorRect), menuRef, recomputePosition);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: 'nearest' });
  }, [safeIndex]);

  useEffect(() => {
    if (!view || !anchorRect) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current && (!target || !menuRef.current.contains(target))) {
        onClose();
      }
    };
    const handleWindowBlur = () => {
      onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [view, anchorRect, onClose]);

  if (!view || !anchorRect) return null;

  const preventBlur = (e: React.MouseEvent) => {
    e.preventDefault();
  };

  return (
    <div
      ref={menuRef}
      className="beread-lp-slash-menu"
      role="listbox"
      aria-label="插入块"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onMouseDown={preventBlur}
    >
      {items.length === 0 ? (
        <div className="beread-lp-slash-empty">没有匹配的块类型</div>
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
                onMouseDown={preventBlur}
                onMouseEnter={() => onSelectIndex(idx)}
                onClick={() => {
                  item.apply(view, slashFrom, slashTo);
                  onClose();
                }}
              >
                <span className="beread-lp-slash-icon" aria-hidden="true">
                  {renderSlashIcon(item.icon)}
                </span>
                <span className="beread-lp-slash-meta">
                  <span className="beread-lp-slash-label">{item.label}</span>
                  <span className="beread-lp-slash-desc">{item.description}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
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
  const menuRef = useRef<HTMLDivElement | null>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const safeIndex =
    items.length === 0 ? -1 : ((selectedIndex % items.length) + items.length) % items.length;

  const recomputePosition = useCallback(() => {
    const el = menuRef.current;
    const width = el?.offsetWidth || 300;
    const height = el?.offsetHeight || Math.min(340, Math.max(72, items.length * 42 + 12));
    const next = computeAnchoredPosition(anchorRect, width, height, false, 6, 'start');
    setPos((prev) =>
      prev.left === next.left && prev.top === next.top
        ? prev
        : { left: next.left, top: next.top }
    );
  }, [anchorRect, items.length]);

  useOverlayReposition(true, menuRef, recomputePosition);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: 'nearest' });
  }, [safeIndex]);

  useEffect(() => {
    if (!onClose) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current && (!target || !menuRef.current.contains(target))) {
        onClose();
      }
    };
    const handleWindowBlur = () => {
      onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [onClose]);

  const preventBlur = (e: React.MouseEvent) => {
    e.preventDefault();
  };

  return (
    <div
      ref={menuRef}
      className="beread-lp-slash-menu beread-lp-wikilink-menu"
      role="listbox"
      aria-label="双链补全"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onMouseDown={preventBlur}
    >
      {items.length === 0 ? (
        <div className="beread-lp-slash-empty">没有匹配的笔记或标题</div>
      ) : (
        <div className="beread-lp-slash-list">
          {items.map((item, idx) => {
            const isActive = idx === safeIndex;
            const isHeading = Boolean(item.subtitle?.startsWith('#'));
            return (
              <button
                key={item.id}
                ref={isActive ? activeItemRef : null}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`beread-lp-slash-item${isActive ? ' is-active' : ''}`}
                onMouseDown={preventBlur}
                onMouseEnter={() => onHover(idx)}
                onClick={() => onSelect(idx)}
              >
                <span className="beread-lp-slash-icon" aria-hidden="true">
                  {isHeading ? (
                    <Hash size={14} strokeWidth={1.8} />
                  ) : (
                    <FileText size={14} strokeWidth={1.8} />
                  )}
                </span>
                <span className="beread-lp-slash-meta">
                  <span className="beread-lp-slash-label">{item.title}</span>
                  {item.subtitle &&
                    (isHeading ? (
                      <span className="beread-lp-wikilink-badge">{item.subtitle}</span>
                    ) : (
                      <span className="beread-lp-slash-desc">{item.subtitle}</span>
                    ))}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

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
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hrefInputRef = useRef<HTMLInputElement | null>(null);
  const labelInputRef = useRef<HTMLInputElement | null>(null);

  const [label, setLabel] = useState(initialLabel);
  const [href, setHref] = useState(initialHref);
  const [copied, setCopied] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useEffect(() => {
    setLabel(initialLabel);
    setHref(initialHref);
  }, [initialLabel, initialHref]);

  useEffect(() => {
    const target = initialHref ? labelInputRef.current : hrefInputRef.current;
    target?.focus();
    target?.select();
  }, [initialHref]);

  const recomputePosition = useCallback(() => {
    const el = popoverRef.current;
    const width = el?.offsetWidth || 312;
    const height = el?.offsetHeight || 168;
    const next = computeAnchoredPosition(anchorRect, width, height, false, 8, 'center');
    setPos((prev) =>
      prev.left === next.left && prev.top === next.top
        ? prev
        : { left: next.left, top: next.top }
    );
  }, [anchorRect]);

  useOverlayReposition(true, popoverRef, recomputePosition);

  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (popoverRef.current && (!target || !popoverRef.current.contains(target))) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const handleWindowBlur = () => {
      onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [onClose]);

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
    <div
      ref={popoverRef}
      className="beread-lp-popover is-link beread-lp-link-popover"
      role="dialog"
      aria-label="编辑链接"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
    >
      <div className="beread-lp-popover-header">
        <span className="beread-lp-popover-title">编辑链接</span>
        <button
          type="button"
          className="beread-lp-popover-close"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={13} strokeWidth={2} />
        </button>
      </div>

      <form className="beread-lp-popover-body" onSubmit={handleSubmit}>
        <label className="beread-lp-popover-field">
          <span className="beread-lp-popover-label">显示文本</span>
          <input
            ref={labelInputRef}
            type="text"
            className="beread-lp-popover-input"
            value={label}
            placeholder="链接标题"
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>

        <label className="beread-lp-popover-field">
          <span className="beread-lp-popover-label">链接地址</span>
          <input
            ref={hrefInputRef}
            type="text"
            className="beread-lp-popover-input is-mono"
            value={href}
            placeholder="https:// 或相对路径"
            onChange={(e) => setHref(e.target.value)}
          />
        </label>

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
      </form>
    </div>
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
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const altInputRef = useRef<HTMLInputElement | null>(null);

  const [alt, setAlt] = useState(initialAlt);
  const [src, setSrc] = useState(initialSrc);
  const [imgError, setImgError] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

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

  const recomputePosition = useCallback(() => {
    const el = popoverRef.current;
    const width = el?.offsetWidth || 320;
    const height = el?.offsetHeight || 270;
    const next = computeAnchoredPosition(anchorRect, width, height, false, 8, 'center');
    setPos((prev) =>
      prev.left === next.left && prev.top === next.top
        ? prev
        : { left: next.left, top: next.top }
    );
  }, [anchorRect]);

  useOverlayReposition(true, popoverRef, recomputePosition);

  useLayoutEffect(() => {
    recomputePosition();
  }, [recomputePosition, imgError]);

  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (popoverRef.current && (!target || !popoverRef.current.contains(target))) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const handleWindowBlur = () => {
      onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [onClose]);

  const handleSubmit = useCallback(
    (e?: React.FormEvent) => {
      e?.preventDefault();
      onApply(alt.trim(), src.trim());
    },
    [alt, src, onApply]
  );

  return (
    <div
      ref={popoverRef}
      className="beread-lp-popover is-image beread-lp-image-popover"
      role="dialog"
      aria-label="编辑图片"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
    >
      <div className="beread-lp-popover-header">
        <span className="beread-lp-popover-title">编辑图片</span>
        <button
          type="button"
          className="beread-lp-popover-close"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={13} strokeWidth={2} />
        </button>
      </div>

      <form className="beread-lp-popover-body" onSubmit={handleSubmit}>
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

        <label className="beread-lp-popover-field">
          <span className="beread-lp-popover-label">替代文本 (Alt)</span>
          <input
            ref={altInputRef}
            type="text"
            className="beread-lp-popover-input"
            value={alt}
            placeholder="图片说明"
            onChange={(e) => setAlt(e.target.value)}
          />
        </label>

        <label className="beread-lp-popover-field">
          <span className="beread-lp-popover-label">图片路径</span>
          <input
            type="text"
            className="beread-lp-popover-input is-mono"
            value={src}
            placeholder="./assets/image.png 或 URL"
            onChange={(e) => setSrc(e.target.value)}
          />
        </label>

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
      </form>
    </div>
  );
};
