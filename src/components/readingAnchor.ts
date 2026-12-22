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

const isLaidOut = (rect: DOMRect): boolean => rect.width > 0 || rect.height > 0;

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

const blockText = (block: HTMLElement): string =>
  (block.textContent ?? '').trim().slice(0, SAVED_TEXT_LENGTH);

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
  while (container && container.parentElement !== articleEl) container = container.parentElement;
  return container;
}

function findBlockAt(
  articleEl: HTMLElement,
  top: number,
  near: HTMLElement | null
): HTMLElement | null {
  const endsAbove = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    return isLaidOut(rect) && rect.bottom <= top;
  };
  let start: Element | null =
    (near ? containerOf(near, articleEl) : null) ?? articleEl.firstElementChild;
  for (let el = start?.previousElementSibling; el; el = el.previousElementSibling) {
    if (!el.matches(CONTAINERS)) continue;
    start = el;
    if (endsAbove(el)) break;
  }
  for (let el = start; el; el = el.nextElementSibling) {
    if (!el.matches(CONTAINERS) || endsAbove(el)) continue;
    for (const block of blocksIn(el)) {
      const rect = block.getBoundingClientRect();
      if (isLaidOut(rect) && rect.bottom > top) return block;
    }
  }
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
  allChunksMounted: boolean
): HTMLElement | null {
  for (const el of articleEl.children) {
    if (!(el instanceof HTMLElement)) continue;
    if (saved.blockId !== undefined) {
      const block = blocksIn(el)[0];
      if (block?.dataset.blockId === saved.blockId) return block;
    } else if (saved.chunkKey && el.dataset.chunkKey === saved.chunkKey) {
      const block = el.children[saved.childIndex];
      if (block instanceof HTMLElement) return block;
    }
  }
  if (!allChunksMounted) return null;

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

/** Forces layout on a virtualized `.is-large-doc` chunk before jumping into it. */
export function revealChunk(node: Node): void {
  const el = node instanceof Element ? node : node.parentElement;
  const chunk = el?.closest<HTMLElement>('.beread-prose-chunk');
  chunk?.style.setProperty('content-visibility', 'visible');
  chunk?.style.setProperty('contain', 'layout style paint');
}

/** Tracks the top visible block for tab/mode restores and column-width re-anchoring. */
export class ScrollAnchor {
  block: HTMLElement | null = null;
  offset = 0;

  clear(): void {
    this.block = null;
  }

  track(scrollEl: HTMLElement, articleEl: HTMLElement): void {
    const viewTop = scrollEl.getBoundingClientRect().top;
    this.block =
      scrollEl.scrollTop > 2
        ? findBlockAt(
            articleEl,
            viewTop + getScrollInset(scrollEl),
            this.block?.isConnected ? this.block : null
          )
        : null;
    if (this.block) this.offset = this.block.getBoundingClientRect().top - viewTop;
  }

  pin(scrollEl: HTMLElement, block: HTMLElement, offset: number): void {
    revealChunk(block);
    this.block = block;
    this.offset = offset;
    const delta = Math.round(
      block.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - offset
    );
    if (Math.abs(delta) > 1) scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
  }

  restoreOffset(scrollEl: HTMLElement): boolean {
    if (!this.block?.isConnected || scrollEl.scrollTop <= 2) return false;
    const curTop = scrollEl.scrollTop;
    const hasBounds = scrollEl.scrollHeight > 0 || scrollEl.clientHeight > 0;
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    if (hasBounds && curTop >= maxScroll - 1) return false;
    const delta = Math.round(
      this.block.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - this.offset
    );
    if (Math.abs(delta) <= 1) return false;
    const nextTop = hasBounds
      ? Math.min(maxScroll, Math.max(0, curTop + delta))
      : Math.max(0, curTop + delta);
    if (Math.abs(nextTop - curTop) <= 1) return false;
    scrollEl.scrollTop = nextTop;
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
