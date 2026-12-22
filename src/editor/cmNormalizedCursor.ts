import { EditorSelection, type Extension } from '@codemirror/state';
import {
  BlockType,
  RectangleMarker,
  getDrawSelectionConfig,
  layer,
  type EditorView,
} from '@codemirror/view';
import { NORMALIZED_CARET_HEIGHT_RATIO } from '../utils/normalizedCaret';

const DEFAULT_CM_FONT_SIZE = 15;

interface BlockLike {
  readonly type: BlockType | readonly BlockLike[];
}

function isNonTextLineBlock(lineBlock: BlockLike | null | undefined): boolean {
  if (!lineBlock) return false;
  if (Array.isArray(lineBlock.type)) {
    return !lineBlock.type.some((sub) => !isNonTextLineBlock(sub));
  }
  return lineBlock.type !== BlockType.Text;
}

function isDomAtNonEditableWidget(domAt: { node: Node; offset: number } | null): boolean {
  if (!domAt) return false;
  const { node, offset } = domAt;
  const selfEl = node instanceof Element ? node : node.parentElement;
  if (selfEl?.closest('[contenteditable="false"]')) return true;

  if (node instanceof Element) {
    const isChildNonEditable = (idx: number): boolean => {
      if (idx < 0 || idx >= node.childNodes.length) return false;
      const child = node.childNodes[idx];
      if (!(child instanceof Element)) return false;
      return (
        child.getAttribute('contenteditable') === 'false' ||
        child.matches('.cm-widgetBuffer') ||
        Boolean(child.closest('[contenteditable="false"]'))
      );
    };
    if (isChildNonEditable(offset)) return true;
    if (offset > 0 && isChildNonEditable(offset - 1)) return true;
  }
  return false;
}

function resolveCmFontSize(domAt: { node: Node; offset: number } | null): number {
  if (!domAt || typeof getComputedStyle !== 'function') return DEFAULT_CM_FONT_SIZE;

  const readFontSize = (el: Element | null): number | null => {
    if (!el) return null;
    const px = parseFloat(getComputedStyle(el).fontSize);
    return Number.isFinite(px) && px > 0 ? px : null;
  };

  const { node, offset } = domAt;
  if (node instanceof Element) {
    for (const idx of [offset, offset - 1]) {
      if (idx < 0 || idx >= node.childNodes.length) continue;
      const child = node.childNodes[idx];
      if (child instanceof Element) {
        if (
          child.tagName !== 'BR' &&
          child.getAttribute('contenteditable') !== 'false' &&
          !child.matches('.cm-widgetBuffer')
        ) {
          const px = readFontSize(child);
          if (px !== null) return px;
        }
      } else if (child && child.nodeType === Node.TEXT_NODE && child.parentElement) {
        const px = readFontSize(child.parentElement);
        if (px !== null) return px;
      }
    }
    const lineEl = node.closest('.cm-line') ?? node;
    return readFontSize(lineEl) ?? DEFAULT_CM_FONT_SIZE;
  }

  const parentEl = node.parentElement;
  if (parentEl) {
    const parentPx = readFontSize(parentEl);
    if (parentPx !== null) return parentPx;
    const linePx = readFontSize(parentEl.closest('.cm-line'));
    if (linePx !== null) return linePx;
  }
  return DEFAULT_CM_FONT_SIZE;
}

/**
 * Shared CodeMirror 6 normalized cursor layer used by both LivePreviewEditor
 * and SourceEditor.
 *
 * - Suppresses spurious floating cursors on block-widget boundaries
 *   (`BlockType.WidgetBefore`, `BlockType.WidgetAfter`, `BlockType.WidgetRange`).
 * - Normalizes text-line cursors to `Math.round(fontSize * NORMALIZED_CARET_HEIGHT_RATIO)`
 *   centered vertically on the line box.
 */
export function createNormalizedCursorLayer(): Extension {
  return layer({
    above: true,
    class: 'cm-cursorLayer',
    mount(dom, view) {
      dom.classList.add('beread-cm-normalized-cursor-layer');
      dom.style.animationDuration = `${getDrawSelectionConfig(view.state).cursorBlinkRate}ms`;
    },
    update(update, dom) {
      if (update.transactions.some((tr) => Boolean(tr.selection))) {
        dom.style.animationName =
          dom.style.animationName === 'cm-blink' ? 'cm-blink2' : 'cm-blink';
      }
      const nextRate = getDrawSelectionConfig(update.state).cursorBlinkRate;
      const confChange =
        nextRate !== getDrawSelectionConfig(update.startState).cursorBlinkRate;
      if (confChange) dom.style.animationDuration = `${nextRate}ms`;
      return (
        update.docChanged ||
        update.selectionSet ||
        update.geometryChanged ||
        update.viewportChanged ||
        confChange
      );
    },
    markers(view: EditorView) {
      const { state } = view;
      const conf = getDrawSelectionConfig(state);
      const markers: RectangleMarker[] = [];

      for (const r of state.selection.ranges) {
        if (!r.empty && !conf.drawRangeCursor) continue;
        const cursor = r.empty ? r : EditorSelection.cursor(r.head, r.assoc);

        try {
          const lineBlock = view.lineBlockAt(cursor.head);
          if (isNonTextLineBlock(lineBlock)) continue;
        } catch {
          // Proceed to defense-in-depth geometry check if heightMap is transiently unavailable
        }

        const className =
          r === state.selection.main
            ? 'cm-cursor cm-cursor-primary'
            : 'cm-cursor cm-cursor-secondary';
        const pieces = RectangleMarker.forRange(view, className, cursor);
        if (pieces.length === 0) continue;

        let domAt: { node: Node; offset: number } | null = null;
        try {
          domAt = view.domAtPos(cursor.head);
        } catch {
          domAt = null;
        }

        const fontSize = resolveCmFontSize(domAt);
        const targetHeight = Math.round(fontSize * NORMALIZED_CARET_HEIGHT_RATIO);
        const pointsAtNonEditableWidget = isDomAtNonEditableWidget(domAt);

        for (const piece of pieces) {
          if (piece.height > fontSize * 3 && pointsAtNonEditableWidget) {
            continue;
          }
          markers.push(
            new RectangleMarker(
              className,
              piece.left,
              Math.round(piece.top + piece.height / 2 - targetHeight / 2),
              piece.width,
              targetHeight
            )
          );
        }
      }
      return markers;
    },
  });
}
