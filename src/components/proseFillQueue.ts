interface QueueEntry {
  html: string;
  write: () => void;
}

function compareDocumentOrder(a: HTMLElement, b: HTMLElement): number {
  if (a === b) return 0;
  const pos = a.compareDocumentPosition(b);
  if (pos & Node.DOCUMENT_POSITION_DISCONNECTED) return 0;
  if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
  if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  return 0;
}

export class ProseFillQueue {
  deferring = false;

  private readonly pending = new Map<HTMLElement, QueueEntry>();
  private last: HTMLElement | null = null;
  private unsorted = false;
  private focusIndex = 0;

  get size(): number {
    return this.pending.size;
  }

  has(el: HTMLElement): boolean {
    return this.pending.has(el);
  }

  add(el: HTMLElement, html: string, write: () => void): void {
    // In WebKit an empty element with content-visibility:auto that has been on
    // screen is remembered at height 0 and stays invisible even after it gets content.
    el.style.contentVisibility = 'hidden';
    if (this.pending.has(el)) {
      this.pending.set(el, { html, write });
      return;
    }
    if (this.pending.size > 0 && !this.unsorted) {
      const pos = this.last ? this.last.compareDocumentPosition(el) : 0;
      if (
        (pos & Node.DOCUMENT_POSITION_FOLLOWING) === 0 ||
        (pos & Node.DOCUMENT_POSITION_DISCONNECTED) !== 0
      ) {
        this.unsorted = true;
      }
    }
    this.pending.set(el, { html, write });
    this.last = el;
  }

  remove(el: HTMLElement): void {
    this.take(el);
  }

  write(el: HTMLElement): void {
    this.take(el)?.write();
  }

  writeNear(scrollEl: HTMLElement, marginPx: number): void {
    if (this.pending.size === 0) return;
    this.ensureSorted();

    const elements = Array.from(this.pending.keys());
    const scrollRect = scrollEl.getBoundingClientRect();
    const topEdge = scrollRect.top - marginPx;
    const bottomEdge = scrollRect.bottom + marginPx;

    const rects: (DOMRect | undefined)[] = new Array(elements.length);
    const getRect = (index: number): DOMRect => {
      let rect = rects[index];
      if (!rect) {
        rect = elements[index].getBoundingClientRect();
        rects[index] = rect;
      }
      return rect;
    };

    let lo = 0;
    let hi = elements.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (getRect(mid).bottom < topEdge) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    // Read all candidate rects before the first write because a write invalidates layout.
    const toWrite: HTMLElement[] = [];
    for (let i = lo; i < elements.length; i++) {
      const rect = getRect(i);
      if (rect.top > bottomEdge) break;
      if (rect.bottom >= topEdge) {
        toWrite.push(elements[i]);
      }
    }

    this.focusIndex = lo;

    for (const el of toWrite) {
      this.write(el);
    }
  }

  writeLine(line: number): void {
    if (this.pending.size === 0) return;
    this.ensureSorted();

    let best = -Infinity;
    let matches: HTMLElement[] = [];
    for (const el of this.pending.keys()) {
      const raw = el.getAttribute('data-seg-start-line');
      if (raw === null || raw.trim() === '') continue;
      const startLine = Number(raw);
      if (!Number.isFinite(startLine) || startLine > line) continue;
      if (startLine > best) {
        best = startLine;
        matches = [el];
      } else if (startLine === best) {
        matches.push(el);
      }
    }

    for (const el of matches) {
      this.write(el);
    }
  }

  writeContaining(text: string): void {
    if (!text || this.pending.size === 0) return;
    this.ensureSorted();

    const matches: HTMLElement[] = [];
    for (const [el, entry] of this.pending) {
      if (entry.html.includes(text)) {
        matches.push(el);
      }
    }

    for (const el of matches) {
      this.write(el);
    }
  }

  writeFor(budgetMs: number): void {
    if (this.pending.size === 0) return;
    this.ensureSorted();

    const elements = Array.from(this.pending.keys());
    let start = this.focusIndex;
    if (start < 0 || start >= elements.length) {
      start = 0;
      this.focusIndex = 0;
    }

    const deadline = performance.now() + budgetMs;
    let wrote = 0;
    for (let offset = 0; offset < elements.length; offset++) {
      const idx = (start + offset) % elements.length;
      const el = elements[idx];
      if (!this.pending.has(el)) continue;
      if (wrote > 0 && performance.now() >= deadline) break;
      if (idx < start) this.focusIndex = 0;
      this.write(el);
      wrote++;
    }
  }

  writeAll(): void {
    if (this.pending.size === 0) return;
    this.ensureSorted();

    for (const el of Array.from(this.pending.keys())) {
      this.write(el);
    }
  }

  private take(el: HTMLElement): QueueEntry | undefined {
    const entry = this.pending.get(el);
    if (!entry) return undefined;
    this.pending.delete(el);
    el.style.contentVisibility = '';
    if (this.pending.size === 0) {
      this.last = null;
      this.unsorted = false;
      this.focusIndex = 0;
    } else if (this.last === el) {
      this.last = null;
    }
    return entry;
  }

  private ensureSorted(): void {
    if (!this.unsorted) return;
    this.unsorted = false;
    if (this.pending.size <= 1) {
      this.last = this.pending.keys().next().value ?? null;
      return;
    }
    const entries = Array.from(this.pending.entries()).sort(([a], [b]) =>
      compareDocumentOrder(a, b)
    );
    this.pending.clear();
    for (const [el, entry] of entries) {
      this.pending.set(el, entry);
    }
    this.last = entries[entries.length - 1][0];
  }
}
