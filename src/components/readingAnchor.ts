import type { ProseFillQueue } from './proseFillQueue';

/** Children of the reading column that hold blocks of the note. */
const CONTAINERS = '.beread-prose, .beread-html-block, .beread-ai-mod-block';
/** Blocks of the note itself, without those of embedded notes. */
const BLOCKS =
  '.beread-html-block[data-start-line], .beread-prose[data-seg-start-line] > [data-bk-start]';
const SAVED_TEXT_LENGTH = 200;

/** A place in a note that can be found again after the note was rendered anew. */
export interface SavedAnchor {
  /** Distance from the top of the scroll container to the block. */
  offset: number;
  line: number;
  tagName: string;
  text: string;
  blockId?: string;
  chunkKey?: string;
  childIndex: number;
}

function isLaidOut(rect: DOMRect): boolean {
  return rect.width > 0 || rect.height > 0;
}

/** The text or HTML block in a child of the reading column. */
function partOf(container: Element): HTMLElement | null {
  return container.matches('.beread-ai-mod-block')
    ? container.querySelector<HTMLElement>('.beread-prose, .beread-html-block')
    : (container as HTMLElement);
}

function blocksIn(container: Element): HTMLElement[] {
  const part = partOf(container);
  if (!part) return [];
  if (part.matches('.beread-html-block')) return [part];
  return Array.from(part.children).filter((el): el is HTMLElement =>
    el.hasAttribute('data-bk-start')
  );
}

/** Blocks whose async RichMedia render (KaTeX / Mermaid) has not settled their height yet. */
const PENDING_HEIGHT = '.beread-math-pending, .beread-mermaid-pending';

/** False for parts that are just coming into view: their height is a guess until they are drawn. */
function hasRealHeight(container: Element): boolean {
  const part = partOf(container);
  const host = part?.matches('.beread-html-block')
    ? part.querySelector('.beread-html-shadow-host')
    : null;
  const content = host ? host.shadowRoot?.lastElementChild : part?.firstElementChild;
  return content != null && content.checkVisibility?.({ contentVisibilityAuto: true }) !== false;
}

function isPendingHeight(block: HTMLElement): boolean {
  return block.matches(PENDING_HEIGHT) || block.querySelector(PENDING_HEIGHT) !== null;
}

function blockText(block: HTMLElement): string {
  return (block.textContent ?? '').trim().slice(0, SAVED_TEXT_LENGTH);
}

/** Height of the bar that covers the start of the scroll container. */
export function getScrollInset(scrollEl: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(scrollEl).paddingTop) || 0;
}

/** First and last source line of a rendered block, counted from 1. */
export function getBlockLines(block: HTMLElement): { startLine: number; endLine: number } {
  const { startLine, endLine, bkStart, bkEnd } = block.dataset;
  if (block.matches('.beread-html-block')) {
    const first = Math.max(1, Number(startLine) || 1);
    return { startLine: first, endLine: Math.max(first, Number(endLine) || first) };
  }
  const base = Number(block.parentElement?.dataset.segStartLine) || 0;
  const first = Math.max(1, base + (Number(bkStart) || 0));
  return { startLine: first, endLine: Math.max(first, base + (Number(bkEnd) || 0) - 1) };
}

/** The block with the source line, or with `allowClosest` the nearest one, preferably before it. */
export function findBlockByLine(
  articleEl: HTMLElement,
  line: number,
  allowClosest: boolean
): HTMLElement | null {
  let before: HTMLElement | null = null;
  let after: HTMLElement | null = null;
  let beforeLine = -Infinity;
  let afterLine = Infinity;
  for (const block of articleEl.querySelectorAll<HTMLElement>(BLOCKS)) {
    const { startLine, endLine } = getBlockLines(block);
    if (line >= startLine && line <= endLine) return block;
    if (startLine < line && startLine > beforeLine) {
      before = block;
      beforeLine = startLine;
    } else if (startLine > line && startLine < afterLine) {
      after = block;
      afterLine = startLine;
    }
  }
  return allowClosest ? (before ?? after) : null;
}

function containerOf(block: Element, articleEl: HTMLElement): Element | null {
  let container: Element | null = block;
  while (container && container.parentElement !== articleEl) {
    container = container.parentElement;
  }
  return container;
}

/**
 * The first block between `top` and `bottom`, or the last one above. Parts that just came into
 * view are taken last: the text below them moves when they get their real height.
 * The search starts at `near`.
 */
function findBlockAt(
  articleEl: HTMLElement,
  top: number,
  bottom: number,
  near: HTMLElement | null
): HTMLElement | null {
  const endsAbove = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    return isLaidOut(rect) && rect.bottom <= top;
  };

  let start: Element | null = near ? containerOf(near, articleEl) : null;
  start ??= articleEl.firstElementChild;
  for (let el = start?.previousElementSibling; el; el = el.previousElementSibling) {
    if (!el.matches(CONTAINERS)) continue;
    start = el;
    if (endsAbove(el)) break;
  }

  let unseen: HTMLElement | undefined;
  for (let el = start; el; el = el.nextElementSibling) {
    if (!el.matches(CONTAINERS) || endsAbove(el)) continue;
    if (unseen && el.getBoundingClientRect().top >= bottom) return unseen;
    if (!hasRealHeight(el)) {
      unseen ??= blocksIn(el)[0];
      continue;
    }
    for (const block of blocksIn(el)) {
      const rect = block.getBoundingClientRect();
      if (!isLaidOut(rect) || rect.bottom <= top) continue;
      if (isPendingHeight(block)) {
        unseen ??= block;
        continue;
      }
      return block;
    }
  }
  if (unseen) return unseen;
  for (let el = articleEl.lastElementChild; el; el = el.previousElementSibling) {
    const last = el.matches(CONTAINERS) ? blocksIn(el).pop() : undefined;
    if (last) return last;
  }
  return null;
}

