import * as bridge from '../services/bridge';
import { useVaultStore } from '../stores/vaultStore';
import type { TreeNode } from '../types';

interface PerfConfig {
  openPath: string;
  outPath: string;
}

export type LongTaskSource = 'longtask' | 'raf';

export interface LongTaskMetrics {
  longTaskSource: LongTaskSource;
  longTaskCount: number;
  longTaskMaxMs: number;
  longTaskTotalMs: number;
}

export interface PerfRoundResult extends LongTaskMetrics {
  round: number;
  kind: 'cold' | 'warm';
  tLoadedMs: number;
  tDomReadyMs: number;
  tFirstPaintMs: number;
  tLayoutMs: number;
  layoutReadMs: number;
  tScrollEndMs: number;
  tCompleteMs: number | null;
  domNodeCount: number;
  shadowNodeCount: number;
  scrollHeight: number;
  usedJSHeapSize: number | null;
}

export interface PerfScrollResult {
  frameCount: number;
  elapsedMs: number;
  reachedBottom: boolean;
  maxScrollPx: number;
  frameDeltaP50Ms: number;
  frameDeltaP95Ms: number;
  frameDeltaMaxMs: number;
  framesOver33Ms: number;
}

export interface PerfReloadResult extends LongTaskMetrics {
  path: 'updateContentFromEditor';
  elapsedMs: number | null;
  timedOut: boolean;
  scrollTopBefore: number;
  scrollTopAfter: number;
  scrollTopDelta: number;
  scrollHeightBefore: number;
  scrollHeightAfter: number;
  minScrollHeight: number;
  domNodeCount: number;
  shadowNodeCount: number;
  usedJSHeapSize: number | null;
}

export interface PerfReport {
  filePath: string;
  requestedPath: string;
  vaultPath: string;
  switchFilePath: string | null;
  byteLength: number;
  lineCount: number;
  domNodeCount: number;
  shadowNodeCount: number;
  usedJSHeapSize: number | null;
  userAgent: string;
  rounds: PerfRoundResult[];
  continuousScroll: PerfScrollResult | null;
  sameFileReload: PerfReloadResult | null;
  totalElapsedMs: number;
  error?: string;
}

const PROBE_TIMEOUT_MS = 120_000;
const INITIAL_VAULT_WAIT_MS = 5_000;
const RENDER_COMPLETE_TIMEOUT_MS = 60_000;
const LONG_TASK_THRESHOLD_MS = 50;
const CONTINUOUS_SCROLL_STEP_PX = 40;
const CONTINUOUS_SCROLL_MAX_MS = 6_000;
const SCROLL_JANK_THRESHOLD_MS = 33;
const RELOAD_STABLE_TIMEOUT_MS = 30_000;
const RELOAD_STABLE_FRAME_COUNT = 2;
const RELOAD_MARKER_LINE = 'BeRead perf reload probe line.';
const READING_BLOCK_SELECTOR = '.beread-prose, .beread-html-block';
const READING_SCROLL_SELECTOR = '.beread-reading-scroll';
const RENDER_COMPLETE_SELECTOR = `${READING_SCROLL_SELECTOR}[data-render-complete="true"]`;

let probeInvoked = false;

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize?: number;
  };
}

function readUsedJsHeapSize(): number | null {
  const perf = performance as PerformanceWithMemory;
  const used = perf.memory?.usedJSHeapSize;
  return typeof used === 'number' && Number.isFinite(used) ? used : null;
}

function countShadowNodes(root: Document | ShadowRoot = document): number {
  let count = 0;
  const stack: Array<{ node: ParentNode; isShadow: boolean }> = [
    {
      node: root,
      isShadow: typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot,
    },
  ];
  while (stack.length > 0) {
    const { node, isShadow } = stack.pop()!;
    const elements = node.querySelectorAll('*');
    if (isShadow) {
      count += elements.length;
    }
    for (let i = 0; i < elements.length; i++) {
      const sr = elements[i].shadowRoot;
      if (sr) {
        stack.push({ node: sr, isShadow: true });
      }
    }
  }
  return count;
}

function computePercentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedAsc.length) - 1;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, rank));
  return sortedAsc[idx];
}

function insertLineAtMiddle(content: string): string {
  if (content.length === 0) return RELOAD_MARKER_LINE;
  const lines = content.split('\n');
  const mid = Math.floor(lines.length / 2);
  return [...lines.slice(0, mid), RELOAD_MARKER_LINE, ...lines.slice(mid)].join(
    '\n'
  );
}

