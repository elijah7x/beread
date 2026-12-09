import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProseFillQueue } from './proseFillQueue';

function makeRect(top: number, bottom: number): DOMRect {
  return {
    top,
    bottom,
    left: 0,
    right: 600,
    x: 0,
    y: top,
    width: 600,
    height: bottom - top,
    toJSON() {
      return {};
    },
  };
}

function stubRect(
  el: HTMLElement,
  top: number,
  bottom: number,
  onRead?: () => void
): void {
  const rect = makeRect(top, bottom);
  vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
    onRead?.();
    return rect;
  });
}

function mountElements(count: number): {
  scrollEl: HTMLElement;
  elements: HTMLElement[];
} {
  const scrollEl = document.createElement('div');
  document.body.appendChild(scrollEl);
  const elements: HTMLElement[] = [];
  for (let i = 0; i < count; i++) {
    const el = document.createElement('div');
    scrollEl.appendChild(el);
    elements.push(el);
  }
  return { scrollEl, elements };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('ProseFillQueue', () => {
  it('writes only near elements in document order, including edges', () => {
    const queue = new ProseFillQueue();
    const { scrollEl, elements } = mountElements(6);
    stubRect(scrollEl, 200, 400);

    // Extended viewport with marginPx = 50 is [150, 450].
    const spans: [number, number][] = [
      [0, 149],   // above
      [100, 150], // touches top edge
      [200, 300], // inside
      [350, 420], // inside
      [450, 520], // touches bottom edge
      [451, 600], // below
    ];
    const written: number[] = [];

    elements.forEach((el, i) => {
      stubRect(el, spans[i][0], spans[i][1]);
      queue.add(el, `<p>${i}</p>`, () => written.push(i));
    });

    queue.writeNear(scrollEl, 50);

    expect(written).toEqual([1, 2, 3, 4]);
    expect(queue.has(elements[0])).toBe(true);
    expect(queue.has(elements[5])).toBe(true);
    expect(queue.size).toBe(2);
  });

  it('reads all rects before the first write in writeNear', () => {
    const queue = new ProseFillQueue();
    const { scrollEl, elements } = mountElements(6);
    const events: string[] = [];

    stubRect(scrollEl, 200, 400, () => events.push('read'));
    elements.forEach((el, i) => {
      stubRect(el, i * 100, (i + 1) * 100, () => events.push('read'));
      queue.add(el, `<p>${i}</p>`, () => events.push('write'));
    });

    queue.writeNear(scrollEl, 50);

    const firstWrite = events.indexOf('write');
    const lastRead = events.lastIndexOf('read');
    expect(firstWrite).toBeGreaterThan(0);
    expect(lastRead).toBeLessThan(firstWrite);
  });

  it('writes everything when all rects are 0 (jsdom default)', () => {
    const queue = new ProseFillQueue();
    const { scrollEl, elements } = mountElements(4);
    const written: number[] = [];

    elements.forEach((el, i) => {
      queue.add(el, `<p>${i}</p>`, () => written.push(i));
    });

    queue.writeNear(scrollEl, 0);

    expect(written).toEqual([0, 1, 2, 3]);
    expect(queue.size).toBe(0);
  });

  it('keeps place and replaces html and callback when re-adding', () => {
    const queue = new ProseFillQueue();
    const { elements } = mountElements(3);
    const written: string[] = [];
    const staleWrite = vi.fn(() => written.push('0-old'));

    queue.add(elements[0], '<p>old-marker</p>', staleWrite);
    queue.add(elements[1], '<p>1</p>', () => written.push('1'));
    queue.add(elements[2], '<p>2</p>', () => written.push('2'));
    queue.add(elements[0], '<p>new-marker</p>', () => written.push('0-new'));

    expect(queue.size).toBe(3);

    queue.writeContaining('old-marker');
    expect(written).toEqual([]);
    expect(staleWrite).not.toHaveBeenCalled();

    queue.writeAll();
    expect(staleWrite).not.toHaveBeenCalled();
    expect(written).toEqual(['0-new', '1', '2']);
  });

  it('handles elements added out of order in document order', () => {
    const queue = new ProseFillQueue();
    const { scrollEl, elements } = mountElements(4);
    stubRect(scrollEl, 50, 350);
    elements.forEach((el, i) => stubRect(el, i * 100, (i + 1) * 100));

    const written: number[] = [];
    for (const i of [2, 0, 3, 1]) {
      queue.add(elements[i], `<p>${i}</p>`, () => written.push(i));
    }

    queue.writeNear(scrollEl, 0);
    expect(written).toEqual([0, 1, 2, 3]);
    expect(queue.size).toBe(0);

    const ordered: number[] = [];
    for (const i of [3, 1, 2, 0]) {
      queue.add(elements[i], `<p>${i}</p>`, () => ordered.push(i));
    }

    vi.spyOn(performance, 'now').mockReturnValue(100);
    queue.writeFor(0);
    expect(ordered).toEqual([0]);

    queue.writeAll();
    expect(ordered).toEqual([0, 1, 2, 3]);
  });

  it('prevents writing and clears inline contentVisibility on remove', () => {
    const queue = new ProseFillQueue();
    const { elements } = mountElements(3);
    const firstWrite = vi.fn();
    const secondWrite = vi.fn();

    queue.add(elements[0], '<p>0</p>', firstWrite);
    queue.add(elements[1], '<p>1</p>', secondWrite);
    elements[2].style.contentVisibility = 'visible';

    expect(elements[0].style.contentVisibility).toBe('hidden');
    queue.remove(elements[0]);
    expect(elements[0].style.contentVisibility).toBe('');
    expect(queue.has(elements[0])).toBe(false);
    expect(queue.size).toBe(1);

    // Removing a non-waiting element does nothing.
    queue.remove(elements[2]);
    expect(elements[2].style.contentVisibility).toBe('visible');

    queue.writeAll();
    expect(firstWrite).not.toHaveBeenCalled();
    expect(secondWrite).toHaveBeenCalledTimes(1);
  });

  it('sets inline contentVisibility to hidden while waiting and clears it before write', () => {
    const queue = new ProseFillQueue();
    const { elements } = mountElements(2);
    let styleDuringWrite: string | null = null;

    expect(queue.deferring).toBe(false);
    queue.deferring = true;
    expect(queue.deferring).toBe(true);

    queue.add(elements[0], '<p>0</p>', () => {
      styleDuringWrite = elements[0].style.contentVisibility;
    });
    queue.add(elements[1], '<p>1</p>', () => {});

    expect(elements[0].style.contentVisibility).toBe('hidden');
    expect(elements[1].style.contentVisibility).toBe('hidden');

    queue.write(elements[0]);
    expect(styleDuringWrite).toBe('');
    expect(elements[0].style.contentVisibility).toBe('');
    expect(elements[1].style.contentVisibility).toBe('hidden');

    // Writing a non-waiting element does nothing.
    queue.write(elements[0]);

    queue.writeAll();
    expect(elements[1].style.contentVisibility).toBe('');
  });

  it('writes all waiting elements sharing the greatest start line <= target and ignores invalid ones', () => {
    const queue = new ProseFillQueue();
    const { elements } = mountElements(7);
    const attrs: (string | null)[] = ['1', null, '10', '10', 'bad', '', '25'];
    const written: number[] = [];

    elements.forEach((el, i) => {
      const attr = attrs[i];
      if (attr !== null) {
        el.setAttribute('data-seg-start-line', attr);
      }
      queue.add(el, `<p>${i}</p>`, () => written.push(i));
    });

    queue.writeLine(18);
    expect(written).toEqual([2, 3]);

    queue.writeLine(0);
    expect(written).toEqual([2, 3]);

    queue.writeLine(25);
    expect(written).toEqual([2, 3, 6]);
  });

  it('writes waiting elements containing text and ignores empty queries', () => {
    const queue = new ProseFillQueue();
    const { elements } = mountElements(3);
    const written: number[] = [];

    queue.add(elements[0], '<p>alpha</p>', () => written.push(0));
    queue.add(elements[1], '<p>beta needle</p>', () => written.push(1));
    queue.add(elements[2], '<p>gamma needle</p>', () => written.push(2));

    queue.writeContaining('');
    expect(written).toEqual([]);
    expect(queue.size).toBe(3);

    queue.writeContaining('needle');
    expect(written).toEqual([1, 2]);
    expect(queue.has(elements[0])).toBe(true);
    expect(queue.size).toBe(1);
  });

  it('writes exactly one element with writeFor(0) and stops after budgetMs', () => {
    const queue = new ProseFillQueue();
    const { elements } = mountElements(4);
    const written: number[] = [];
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    elements.forEach((el, i) => {
      queue.add(el, `<p>${i}</p>`, () => {
        written.push(i);
        now += 6;
      });
    });

    // Budget 0 writes exactly one even if performance.now() did not advance before the check.
    const singleQueue = new ProseFillQueue();
    const single = mountElements(3).elements;
    const singleWritten: number[] = [];
    single.forEach((el, i) => {
      singleQueue.add(el, `<p>${i}</p>`, () => singleWritten.push(i));
    });
    singleQueue.writeFor(0);
    expect(singleWritten).toEqual([0]);
    expect(singleQueue.size).toBe(2);

    // Budget 10 writes elements 0 (now=106) and 1 (now=112 >= 110), then stops.
    queue.writeFor(10);
    expect(written).toEqual([0, 1]);
    expect(queue.size).toBe(2);
  });

  it('empties the queue on writeAll and handles re-entrant queue mutations safely', () => {
    const queue = new ProseFillQueue();
    const { elements } = mountElements(4);
    const written: number[] = [];

    queue.add(elements[0], '<p>0</p>', () => {
      written.push(0);
      queue.remove(elements[1]);
      queue.add(elements[3], '<p>3</p>', () => written.push(3));
    });
    queue.add(elements[1], '<p>1</p>', () => written.push(1));
    queue.add(elements[2], '<p>2</p>', () => written.push(2));

    queue.writeAll();
    expect(written).toEqual([0, 2]);
    expect(queue.has(elements[3])).toBe(true);
    expect(queue.size).toBe(1);

    queue.writeAll();
    expect(written).toEqual([0, 2, 3]);
    expect(queue.size).toBe(0);
  });
});