/** Finds the place again, or returns null as long as it may still be rendered. */
export function findSavedBlock(
  articleEl: HTMLElement,
  saved: SavedAnchor,
  fillQueue: ProseFillQueue,
  allChunksMounted: boolean
): HTMLElement | null {
  for (const el of articleEl.children) {
    if (!(el instanceof HTMLElement)) continue;
    if (saved.blockId !== undefined) {
      const block = blocksIn(el)[0];
      if (block?.dataset.blockId === saved.blockId) return block;
    } else if (saved.chunkKey && el.dataset.chunkKey === saved.chunkKey) {
      fillQueue.write(el);
      const block = el.children[saved.childIndex];
      if (block instanceof HTMLElement) return block;
    }
  }
  if (!allChunksMounted) return null;

  // The text around the place changed. Take the same block nearest to the old line.
  fillQueue.writeAll();
  let best: HTMLElement | null = null;
  let bestDistance = Infinity;
  for (const block of articleEl.querySelectorAll<HTMLElement>(BLOCKS)) {
    const distance = Math.abs(getBlockLines(block).startLine - saved.line);
    if (
      distance < bestDistance &&
      block.tagName === saved.tagName &&
      blockText(block) === saved.text
    ) {
      best = block;
      bestDistance = distance;
    }
  }
  return best ?? findBlockByLine(articleEl, saved.line, true);
}

/**
 * Lays out the chunk around a node for good. Positions inside a chunk that was never on screen
 * are wrong, and switching back to `auto` can blank it for a frame.
 */
export function revealChunk(node: Node): void {
  const el = node instanceof Element ? node : node.parentElement;
  const chunk = el?.closest<HTMLElement>('.beread-prose-chunk');
  chunk?.style.setProperty('content-visibility', 'visible');
  chunk?.style.setProperty('contain', 'layout style paint');
}

/**
 * Keeps the text in view in place when something above it changes height: a part of the note
 * that only had an estimated height, a formula, an image. WebKit has scroll anchoring of its
 * own since macOS 27, but not for the first frames after a note is shown.
 */
export class ScrollAnchor {
  /** The block at the top of the view, or null at the start of the note. */
  block: HTMLElement | null = null;
  /** Distance from the top of the scroll container to the block. */
  offset = 0;
  private scrollTop = 0;

  clear(): void {
    this.block = null;
  }

  /** Takes the block that is at the top of the view now. */
  track(scrollEl: HTMLElement, articleEl: HTMLElement): void {
    const viewTop = scrollEl.getBoundingClientRect().top;
    this.scrollTop = scrollEl.scrollTop;
    this.block =
      this.scrollTop > 2
        ? findBlockAt(
            articleEl,
            viewTop + getScrollInset(scrollEl),
            viewTop + scrollEl.clientHeight,
            this.block?.isConnected ? this.block : null
          )
        : null;
    if (this.block) {
      const container = containerOf(this.block, articleEl);
      if (container && !hasRealHeight(container)) {
        revealChunk(this.block);
      }
      this.offset = this.block.getBoundingClientRect().top - viewTop;
    }
  }

  /** Scrolls the block to `offset` and keeps it there. */
  pin(scrollEl: HTMLElement, block: HTMLElement, offset: number): void {
    revealChunk(block);
    this.block = block;
    this.offset = offset;
    this.scrollTop = scrollEl.scrollTop;
    this.keep(scrollEl);
  }

  /**
   * Lays out chunks right above the anchored block when column width changes so WebKit does not
   * keep stale wider-column `contain-intrinsic-size: auto` boxes right above the viewport edge.
   */
  revealNearAbove(
    scrollEl: HTMLElement,
    articleEl: HTMLElement,
    fillQueue?: ProseFillQueue
  ): void {
    if (!this.block?.isConnected) return;
    let container: Element | null = this.block;
    while (container && container.parentElement !== articleEl) {
      container = container.parentElement;
    }
    if (!container) return;
    revealChunk(this.block);
    const budget = Math.max(720, scrollEl.clientHeight * 1.5);
    let covered = 0;
    for (
      let prev = container.previousElementSibling;
      prev && covered < budget;
      prev = prev.previousElementSibling
    ) {
      if (!(prev instanceof HTMLElement) || !prev.matches(CONTAINERS)) continue;
      fillQueue?.write(prev);
      revealChunk(prev);
      covered += Math.max(120, prev.getBoundingClientRect().height);
    }
  }

  /** Undoes a move of the block that was not caused by scrolling. Returns whether it scrolled. */
  keep(scrollEl: HTMLElement): boolean {
    if (!this.block?.isConnected) return false;
    this.offset -= scrollEl.scrollTop - this.scrollTop;
    const top =
      this.block.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
    const moved = Math.round(top - this.offset);
    if (Math.abs(moved) <= 1) {
      this.scrollTop = scrollEl.scrollTop;
      return false;
    }
    scrollEl.scrollTop += moved;
    this.scrollTop = scrollEl.scrollTop;
    return true;
  }

  save(): SavedAnchor | null {
    const { block } = this;
    if (!block) return null;
    return {
      offset: this.offset,
      line: getBlockLines(block).startLine,
      tagName: block.tagName,
      text: blockText(block),
      blockId: block.dataset.blockId,
      chunkKey: block.parentElement?.dataset.chunkKey,
      childIndex: block.parentElement
        ? Array.prototype.indexOf.call(block.parentElement.children, block)
        : -1,
    };
  }
}