function supportsLongTaskObserver(): boolean {
  return (
    typeof PerformanceObserver !== 'undefined' &&
    Array.isArray(PerformanceObserver.supportedEntryTypes) &&
    PerformanceObserver.supportedEntryTypes.includes('longtask')
  );
}

interface LongTaskTracker {
  stop: () => LongTaskMetrics;
}

function createLongTaskTracker(): LongTaskTracker {
  let stopped = false;
  let cached: LongTaskMetrics | null = null;
  let count = 0;
  let maxMs = 0;
  let totalMs = 0;

  if (supportsLongTaskObserver()) {
    const startTs = performance.now();
    const recordEntries = (entries: PerformanceEntryList) => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.startTime + entry.duration < startTs) continue;
        if (entry.duration > 0) {
          count += 1;
          totalMs += entry.duration;
          if (entry.duration > maxMs) {
            maxMs = entry.duration;
          }
        }
      }
    };

    try {
      const observer = new PerformanceObserver((list) => {
        if (stopped) return;
        recordEntries(list.getEntries());
      });
      observer.observe({ entryTypes: ['longtask'] });

      return {
        stop(): LongTaskMetrics {
          if (cached) return cached;
          stopped = true;
          try {
            recordEntries(observer.takeRecords());
          } catch {
            // Ignore takeRecords errors on unsupported implementations.
          }
          observer.disconnect();
          cached = {
            longTaskSource: 'longtask',
            longTaskCount: count,
            longTaskMaxMs: roundMs(maxMs),
            longTaskTotalMs: roundMs(totalMs),
          };
          return cached;
        },
      };
    } catch {
      // Fall through to rAF frame-interval sampling if observe('longtask') fails.
    }
  }

  let prevTs = performance.now();
  let rafId: number | null = null;

  const recordFrameDelta = (delta: number) => {
    if (delta > LONG_TASK_THRESHOLD_MS) {
      count += 1;
      totalMs += delta;
      if (delta > maxMs) {
        maxMs = delta;
      }
    }
  };

  const tick = () => {
    if (stopped) return;
    const now = performance.now();
    const delta = now - prevTs;
    prevTs = now;
    recordFrameDelta(delta);
    rafId = window.requestAnimationFrame(tick);
  };
  rafId = window.requestAnimationFrame(tick);

  return {
    stop(): LongTaskMetrics {
      if (cached) return cached;
      stopped = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      recordFrameDelta(performance.now() - prevTs);
      cached = {
        longTaskSource: 'raf',
        longTaskCount: count,
        longTaskMaxMs: roundMs(maxMs),
        longTaskTotalMs: roundMs(totalMs),
      };
      return cached;
    },
  };
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const trimmed = content.endsWith('\n') ? content.slice(0, -1) : content;
  return trimmed.split(/\r?\n/).length;
}

function isMarkdownNode(node: TreeNode): boolean {
  return (
    !node.isDir &&
    (node.isMarkdown || /\.(md|markdown|mdx)$/i.test(node.name))
  );
}

function resolveTargetInTree(
  tree: TreeNode[],
  canonicalPath: string,
  fileName: string
): string {
  for (const node of tree) {
    if (!node.isDir && node.path === canonicalPath) {
      return node.path;
    }
  }
  for (const node of tree) {
    if (!node.isDir && node.name === fileName) {
      return node.path;
    }
  }
  return canonicalPath;
}

function findSwitchFile(
  tree: TreeNode[],
  targetPath: string,
  targetName: string
): string | null {
  // 1. Prefer another Markdown file in the same directory (vault root).
  for (const node of tree) {
    if (
      !node.isDir &&
      !node.isIcloudPlaceholder &&
      isMarkdownNode(node) &&
      node.path !== targetPath &&
      node.name !== targetName
    ) {
      return node.path;
    }
  }

  // 2. Fallback: pick any other Markdown file anywhere in the vault tree.
  const searchNested = (nodes: TreeNode[]): string | null => {
    for (const node of nodes) {
      if (
        !node.isDir &&
        !node.isIcloudPlaceholder &&
        isMarkdownNode(node) &&
        node.path !== targetPath
      ) {
        return node.path;
      }
      if (node.isDir && node.children) {
        const found = searchNested(node.children);
        if (found) return found;
      }
    }
    return null;
  };

  return searchNested(tree);
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

async function nextTwoAnimationFrames(): Promise<void> {
  await nextAnimationFrame();
  await nextAnimationFrame();
}

function waitForInitialVaultSettled(
  maxWaitMs: number,
  isAborted: () => boolean,
  setActiveCancel?: (fn: (() => void) | null) => void
): Promise<void> {
  let sawSwitching = useVaultStore.getState().isSwitchingVault;

  const isSettled = () => {
    const s = useVaultStore.getState();
    if (s.isSwitchingVault) {
      sawSwitching = true;
      return false;
    }
    // Once initVault() clears isSwitchingVault in its finally block, initial
    // vault setup has finished (even on empty vaults or startup errors).
    if (sawSwitching) {
      return true;
    }
    // Otherwise initVault() already finished before we subscribed.
    return (
      Boolean(s.vaultPath) ||
      Boolean(s.vaultName) ||
      s.activePath !== null ||
      s.statusMessage !== null
    );
  };

  if (isSettled() || isAborted()) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let done = false;
    let timer = 0;
    let unsubscribe: () => void = () => {};
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      unsubscribe();
      setActiveCancel?.(null);
      resolve();
    };

    setActiveCancel?.(finish);
    timer = window.setTimeout(finish, maxWaitMs);
    unsubscribe = useVaultStore.subscribe(() => {
      if (isSettled() || isAborted()) {
        finish();
      }
    });

    if (isSettled() || isAborted()) {
      finish();
    }
  });
}

async function waitForEmptyReadingSurface(
  isAborted: () => boolean
): Promise<void> {
  for (let i = 0; i < 12; i++) {
    if (isAborted()) return;
    if (document.querySelector(READING_BLOCK_SELECTOR) === null) {
      await nextAnimationFrame();
      return;
    }
    await nextAnimationFrame();
  }
}

interface DomWaitHandle {
  markSelectDone: (targetHasNonEmptyContent: boolean, sameContentAsPrev: boolean) => void;
  waitForReady: () => Promise<number>;
  cancel: () => void;
}

function createDomReadyWatcher(
  container: HTMLElement,
  isAborted: () => boolean
): DomWaitHandle {
  const prevEls = Array.from(
    container.querySelectorAll<HTMLElement>(READING_BLOCK_SELECTOR)
  );
  const hadPrevBlocks = prevEls.length > 0;
  const prevElSet = new Set<HTMLElement>(prevEls);
  const prevFirstChild = new Map<HTMLElement, ChildNode | null>();
  for (const el of prevEls) {
    prevFirstChild.set(el, el.firstChild);
  }

  let selectDone = false;
  let targetHasNonEmptyContent = true;
  let sameContentAsPrev = false;
  let mutatedAfterStart = false;
  let domReadyAt: number | null = null;
  let resolveReady: ((ts: number) => void) | null = null;
  let observer: MutationObserver | null = null;
  let rafId: number | null = null;

  const readyPromise = new Promise<number>((resolve) => {
    resolveReady = resolve;
  });

  const stopWatching = () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const isDomReadyNow = (): boolean => {
    if (!selectDone) return false;
    // An empty or frontmatter-only document renders no prose/HTML blocks;
    // that is a valid finished state, not something to wait for.
    if (!targetHasNonEmptyContent) return true;
    const currentEls = Array.from(
      container.querySelectorAll<HTMLElement>(READING_BLOCK_SELECTOR)
    );
    if (currentEls.length === 0) return false;

    if (!hadPrevBlocks) {
      if (!targetHasNonEmptyContent) return true;
      return currentEls.some(
        (el) =>
          el.classList.contains('beread-html-block') || el.childNodes.length > 0
      );
    }

    if (!mutatedAfterStart) return false;
    return currentEls.some((el) => {
      if (!prevElSet.has(el)) {
        return (
          !targetHasNonEmptyContent ||
          el.classList.contains('beread-html-block') ||
          el.childNodes.length > 0
        );
      }
      if (el.classList.contains('beread-prose')) {
        return el.firstChild !== prevFirstChild.get(el);
      }
      return false;
    });
  };

  const checkAndResolve = () => {
    if (domReadyAt !== null) return;
    if (isDomReadyNow()) {
      domReadyAt = performance.now();
      stopWatching();
      resolveReady?.(domReadyAt);
    }
  };

  observer = new MutationObserver(() => {
    mutatedAfterStart = true;
    checkAndResolve();
  });
  observer.observe(container, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  const startRafPoll = () => {
    let frames = 0;
    const tick = () => {
      if (domReadyAt !== null || isAborted()) return;
      checkAndResolve();
      if (domReadyAt !== null) return;
      frames += 1;
      if (
        sameContentAsPrev &&
        frames >= 2 &&
        container.querySelector(READING_BLOCK_SELECTOR) !== null
      ) {
        domReadyAt = performance.now();
        stopWatching();
        resolveReady?.(domReadyAt);
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
  };

  return {
    markSelectDone(hasNonEmpty: boolean, sameAsPrev: boolean) {
      targetHasNonEmptyContent = hasNonEmpty;
      sameContentAsPrev = sameAsPrev;
      selectDone = true;
      checkAndResolve();
      if (domReadyAt === null) {
        startRafPoll();
      }
    },
    waitForReady() {
      if (domReadyAt !== null) {
        return Promise.resolve(domReadyAt);
      }
      return readyPromise;
    },
    cancel() {
      stopWatching();
      resolveReady?.(performance.now());
    },
  };
}

async function switchToFileAndWaitDom(
  filePath: string,
  isAborted: () => boolean,
  setActiveCancel: (fn: (() => void) | null) => void
): Promise<void> {
  const container =
    document.querySelector<HTMLElement>('.beread-editor-viewport') ??
    document.body;
  const prevContent = useVaultStore.getState().content;
  const watcher = createDomReadyWatcher(container, isAborted);
  setActiveCancel(() => watcher.cancel());

  try {
    await useVaultStore.getState().selectFile(filePath);
    if (isAborted()) return;
    const state = useVaultStore.getState();
    watcher.markSelectDone(
      state.content.trim().length > 0,
      state.content === prevContent
    );
    await watcher.waitForReady();
    if (isAborted()) return;
    await nextTwoAnimationFrames();
  } finally {
    watcher.cancel();
    setActiveCancel(null);
  }
}

interface RenderCompleteWaitHandle {
  waitForComplete: () => Promise<number | null>;
  cancel: () => void;
}

function createRenderCompleteWatcher(
  container: HTMLElement,
  isAborted: () => boolean,
  timeoutMs: number
): RenderCompleteWaitHandle {
  if (container.querySelector(RENDER_COMPLETE_SELECTOR) !== null) {
    const now = performance.now();
    return {
      waitForComplete: () => Promise.resolve(now),
      cancel: () => {},
    };
  }

  let settled = false;
  let completedAt: number | null = null;
  let resolvePromise: ((ts: number | null) => void) | null = null;
  let observer: MutationObserver | null = null;
  let timerId: number | null = null;

  const promise = new Promise<number | null>((resolve) => {
    resolvePromise = resolve;
  });

  const finish = (ts: number | null) => {
    if (settled) return;
    settled = true;
    completedAt = ts;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    resolvePromise?.(ts);
  };

  const check = () => {
    if (settled) return;
    if (isAborted()) {
      finish(null);
      return;
    }
    if (container.querySelector(RENDER_COMPLETE_SELECTOR) !== null) {
      finish(performance.now());
    }
  };

  observer = new MutationObserver(() => {
    check();
  });
  observer.observe(container, {
    attributes: true,
    attributeFilter: ['data-render-complete'],
    childList: true,
    subtree: true,
  });

  timerId = window.setTimeout(() => {
    finish(null);
  }, timeoutMs);

  check();

  return {
    waitForComplete() {
      if (settled) {
        return Promise.resolve(completedAt);
      }
      return promise;
    },
    cancel() {
      finish(null);
    },
  };
}

async function measureOpenRound(
  round: number,
  kind: 'cold' | 'warm',
  targetPath: string,
  isAborted: () => boolean,
  setActiveCancel: (fn: (() => void) | null) => void
): Promise<PerfRoundResult> {
  const container =
    document.querySelector<HTMLElement>('.beread-editor-viewport') ??
    document.body;
  const prevContent = useVaultStore.getState().content;
  const watcher = createDomReadyWatcher(container, isAborted);
  let completeWatcher: RenderCompleteWaitHandle | null = null;
  const longTaskTracker = createLongTaskTracker();
  setActiveCancel(() => {
    watcher.cancel();
    completeWatcher?.cancel();
  });

  try {
    const t0 = performance.now();
    await useVaultStore.getState().selectFile(targetPath);
    const tLoaded = performance.now();

    if (isAborted()) {
      throw new Error('Perf probe aborted');
    }

    const stateAfterSelect = useVaultStore.getState();
    if (
      stateAfterSelect.statusMessage &&
      /^Cannot open file:/.test(stateAfterSelect.statusMessage)
    ) {
      throw new Error(stateAfterSelect.statusMessage);
    }
    if (!stateAfterSelect.activePath) {
      throw new Error(`selectFile did not activate target file: ${targetPath}`);
    }

    watcher.markSelectDone(
      stateAfterSelect.content.trim().length > 0,
      stateAfterSelect.content === prevContent
    );
    const rawDomReady = await watcher.waitForReady();
    if (isAborted()) {
      throw new Error('Perf probe aborted');
    }

    const tDomReady = Math.max(tLoaded, rawDomReady);
    completeWatcher = createRenderCompleteWatcher(
      container,
      isAborted,
      RENDER_COMPLETE_TIMEOUT_MS
    );

    await nextTwoAnimationFrames();
    const tFirstPaint = performance.now();

    const layoutStart = performance.now();
    const docScrollEl = document.scrollingElement ?? document.documentElement;
    void docScrollEl.scrollHeight;
    const readingScrollEl = document.querySelector<HTMLElement>(
      READING_SCROLL_SELECTOR
    );
    const readingScrollHeight = readingScrollEl
      ? readingScrollEl.scrollHeight
      : docScrollEl.scrollHeight;
    const tLayout = performance.now();
    const layoutReadMs = tLayout - layoutStart;

    // Scroll only after progressive rendering is complete, so the measured
    // end is the real document end rather than a partially mounted one.
    const rawComplete = await completeWatcher.waitForComplete();
    if (isAborted()) {
      throw new Error('Perf probe aborted');
    }
    if (readingScrollEl) {
      readingScrollEl.scrollTop = readingScrollEl.scrollHeight;
    } else {
      docScrollEl.scrollTop = docScrollEl.scrollHeight;
    }
    await nextTwoAnimationFrames();
    const tScrollEnd = performance.now();
    const longTaskMetrics = longTaskTracker.stop();
    const tCompleteMs =
      rawComplete !== null ? roundMs(Math.max(tDomReady, rawComplete) - t0) : null;

    const domNodeCount = document.getElementsByTagName('*').length;
    const shadowNodeCount = countShadowNodes(document);
    const usedJSHeapSize = readUsedJsHeapSize();

    if (readingScrollEl) {
      readingScrollEl.scrollTop = 0;
    }

    return {
      round,
      kind,
      tLoadedMs: roundMs(tLoaded - t0),
      tDomReadyMs: roundMs(tDomReady - t0),
      tFirstPaintMs: roundMs(tFirstPaint - t0),
      tLayoutMs: roundMs(tLayout - t0),
      layoutReadMs: roundMs(layoutReadMs),
      tScrollEndMs: roundMs(tScrollEnd - t0),
      tCompleteMs,
      domNodeCount,
      shadowNodeCount,
      scrollHeight: readingScrollHeight,
      ...longTaskMetrics,
      usedJSHeapSize,
    };
  } finally {
    longTaskTracker.stop();
    watcher.cancel();
    completeWatcher?.cancel();
    setActiveCancel(null);
  }
}

function getReadingScrollElement(): HTMLElement {
  const docScrollEl = (document.scrollingElement ??
    document.documentElement) as HTMLElement;
  return (
    document.querySelector<HTMLElement>(READING_SCROLL_SELECTOR) ?? docScrollEl
  );
}

async function measureContinuousScroll(
  isAborted: () => boolean,
  setActiveCancel: (fn: (() => void) | null) => void
): Promise<PerfScrollResult | null> {
  const scrollEl = getReadingScrollElement();
  scrollEl.scrollTop = 0;
  await nextTwoAnimationFrames();
  if (isAborted()) return null;

  const initialMaxScroll = Math.max(
    0,
    scrollEl.scrollHeight - scrollEl.clientHeight
  );
  if (initialMaxScroll <= 0) {
    return {
      frameCount: 0,
      elapsedMs: 0,
      reachedBottom: true,
      maxScrollPx: 0,
      frameDeltaP50Ms: 0,
      frameDeltaP95Ms: 0,
      frameDeltaMaxMs: 0,
      framesOver33Ms: 0,
    };
  }

  return new Promise<PerfScrollResult | null>((resolve) => {
    const startTs = performance.now();
    let prevTs: number | null = null;
    let targetTop = 0;
    let reachedBottom = false;
    let pendingFinalFrame = false;
    let maxScrollSeen = initialMaxScroll;
    let rafId: number | null = null;
    let settled = false;
    const frameDeltas: number[] = [];

    const finish = (abortedNow: boolean) => {
      if (settled) return;
      settled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      setActiveCancel(null);
      if (abortedNow) {
        resolve(null);
        return;
      }
      const elapsedMs = roundMs(performance.now() - startTs);
      const sorted = [...frameDeltas].sort((a, b) => a - b);
      let framesOver33Ms = 0;
      for (let i = 0; i < frameDeltas.length; i++) {
        if (frameDeltas[i] > SCROLL_JANK_THRESHOLD_MS) {
          framesOver33Ms += 1;
        }
      }
      resolve({
        frameCount: frameDeltas.length,
        elapsedMs,
        reachedBottom,
        maxScrollPx: Math.round(maxScrollSeen),
        frameDeltaP50Ms: roundMs(computePercentile(sorted, 50)),
        frameDeltaP95Ms: roundMs(computePercentile(sorted, 95)),
        frameDeltaMaxMs: roundMs(
          sorted.length > 0 ? sorted[sorted.length - 1] : 0
        ),
        framesOver33Ms,
      });
    };

    setActiveCancel(() => finish(true));

    const tick = () => {
      if (settled) return;
      if (isAborted()) {
        finish(true);
        return;
      }
      const now = performance.now();
      if (prevTs !== null) {
        frameDeltas.push(now - prevTs);
      }
      prevTs = now;

      if (pendingFinalFrame) {
        finish(false);
        return;
      }

      const currentMaxScroll = Math.max(
        0,
        scrollEl.scrollHeight - scrollEl.clientHeight
      );
      if (currentMaxScroll > maxScrollSeen) {
        maxScrollSeen = currentMaxScroll;
      }

      if (now - startTs >= CONTINUOUS_SCROLL_MAX_MS) {
        finish(false);
        return;
      }

      targetTop += CONTINUOUS_SCROLL_STEP_PX;
      if (targetTop >= currentMaxScroll) {
        scrollEl.scrollTop = currentMaxScroll;
        reachedBottom = true;
        pendingFinalFrame = true;
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      scrollEl.scrollTop = targetTop;
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
  });
}

async function measureSameFileReload(
  isAborted: () => boolean,
  setActiveCancel: (fn: (() => void) | null) => void
): Promise<PerfReloadResult | null> {
  const storeState = useVaultStore.getState();
  if (!storeState.activePath) return null;

  const originalContent = storeState.content;
  const mutatedContent = insertLineAtMiddle(originalContent);
  const container =
    document.querySelector<HTMLElement>('.beread-editor-viewport') ??
    document.body;
  const scrollEl = getReadingScrollElement();

  // Position in the middle of the document so scroll preservation and
  // scrollHeight collapse during reload are meaningfully exercised.
  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  const initialTargetTop = maxScroll > 0 ? Math.round(maxScroll * 0.5) : 0;
  scrollEl.scrollTop = initialTargetTop;
  await nextTwoAnimationFrames();
  if (isAborted()) return null;

  const scrollTopBefore = scrollEl.scrollTop;
  const scrollHeightBefore = scrollEl.scrollHeight;
  const longTaskTracker = createLongTaskTracker();

  let minScrollHeight = Infinity;
  let timedOut = false;
  let settledAt: number | null = null;
  let t0 = performance.now();
  let mutated = false;

  try {
    t0 = performance.now();
    // Drive the same-file re-render purely in memory via updateContentFromEditor
    // (never touches disk; handleExternalFileChange reads from disk and no-ops
    // without a real disk write).
    useVaultStore.getState().updateContentFromEditor(mutatedContent);
    mutated = true;

    await new Promise<void>((resolve) => {
      let prevCompleteHeight: number | null = null;
      let stableFrames = 0;
      let rafId: number | null = null;
      let timerId: number | null = null;
      let done = false;

      const finish = () => {
        if (done) return;
        done = true;
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
        setActiveCancel(null);
        resolve();
      };

      setActiveCancel(finish);
      timerId = window.setTimeout(() => {
        timedOut = true;
        finish();
      }, RELOAD_STABLE_TIMEOUT_MS);

      const tick = () => {
        if (done) return;
        if (isAborted()) {
          finish();
          return;
        }
        const currentScrollEl = getReadingScrollElement();
        const currentHeight = currentScrollEl.scrollHeight;
        if (currentHeight < minScrollHeight) {
          minScrollHeight = currentHeight;
        }

        const isComplete =
          container.querySelector(RENDER_COMPLETE_SELECTOR) !== null;
        if (isComplete) {
          if (
            prevCompleteHeight !== null &&
            currentHeight === prevCompleteHeight
          ) {
            stableFrames += 1;
            if (stableFrames >= RELOAD_STABLE_FRAME_COUNT) {
              settledAt = performance.now();
              finish();
              return;
            }
          } else {
            prevCompleteHeight = currentHeight;
            stableFrames = 0;
          }
        } else {
          prevCompleteHeight = null;
          stableFrames = 0;
        }

        rafId = window.requestAnimationFrame(tick);
      };

      rafId = window.requestAnimationFrame(tick);
    });

    if (isAborted()) return null;

    const longTaskMetrics = longTaskTracker.stop();
    const finalScrollEl = getReadingScrollElement();
    const scrollTopAfter = finalScrollEl.scrollTop;
    const scrollHeightAfter = finalScrollEl.scrollHeight;
    const domNodeCount = document.getElementsByTagName('*').length;
    const shadowNodeCount = countShadowNodes(document);
    const usedJSHeapSize = readUsedJsHeapSize();

    return {
      path: 'updateContentFromEditor',
      elapsedMs: settledAt !== null ? roundMs(settledAt - t0) : null,
      timedOut,
      scrollTopBefore: roundMs(scrollTopBefore),
      scrollTopAfter: roundMs(scrollTopAfter),
      scrollTopDelta: roundMs(scrollTopAfter - scrollTopBefore),
      scrollHeightBefore,
      scrollHeightAfter,
      minScrollHeight:
        minScrollHeight === Infinity ? scrollHeightAfter : minScrollHeight,
      domNodeCount,
      shadowNodeCount,
      ...longTaskMetrics,
      usedJSHeapSize,
    };
  } finally {
    longTaskTracker.stop();
    setActiveCancel(null);
    if (mutated) {
      useVaultStore.getState().updateContentFromEditor(originalContent);
    }
  }
}

let perfConfigPromise: Promise<PerfConfig | null> | null = null;

/** Cached `perf_config` lookup; null outside Tauri or when no probe is configured. */
export function getPerfProbeConfig(): Promise<PerfConfig | null> {
  if (!perfConfigPromise) {
    perfConfigPromise = bridge.isTauriRuntime()
      ? import('@tauri-apps/api/core')
          .then(({ invoke }) => invoke<PerfConfig | null>('perf_config'))
          .catch(() => null)
      : Promise.resolve(null);
  }
  return perfConfigPromise;
}

export async function runOpenProbeIfConfigured(): Promise<void> {
  if (probeInvoked) return;
  probeInvoked = true;

  if (!bridge.isTauriRuntime()) {
    return;
  }

  const { invoke } = await import('@tauri-apps/api/core');
  const config = await getPerfProbeConfig();
  if (!config || !config.openPath || !config.outPath) {
    return;
  }

  const probeStart = performance.now();
  const rounds: PerfRoundResult[] = [];
  let continuousScroll: PerfScrollResult | null = null;
  let sameFileReload: PerfReloadResult | null = null;
  let aborted = false;
  let reported = false;
  let activeCancel: (() => void) | null = null;

  let resolvedFilePath = config.openPath;
  let resolvedVaultPath = '';
  let switchFilePath: string | null = null;
  let byteLength = 0;
  let lineCount = 0;

  const isAborted = () => aborted;
  const setActiveCancel = (fn: (() => void) | null) => {
    activeCancel = fn;
  };

  const buildReport = (error?: string): PerfReport => {
    const lastRound = rounds.length > 0 ? rounds[rounds.length - 1] : null;
    const lastRoundDomCount = lastRound
      ? lastRound.domNodeCount
      : document.getElementsByTagName('*').length;
    const lastRoundShadowCount = lastRound
      ? lastRound.shadowNodeCount
      : countShadowNodes(document);
    const lastUsedJsHeapSize = lastRound
      ? lastRound.usedJSHeapSize
      : readUsedJsHeapSize();
    const report: PerfReport = {
      filePath: resolvedFilePath,
      requestedPath: config.openPath,
      vaultPath: resolvedVaultPath,
      switchFilePath,
      byteLength,
      lineCount,
      domNodeCount: lastRoundDomCount,
      shadowNodeCount: lastRoundShadowCount,
      usedJSHeapSize: lastUsedJsHeapSize,
      userAgent: navigator.userAgent,
      rounds,
      continuousScroll,
      sameFileReload,
      totalElapsedMs: roundMs(performance.now() - probeStart),
    };
    if (error !== undefined) {
      report.error = error;
    }
    return report;
  };

  const reportOnce = async (error?: string): Promise<void> => {
    if (reported) return;
    reported = true;
    const json = JSON.stringify(buildReport(error), null, 2);
    await invoke('perf_report', { json });
  };

  const timeoutId = window.setTimeout(() => {
    aborted = true;
    activeCancel?.();
    void reportOnce(`Perf probe timed out after ${PROBE_TIMEOUT_MS}ms`);
  }, PROBE_TIMEOUT_MS);

  try {
    // Wait for App's mount initVault() to finish so it cannot overwrite our vault.
    await waitForInitialVaultSettled(
      INITIAL_VAULT_WAIT_MS,
      isAborted,
      setActiveCancel
    );
    if (aborted) return;

    const normalizedOpenPath = config.openPath.replace(/\/+$/, '');
    const lastSlash = normalizedOpenPath.lastIndexOf('/');
    if (lastSlash < 0 || lastSlash === normalizedOpenPath.length - 1) {
      throw new Error(
        `BEREAD_PERF_OPEN must be an absolute file path: ${config.openPath}`
      );
    }

    const vaultDir = lastSlash > 0 ? normalizedOpenPath.slice(0, lastSlash) : '/';
    const fileName = normalizedOpenPath.slice(lastSlash + 1);

    // Open the parent directory via bridge + store state without auto-selecting a file,
    // so Round 1 measures a true cold open via vaultStore.selectFile.
    const vaultInfo = await bridge.openVault(vaultDir);
    if (aborted) return;

    const tree = await bridge.listVaultTree(vaultInfo.rootPath);
    if (aborted) return;

    resolvedVaultPath = vaultInfo.rootPath;
    const canonicalCandidate = `${vaultInfo.rootPath.replace(/\/+$/, '')}/${fileName}`;
    resolvedFilePath = resolveTargetInTree(tree, canonicalCandidate, fileName);
    switchFilePath = findSwitchFile(tree, resolvedFilePath, fileName);

    useVaultStore.setState({
      vaultPath: vaultInfo.rootPath,
      vaultName: vaultInfo.name,
      isIcloudDrive: vaultInfo.isIcloudDrive,
      tree,
      activePath: null,
      content: '',
      savedContent: '',
      lastDiskContent: '',
      sha256: '',
      isDirty: false,
      externalConflict: null,
      undoStack: [],
      redoStack: [],
      viewMode: 'read',
      statusMessage: null,
    });

    await waitForEmptyReadingSurface(isAborted);
    if (aborted) return;

    // Round 1: cold open
    const round1 = await measureOpenRound(
      1,
      'cold',
      resolvedFilePath,
      isAborted,
      setActiveCancel
    );
    rounds.push(round1);

    const storeAfterCold = useVaultStore.getState();
    resolvedFilePath = storeAfterCold.activePath ?? resolvedFilePath;
    byteLength = new TextEncoder().encode(storeAfterCold.content).length;
    lineCount = countLines(storeAfterCold.content);

    // Re-check switchFilePath in case target was canonicalized differently (e.g. symlink)
    if (switchFilePath === resolvedFilePath) {
      switchFilePath = findSwitchFile(tree, resolvedFilePath, fileName);
    }

    // Rounds 2 & 3: switch to another Markdown file, then back to target
    if (switchFilePath && !aborted) {
      for (const roundNum of [2, 3]) {
        if (aborted) break;
        await switchToFileAndWaitDom(
          switchFilePath,
          isAborted,
          setActiveCancel
        );
        if (aborted) break;
        const warmRound = await measureOpenRound(
          roundNum,
          'warm',
          resolvedFilePath,
          isAborted,
          setActiveCancel
        );
        rounds.push(warmRound);
      }
    }

    // Continuous scroll round: drive rAF scrollTop ~40px/frame from top to bottom (max 6s)
    if (!aborted) {
      continuousScroll = await measureContinuousScroll(
        isAborted,
        setActiveCancel
      );
    }

    // Same-file reload round: simulate an in-memory content change and measure
    // time to DOM stability, scrollTop preservation, and minimum scrollHeight.
    if (!aborted) {
      sameFileReload = await measureSameFileReload(isAborted, setActiveCancel);
      if (!aborted) {
        await nextTwoAnimationFrames();
      }
    }

    if (!aborted) {
      await reportOnce();
    }
  } catch (err) {
    if (!aborted) {
      const msg = err instanceof Error ? err.message : String(err);
      await reportOnce(msg);
    }
  } finally {
    window.clearTimeout(timeoutId);
  }
}
