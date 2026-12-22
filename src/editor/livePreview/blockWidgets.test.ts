import React, { useEffect, useLayoutEffect } from 'react';
import { act } from '@testing-library/react';
import { EditorSelection, EditorState, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HtmlBlockElementProps } from '../../html_blocks/HtmlBlockElement';
import type { HtmlBlockSlice, SurgicalPatchRequest, TreeNode } from '../../types';
import { useVaultStore } from '../../stores/vaultStore';
import { resolveVaultWikilinkAsset } from '../navigationAndAssets';
import type { KatexRenderResult, MermaidRenderResult, RichMediaColorMode } from '../richMedia';

const {
  htmlBlockMountCount,
  htmlBlockUnmountCount,
  htmlBlockRenderCount,
  latestHtmlPropsByDom,
  segmentSpy,
  attachSmartTableSpy,
  renderMermaidSpy,
  renderKatexSpy,
  peekCachedMermaidSpy,
  peekCachedKatexSpy,
  copyClipboardSpy,
  resolveWikilinkSpy,
} = vi.hoisted(() => ({
  htmlBlockMountCount: { value: 0 },
  htmlBlockUnmountCount: { value: 0 },
  htmlBlockRenderCount: { value: 0 },
  latestHtmlPropsByDom: { current: [] as HtmlBlockElementProps[] },
  segmentSpy: vi.fn(),
  attachSmartTableSpy: vi.fn(),
  renderMermaidSpy: vi.fn(),
  renderKatexSpy: vi.fn(),
  peekCachedMermaidSpy: vi.fn<(code: string, colorMode: RichMediaColorMode) => MermaidRenderResult | undefined>(),
  peekCachedKatexSpy: vi.fn<(latex: string, displayMode: boolean) => KatexRenderResult | undefined>(),
  copyClipboardSpy: vi.fn().mockResolvedValue(true),
  resolveWikilinkSpy: vi.fn(),
}));

vi.mock('../../html_blocks/HtmlBlockElement', () => {
  const MockHtmlBlockElement: React.FC<HtmlBlockElementProps> = (props) => {
    htmlBlockRenderCount.value += 1;
    latestHtmlPropsByDom.current.push(props);
    useLayoutEffect(() => {
      props.onContentMounted?.();
    }, [props.slice.rawHtml]);
    useEffect(() => {
      htmlBlockMountCount.value += 1;
      return () => {
        htmlBlockUnmountCount.value += 1;
      };
    }, []);
    return React.createElement(
      'div',
      {
        'data-testid': 'mock-html-block',
        'data-raw-html': props.slice.rawHtml,
        'data-start-byte': String(props.slice.fileStartByte),
      },
      props.slice.rawHtml
    );
  };
  return { HtmlBlockElement: MockHtmlBlockElement };
});

vi.mock('../../html_blocks/detector', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../html_blocks/detector')>();
  return {
    ...actual,
    segmentMarkdownDocument: (source: string) => {
      segmentSpy(source);
      return actual.segmentMarkdownDocument(source);
    },
  };
});

vi.mock('../../utils/smartTableLayout', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/smartTableLayout')>();
  return {
    ...actual,
    attachSmartTableFrame: (
      frameEl: HTMLElement,
      options?: { getAvailableWidth?: () => number }
    ) => {
      attachSmartTableSpy(frameEl, options);
      return actual.attachSmartTableFrame(frameEl, options);
    },
  };
});

vi.mock('../richMedia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../richMedia')>();
  return {
    ...actual,
    peekCachedMermaid: (code: string, colorMode: RichMediaColorMode) =>
      peekCachedMermaidSpy(code, colorMode),
    peekCachedKatex: (latex: string, displayMode: boolean) =>
      peekCachedKatexSpy(latex, displayMode),
    renderMermaidToSvg: (code: string, colorMode: 'light' | 'dark') => {
      renderMermaidSpy(code, colorMode);
      return Promise.resolve({
        svg: `<svg data-mermaid-theme="${colorMode}"></svg>`,
        error: null,
      });
    },
    renderKatexToHtml: (latex: string, displayMode: boolean) => {
      renderKatexSpy(latex, displayMode);
      return Promise.resolve({
        html: `<span class="katex" data-async-katex="${displayMode ? 'display' : 'inline'}">${latex}</span>`,
      });
    },
  };
});

vi.mock('../../utils/clipboard', () => ({
  copyTextToClipboard: (text: string) => copyClipboardSpy(text),
}));

vi.mock('../../utils/markdownLink', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/markdownLink')>();
  return {
    ...actual,
    resolveWikilinkTarget: (
      target: string,
      heading: string,
      tree: TreeNode[],
      activeFilePath: string,
      vaultPath: string
    ) => {
      resolveWikilinkSpy(target, heading, tree, activeFilePath, vaultPath);
      return actual.resolveWikilinkTarget(
        target,
        heading,
        tree,
        activeFilePath,
        vaultPath
      );
    },
  };
});

import {
  blockWidgetsBlocksFacet,
  createBlockWidgetsExtension,
  resolveLivePreviewMediaSource,
  scanDocumentBlocks,
  toggleRawBlockEffect,
  type BlockWidgetsConfig,
} from './blockWidgets';

const mountedViews: EditorView[] = [];

function createConfig(
  overrides: Partial<BlockWidgetsConfig> = {}
): BlockWidgetsConfig {
  return {
    getFilePath: () => '/DemoVault/doc.md',
    getVaultPath: () => '/DemoVault',
    getColorMode: () => 'light',
    bridgeCss: '',
    resolveAssetUrl: (src: string) => `asset://vault/${src}`,
    onCommitHtmlBlockPatch: vi.fn().mockResolvedValue(undefined),
    onAskAiForHtmlBlock: vi.fn(),
    onOpenLink: vi.fn(),
    ...overrides,
  };
}

function mountView(
  doc: string,
  config: BlockWidgetsConfig,
  anchor = 0
): { view: EditorView; parent: HTMLDivElement } {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(anchor),
    extensions: [createBlockWidgetsExtension(config)],
  });
  const view = new EditorView({ state, parent });
  mountedViews.push(view);
  return { view, parent };
}

beforeEach(() => {
  htmlBlockMountCount.value = 0;
  htmlBlockUnmountCount.value = 0;
  htmlBlockRenderCount.value = 0;
  latestHtmlPropsByDom.current = [];
  segmentSpy.mockClear();
  attachSmartTableSpy.mockClear();
  renderMermaidSpy.mockClear();
  renderKatexSpy.mockClear();
  peekCachedMermaidSpy.mockReset();
  peekCachedKatexSpy.mockReset();
  copyClipboardSpy.mockClear();
  resolveWikilinkSpy.mockClear();
});

afterEach(() => {
  while (mountedViews.length > 0) {
    const view = mountedViews.pop();
    if (view) {
      const parent = view.dom.parentElement;
      act(() => {
        view.destroy();
      });
      parent?.remove();
    }
  }
  useVaultStore.setState({ tree: [] });
});

describe('blockWidgets: HTML block stability and patch byte-offset shifting (steps 1-3)', () => {
  it('shifts HtmlBlockWidget commit patch offsets by live block byte delta after plain-text fast-path edits', async () => {
    const onCommitHtmlBlockPatch = vi.fn().mockResolvedValue(undefined);
    const config = createConfig({ onCommitHtmlBlockPatch });
    const initialDoc = 'Intro\n\n<div class="card">Hello</div>\n';

    let view!: EditorView;
    let parent!: HTMLDivElement;
    act(() => {
      const mounted = mountView(initialDoc, config, 0);
      view = mounted.view;
      parent = mounted.parent;
    });

    const initialWrapper = parent.querySelector<HTMLElement>('.beread-lp-html-block');
    expect(initialWrapper).not.toBeNull();
    expect(htmlBlockMountCount.value).toBe(1);

    const initialProps = latestHtmlPropsByDom.current.at(-1)!;
    const initialStartByte = initialProps.slice.fileStartByte;
    expect(initialStartByte).toBe('Intro\n\n'.length);

    // Insert multi-byte UTF-8 text above the HTML block via plain-text fast path
    const inserted = '你好 ';
    const insertedUtf8Bytes = new TextEncoder().encode(inserted).length;
    expect(insertedUtf8Bytes).toBe(7);

    act(() => {
      view.dispatch({
        changes: { from: 0, to: 0, insert: inserted },
      });
    });

    // React root and DOM wrapper must survive untouched
    expect(parent.querySelector('.beread-lp-html-block')).toBe(initialWrapper);
    expect(htmlBlockMountCount.value).toBe(1);
    expect(htmlBlockUnmountCount.value).toBe(0);

    // Live block descriptor in state has mapped byte offset
    const liveHtml = view.state
      .facet(blockWidgetsBlocksFacet)
      .find((b) => b.kind === 'html');
    expect(liveHtml).toBeDefined();
    expect(liveHtml?.kind === 'html' && liveHtml.slice.fileStartByte).toBe(
      initialStartByte + insertedUtf8Bytes
    );

    // Simulate HtmlBlockElement committing using its stale initialStartByte
    const relOffset = '<div class="card">'.length;
    const stalePatch: SurgicalPatchRequest = {
      filePath: '/DemoVault/doc.md',
      startByte: initialStartByte + relOffset,
      endByte: initialStartByte + relOffset + 'Hello'.length,
      expectedOldUtf8: 'Hello',
      newUtf8: 'World',
    };

    await initialProps.onCommitTextEdit(stalePatch, 'Edit div text');

    expect(onCommitHtmlBlockPatch).toHaveBeenCalledTimes(1);
    const [committedPatch, committedLabel] =
      onCommitHtmlBlockPatch.mock.calls[0] as [SurgicalPatchRequest, string];
    expect(committedLabel).toBe('Edit div text');
    expect(committedPatch.startByte).toBe(
      initialStartByte + insertedUtf8Bytes + relOffset
    );
    expect(committedPatch.endByte).toBe(
      initialStartByte + insertedUtf8Bytes + relOffset + 'Hello'.length
    );

    // Verify byte offsets match the exact LF-document bytes
    const fullBytes = new TextEncoder().encode(view.state.doc.toString());
    const sliceText = new TextDecoder().decode(
      fullBytes.slice(committedPatch.startByte, committedPatch.endByte)
    );
    expect(sliceText).toBe('Hello');
  });

  it('reuses HtmlBlockWidget React root across structural edits above and content edits inside', () => {
    let colorMode: 'light' | 'dark' = 'light';
    const config = createConfig({
      getColorMode: () => colorMode,
    });
    const doc = 'Alpha\n\n<div class="box">Item</div>\n';

    let view!: EditorView;
    let parent!: HTMLDivElement;
    act(() => {
      const mounted = mountView(doc, config, 0);
      view = mounted.view;
      parent = mounted.parent;
    });

    const wrapper = parent.querySelector<HTMLElement>('.beread-lp-html-block');
    expect(wrapper).not.toBeNull();
    expect(htmlBlockMountCount.value).toBe(1);
    const rendersBefore = htmlBlockRenderCount.value;

    // Structural edit above (inserts a GFM table above the HTML block) shifts offsets & lines
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: 0,
          insert: '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n',
        },
      });
    });

    // eq() ignores byte/line offsets -> same wrapper, same React root, no remount or re-render
    expect(parent.querySelector('.beread-lp-html-block')).toBe(wrapper);
    expect(htmlBlockMountCount.value).toBe(1);
    expect(htmlBlockUnmountCount.value).toBe(0);
    expect(htmlBlockRenderCount.value).toBe(rendersBefore);

    // Editing HTML content itself triggers updateDOM and reuses the existing React root
    const itemPos = view.state.doc.toString().indexOf('Item');
    act(() => {
      view.dispatch({
        changes: { from: itemPos, to: itemPos + 4, insert: 'Updated' },
      });
    });

    expect(parent.querySelector('.beread-lp-html-block')).toBe(wrapper);
    expect(htmlBlockMountCount.value).toBe(1);
    expect(htmlBlockUnmountCount.value).toBe(0);
    expect(htmlBlockRenderCount.value).toBeGreaterThan(rendersBefore);
    expect(latestHtmlPropsByDom.current.at(-1)?.slice.rawHtml).toContain('Updated');

    // Theme switch also updates in place without unmounting the React root
    const rendersBeforeTheme = htmlBlockRenderCount.value;
    colorMode = 'dark';
    act(() => {
      view.dispatch({});
    });
    expect(parent.querySelector('.beread-lp-html-block')).toBe(wrapper);
    expect(htmlBlockMountCount.value).toBe(1);
    expect(htmlBlockRenderCount.value).toBeGreaterThan(rendersBeforeTheme);
  });

  it('passes live line numbers and byte offsets to onAskAiForHtmlBlock after edits above', () => {
    const onAskAiForHtmlBlock = vi.fn();
    const config = createConfig({ onAskAiForHtmlBlock });
    const doc = 'Top\n\n<div>AI target</div>\n';

    let view!: EditorView;
    act(() => {
      view = mountView(doc, config, 0).view;
    });

    const initialProps = latestHtmlPropsByDom.current.at(-1)!;
    act(() => {
      view.dispatch({
        changes: { from: 0, to: 0, insert: 'Line 1\nLine 2\n' },
      });
    });

    initialProps.onAskAiForBlock(initialProps.slice, 'AI target');
    expect(onAskAiForHtmlBlock).toHaveBeenCalledTimes(1);
    const [reportedSlice] = onAskAiForHtmlBlock.mock.calls[0] as [HtmlBlockSlice];
    expect(reportedSlice.startLine).toBe(initialProps.slice.startLine + 2);
    expect(reportedSlice.fileStartByte).toBe(
      initialProps.slice.fileStartByte + 'Line 1\nLine 2\n'.length
    );
  });

  it('clears pending minHeight on mount and does not cross-recycle DOM across distinct HTML blockIds', () => {
    const config = createConfig();
    const doc = '<div>Short badge</div>\n\nParagraph\n\n<div>Second card</div>\n';

    let view!: EditorView;
    let parent!: HTMLElement;
    act(() => {
      const mounted = mountView(doc, config, 12);
      view = mounted.view;
      parent = mounted.parent;
    });

    const blocksBefore = Array.from(
      parent.querySelectorAll<HTMLElement>('.beread-lp-html-block')
    );
    expect(blocksBefore).toHaveLength(2);
    expect(blocksBefore[0].dataset.blockId).toBe('blk-0');
    expect(blocksBefore[0].style.minHeight).toBe('');
    expect(blocksBefore[0].dataset.heightPending).toBeUndefined();
    const firstBlockDom = blocksBefore[0];
    const secondBlockDom = blocksBefore[1];
    expect(secondBlockDom.dataset.blockId).toBe('blk-1');

    // Collect live HtmlBlockWidget instances and verify cross-block updateDOM returns false
    const htmlWidgets: Array<{ updateDOM: (dom: HTMLElement, view: EditorView) => boolean }> = [];
    for (const source of view.state.facet(EditorView.decorations)) {
      const set = typeof source === 'function' ? source(view) : source;
      set.between(0, view.state.doc.length, (_from, _to, deco) => {
        const w = (deco.spec as { widget?: { updateDOM?: (dom: HTMLElement, view: EditorView) => boolean } }).widget;
        if (w && w.constructor.name === 'HtmlBlockWidget' && typeof w.updateDOM === 'function') {
          htmlWidgets.push(w as { updateDOM: (dom: HTMLElement, view: EditorView) => boolean });
        }
      });
    }
    expect(htmlWidgets).toHaveLength(2);
    expect(htmlWidgets[1].updateDOM(firstBlockDom, view)).toBe(false);
    expect(firstBlockDom.dataset.blockId).toBe('blk-0');
    act(() => {
      expect(htmlWidgets[0].updateDOM(firstBlockDom, view)).toBe(true);
    });
  });
});

describe('blockWidgets: per-document scan cache and incremental block mapping (step 4)', () => {
  it('caches scanDocumentBlocks per Text document instance', () => {
    const doc = Text.of(['Hello', '', '<div>Cached HTML</div>']);
    const first = scanDocumentBlocks(doc);
    expect(segmentSpy).toHaveBeenCalledTimes(1);

    const second = scanDocumentBlocks(doc);
    expect(second).toBe(first);
    expect(segmentSpy).toHaveBeenCalledTimes(1);
  });

  it('skips doc.toString + segmentMarkdownDocument on plain-text edits and non-HTML structural edits', () => {
    const config = createConfig();
    const doc = [
      'Paragraph above',
      '<div>Stable HTML</div>',
      '',
      '$$',
      'E = mc^2',
      '$$',
    ].join('\n');

    const state = EditorState.create({
      doc,
      extensions: [createBlockWidgetsExtension(config)],
    });
    expect(segmentSpy).toHaveBeenCalledTimes(1);

    // 1. Typing at the exact end of the line immediately before the HTML block
    const line1End = state.doc.line(1).to;
    const tr1 = state.update({
      changes: { from: line1End, to: line1End, insert: ' more text' },
    });
    expect(segmentSpy).toHaveBeenCalledTimes(1);
    const html1 = tr1.state
      .facet(blockWidgetsBlocksFacet)
      .find((b) => b.kind === 'html');
    expect(html1?.kind === 'html' && html1.slice.fileStartByte).toBe(
      'Paragraph above more text\n'.length
    );

    // 2. Pasting >8 lines of plain prose above
    const manyPlainLines = Array.from({ length: 12 }, (_, i) => `Line ${i}`).join(
      '\n'
    );
    const tr2 = tr1.state.update({
      changes: { from: 0, to: 0, insert: `${manyPlainLines}\n` },
    });
    expect(segmentSpy).toHaveBeenCalledTimes(1);

    // 3. Editing inside display math (non-HTML structural edit) reuses mapped HTML blocks
    const mathIdx = tr2.state.doc.toString().indexOf('E = mc^2');
    const tr3 = tr2.state.update({
      changes: { from: mathIdx, to: mathIdx + 8, insert: 'a^2 + b^2 = c^2' },
    });
    expect(segmentSpy).toHaveBeenCalledTimes(1);
    const mathBlock = tr3.state
      .facet(blockWidgetsBlocksFacet)
      .find((b) => b.kind === 'diagram');
    expect(mathBlock?.kind === 'diagram' && mathBlock.code).toBe(
      'a^2 + b^2 = c^2'
    );
  });
});

describe('blockWidgets: MediaBlockWidget lazy tree resolution & memoization (step 5)', () => {
  it('does not resolve vault tree during state/decoration construction and memoizes by tree identity', () => {
    const tree1: TreeNode[] = [
      {
        name: 'assets',
        path: '/DemoVault/assets',
        isDir: true,
        children: [
          {
            name: 'demo.mp4',
            path: '/DemoVault/assets/demo.mp4',
            isDir: false,
          },
        ],
      },
    ];
    useVaultStore.setState({ tree: tree1 });

    const config = createConfig({
      resolveWikilinkAsset: undefined,
    });
    const doc = ['Intro', '', '![[demo.mp4]]', '', '![[demo.mp4]]', ''].join('\n');

    // Creating EditorState builds decorations without mounting DOM -> zero tree lookups
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(0),
      extensions: [createBlockWidgetsExtension(config)],
    });
    expect(resolveWikilinkSpy).not.toHaveBeenCalled();

    // Mounting resolves lazily in toDOM; second identical target reuses tree-memoized cache
    const { parent } = mountView(doc, config, 0);
    const videos = parent.querySelectorAll<HTMLVideoElement>('video.beread-media-video');
    expect(videos).toHaveLength(2);
    expect(videos[0].getAttribute('src')).toBe(
      'asset://vault//DemoVault/assets/demo.mp4'
    );
    expect(resolveWikilinkSpy).toHaveBeenCalledTimes(1);

    // Replacing vault tree identity invalidates cache on next mount
    const tree2: TreeNode[] = [
      {
        name: 'media',
        path: '/DemoVault/media',
        isDir: true,
        children: [
          {
            name: 'demo.mp4',
            path: '/DemoVault/media/demo.mp4',
            isDir: false,
          },
        ],
      },
    ];
    useVaultStore.setState({ tree: tree2 });

    const { parent: parent2 } = mountView('Intro\n\n![[demo.mp4]]\n', config, 0);
    const video2 = parent2.querySelector<HTMLVideoElement>('video.beread-media-video');
    expect(video2?.getAttribute('src')).toBe(
      'asset://vault//DemoVault/media/demo.mp4'
    );
    expect(resolveWikilinkSpy).toHaveBeenCalledTimes(2);
  });
});

describe('blockWidgets: tables width measurement, smart-table stability, and file-scoped height cache (step 6)', () => {
  it('measures real content width via requestMeasure and skips reattachSmartTable on same-shape cell edits', () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;

    try {
      const config = createConfig();
      const doc = [
        '| Col A | Col B |',
        '| --- | --- |',
        '| Alpha | Beta |',
      ].join('\n');

      const { view, parent } = mountView(doc, config, 0);
      const frameEl = parent.querySelector<HTMLElement>('.beread-lp-table-frame')!;
      expect(frameEl).not.toBeNull();

      // Simulate mounted real width of 920px (not default 692px)
      Object.defineProperty(frameEl, 'clientWidth', {
        configurable: true,
        value: 920,
      });

      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()!;
        cb(performance.now());
      }

      const lastCall = attachSmartTableSpy.mock.calls.at(-1) as
        | [HTMLElement, { getAvailableWidth?: () => number } | undefined]
        | undefined;
      expect(lastCall?.[1]?.getAvailableWidth?.()).toBe(920);

      const attachCountAfterMount = attachSmartTableSpy.mock.calls.length;

      // Edit a single cell value (same column count & row count) -> NO reattachSmartTable
      const alphaPos = view.state.doc.toString().indexOf('Alpha');
      view.dispatch({
        changes: { from: alphaPos, to: alphaPos + 5, insert: 'Gamma' },
      });
      expect(attachSmartTableSpy.mock.calls.length).toBe(attachCountAfterMount);

      // Adding a column changes table structure -> DOES reattachSmartTable
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: [
            '| Col A | Col B | Col C |',
            '| --- | --- | --- |',
            '| Gamma | Beta | Delta |',
          ].join('\n'),
        },
      });
      expect(attachSmartTableSpy.mock.calls.length).toBeGreaterThan(
        attachCountAfterMount
      );
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('scopes table height-cache keys by file path so different files do not collide', () => {
    const observers: Array<{
      cb: ResizeObserverCallback;
      targets: Set<Element>;
      instance: ResizeObserver;
    }> = [];
    const OriginalRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockRO {
      private readonly entry: {
        cb: ResizeObserverCallback;
        targets: Set<Element>;
        instance: ResizeObserver;
      };
      constructor(cb: ResizeObserverCallback) {
        this.entry = {
          cb,
          targets: new Set<Element>(),
          instance: this as unknown as ResizeObserver,
        };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      disconnect() {
        this.entry.targets.clear();
      }
    } as unknown as typeof ResizeObserver;

    try {
      const doc = '| A | B |\n| --- | --- |\n| 1 | 2 |';
      const { view: viewA, parent: parentA } = mountView(
        doc,
        createConfig({ getFilePath: () => '/DemoVault/file-a.md' }),
        0
      );
      const wrapA = parentA.querySelector<HTMLElement>('.beread-lp-table-wrap')!;
      expect(wrapA).not.toBeNull();

      // Report measured height 420px for file-a.md's table
      for (const obs of observers) {
        if (obs.targets.has(wrapA)) {
          obs.cb(
            [
              {
                target: wrapA,
                contentRect: { height: 420 } as DOMRectReadOnly,
                borderBoxSize: [{ blockSize: 420, inlineSize: 700 }],
              } as unknown as ResizeObserverEntry,
            ],
            obs.instance
          );
        }
      }

      // Build fresh state for file-a.md vs file-b.md and inspect widget estimatedHeight
      const stateA = EditorState.create({
        doc,
        extensions: [
          createBlockWidgetsExtension(
            createConfig({ getFilePath: () => '/DemoVault/file-a.md' })
          ),
        ],
      });
      const stateB = EditorState.create({
        doc,
        extensions: [
          createBlockWidgetsExtension(
            createConfig({ getFilePath: () => '/DemoVault/file-b.md' })
          ),
        ],
      });

      const getFirstWidgetEstimatedHeight = (st: EditorState): number | undefined => {
        const decoSources = st.facet(EditorView.decorations);
        for (const src of decoSources) {
          const set = typeof src === 'function' ? src(viewA) : src;
          const iter = set.iter();
          while (iter.value) {
            const w = iter.value.spec.widget as { estimatedHeight?: number } | undefined;
            if (w && typeof w.estimatedHeight === 'number') {
              return w.estimatedHeight;
            }
            iter.next();
          }
        }
        return undefined;
      };

      expect(getFirstWidgetEstimatedHeight(stateA)).toBe(420);
      expect(getFirstWidgetEstimatedHeight(stateB)).toBe(120);
    } finally {
      globalThis.ResizeObserver = OriginalRO;
    }
  });
});

describe('blockWidgets: remapping rawOverrideKeys and noWrapCodeKeys across edits (step 7)', () => {
  it('keeps table raw override and code no-wrap active when lines are inserted above', () => {
    const config = createConfig();
    const doc = [
      'Top line',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');

    const { view, parent } = mountView(doc, config, 0);

    // Toggle table raw mode and code no-wrap mode
    const tableBlock = view.state
      .facet(blockWidgetsBlocksFacet)
      .find((b) => b.kind === 'table')!;
    view.dispatch({ effects: toggleRawBlockEffect.of(tableBlock.key) });
    expect(parent.querySelector('.beread-lp-raw-bar')).not.toBeNull();
    expect(parent.querySelector('.beread-lp-table-wrap')).toBeNull();

    const wrapBtn = parent.querySelector<HTMLButtonElement>('.beread-lp-code-wrap-btn')!;
    expect(wrapBtn).not.toBeNull();
    wrapBtn.click();
    expect(parent.querySelector('.cm-line.is-no-wrap')).not.toBeNull();

    // Insert 3 plain-text lines above both blocks
    view.dispatch({
      changes: { from: 0, to: 0, insert: 'New 1\nNew 2\nNew 3\n' },
    });

    // Trigger a selection-only decoration rebuild to verify remapped keys are still active
    view.dispatch({
      selection: EditorSelection.cursor(view.state.doc.length),
    });

    expect(parent.querySelector('.beread-lp-raw-bar')).not.toBeNull();
    expect(parent.querySelector('.beread-lp-table-wrap')).toBeNull();
    expect(parent.querySelector('.cm-line.is-no-wrap')).not.toBeNull();

    // Clicking the raw-bar preview button toggles raw mode off cleanly using the remapped key
    const previewBtn = parent.querySelector<HTMLButtonElement>(
      '.beread-lp-raw-preview-btn'
    )!;
    previewBtn.click();
    expect(parent.querySelector('.beread-lp-raw-bar')).toBeNull();
    expect(parent.querySelector('.beread-lp-table-wrap')).not.toBeNull();
  });
});

describe('blockWidgets: table URL safety via isSafeMarkdownUrl (step 8)', () => {
  it('blocks tab-obfuscated javascript: and unsafe data: URLs while allowing safe links and raster data images', () => {
    const onOpenLink = vi.fn();
    const config = createConfig({ onOpenLink });
    const doc = [
      '| Case | Content |',
      '| --- | --- |',
      '| Tab JS | [evil](java\tscript:alert(1)) |',
      '| Safe | [ok](https://example.com/docs) |',
      '| Bad Img | ![bad](data:text/html,<script>alert(1)</script>) |',
      '| Good Img | ![good](data:image/png;base64,iVBORw0KGgo=) |',
    ].join('\n');

    const { parent } = mountView(doc, config, 0);
    const links = Array.from(
      parent.querySelectorAll<HTMLAnchorElement>('a.beread-lp-table-link')
    );
    expect(links).toHaveLength(2);

    // Tab-obfuscated javascript: link has no href and does not call onOpenLink
    expect(links[0].hasAttribute('href')).toBe(false);
    links[0].dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
    );
    expect(onOpenLink).not.toHaveBeenCalled();

    // Valid https link has href and opens on Cmd+click
    expect(links[1].getAttribute('href')).toBe('https://example.com/docs');
    links[1].dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
    );
    expect(onOpenLink).toHaveBeenCalledWith('https://example.com/docs');

    // Only safe raster data:image/png renders an <img>
    const imgs = Array.from(
      parent.querySelectorAll<HTMLImageElement>('img.beread-lp-table-img')
    );
    expect(imgs).toHaveLength(1);
    expect(imgs[0].alt).toBe('good');
  });
});

describe('blockWidgets: 2-column tables without outer pipes and GFM table boundaries (step 9)', () => {
  it('detects 2-column pipe tables without outer pipes both initially and when typed incrementally', () => {
    const config = createConfig();
    const state = EditorState.create({
      doc: 'Name | Role\n--- | ---',
      extensions: [createBlockWidgetsExtension(config)],
    });

    const initialTables = state
      .facet(blockWidgetsBlocksFacet)
      .filter((b) => b.kind === 'table');
    expect(initialTables).toHaveLength(1);
    expect(initialTables[0].kind === 'table' && initialTables[0].table.headers).toEqual([
      'Name',
      'Role',
    ]);

    // Typing a 2-column body row without outer pipes must trigger rescan & extend table
    const tr = state.update({
      changes: {
        from: state.doc.length,
        to: state.doc.length,
        insert: '\nAlice | Engineer',
      },
    });
    const updatedTables = tr.state
      .facet(blockWidgetsBlocksFacet)
      .filter((b) => b.kind === 'table');
    expect(updatedTables).toHaveLength(1);
    expect(updatedTables[0].kind === 'table' && updatedTables[0].table.rows).toEqual([
      ['Alice', 'Engineer'],
    ]);
  });

  it('ends tables before headings, lists, blockquotes, and HTML blocks even when they contain pipes', () => {
    const doc = Text.of([
      'Key | Value',
      '--- | ---',
      '-1 | negative number stays in table',
      '#tag | hashtag cell stays in table',
      '## Next Section | Subtitle',
      '- bullet item | detail',
      '1. ordered item | detail',
      '> quote | detail',
      '<div>html | block</div>',
    ]);

    const blocks = scanDocumentBlocks(doc);
    const table = blocks.find((b) => b.kind === 'table');
    expect(table).toBeDefined();
    expect(table?.kind === 'table' && table.startLine).toBe(1);
    expect(table?.kind === 'table' && table.endLine).toBe(4);
    expect(table?.kind === 'table' && table.table.rows).toEqual([
      ['-1', 'negative number stays in table'],
      ['#tag', 'hashtag cell stays in table'],
    ]);
  });
});

describe('blockWidgets: frontmatter pill wrapper, mermaid theme switch, and shared clipboard (steps 10-12)', () => {
  it('wraps CollapsedFrontmatterPillWidget in .beread-lp-fm-pill-wrap', () => {
    const doc = ['---', 'title: Hello', '---', '', 'Body'].join('\n');
    const bodyPos = doc.indexOf('Body');
    const { parent } = mountView(doc, createConfig(), bodyPos);

    const wrap = parent.querySelector<HTMLElement>('.beread-lp-fm-pill-wrap');
    expect(wrap).not.toBeNull();
    const pill = wrap!.querySelector<HTMLElement>('.beread-lp-fm-pill');
    expect(pill).not.toBeNull();
    expect(pill!.querySelector('.beread-lp-fm-pill-summary')?.textContent).toBe(
      'title'
    );
  });

  it('rebuilds Mermaid diagrams when colorMode switches between light and dark', async () => {
    let colorMode: 'light' | 'dark' = 'light';
    const config = createConfig({ getColorMode: () => colorMode });
    const doc = ['Intro', '', '```mermaid', 'graph TD;', '  A-->B;', '```'].join(
      '\n'
    );

    const { view, parent } = mountView(doc, config, 0);
    await Promise.resolve();
    expect(renderMermaidSpy).toHaveBeenCalledWith('graph TD;\n  A-->B;', 'light');
    expect(parent.querySelector('[data-mermaid-theme="light"]')).not.toBeNull();

    // Switch theme and dispatch transaction (mirrors LivePreviewEditor compartment reconfigure)
    colorMode = 'dark';
    view.dispatch({});
    await Promise.resolve();

    expect(renderMermaidSpy).toHaveBeenCalledWith('graph TD;\n  A-->B;', 'dark');
    expect(parent.querySelector('[data-mermaid-theme="dark"]')).not.toBeNull();
  });

  it('delegates code block copy button to shared copyTextToClipboard utility', async () => {
    const doc = ['```ts', 'const answer = 42;', '```'].join('\n');
    const { parent } = mountView(doc, createConfig(), 0);

    const copyBtn = parent.querySelector<HTMLButtonElement>(
      '.beread-lp-code-copy-btn'
    )!;
    expect(copyBtn).not.toBeNull();
    copyBtn.click();
    await Promise.resolve();

    expect(copyClipboardSpy).toHaveBeenCalledWith('const answer = 42;');
    expect(copyBtn.textContent).toBe('已复制');
  });
});

describe('blockWidgets: shared sync rich-media cache hits and wikilink media resolution', () => {
  it('renders Mermaid DiagramBlockWidget synchronously with zero loading placeholder when peekCachedMermaid hits', () => {
    peekCachedMermaidSpy.mockImplementation((code, colorMode) =>
      code === 'graph LR;\n  X-->Y;' && colorMode === 'light'
        ? { svg: '<svg data-sync-mermaid="true"></svg>' }
        : undefined
    );

    const doc = ['Intro', '', '```mermaid', 'graph LR;', '  X-->Y;', '```'].join('\n');
    const { parent } = mountView(doc, createConfig(), 0);

    const bodyEl = parent.querySelector<HTMLElement>('.beread-lp-diagram-body');
    expect(bodyEl).not.toBeNull();
    expect(bodyEl!.querySelector('.beread-lp-diagram-loading')).toBeNull();
    expect(bodyEl!.classList.contains('is-loading')).toBe(false);
    expect(bodyEl!.querySelector('svg[data-sync-mermaid="true"]')).not.toBeNull();
    expect(renderMermaidSpy).not.toHaveBeenCalled();
  });

  it('renders display math DiagramBlockWidget synchronously with zero loading placeholder when peekCachedKatex hits, and shows placeholder on cache miss', async () => {
    peekCachedKatexSpy.mockImplementation((latex, displayMode) =>
      latex === 'E = mc^2' && displayMode
        ? { html: '<span class="katex" data-sync-katex="true">E=mc^2</span>' }
        : undefined
    );

    const hitDoc = ['Intro', '', '$$', 'E = mc^2', '$$'].join('\n');
    const { parent: hitParent } = mountView(hitDoc, createConfig(), 0);

    const hitBody = hitParent.querySelector<HTMLElement>('.beread-lp-diagram-body');
    expect(hitBody).not.toBeNull();
    expect(hitBody!.querySelector('.beread-lp-diagram-loading')).toBeNull();
    expect(hitBody!.classList.contains('is-loading')).toBe(false);
    expect(hitBody!.querySelector('[data-sync-katex="true"]')).not.toBeNull();
    expect(renderKatexSpy).not.toHaveBeenCalled();

    // Cache miss still appends the loading placeholder and resolves asynchronously
    const missDoc = ['Intro', '', '$$', 'x + y', '$$'].join('\n');
    const { parent: missParent } = mountView(missDoc, createConfig(), 0);

    const missBody = missParent.querySelector<HTMLElement>('.beread-lp-diagram-body');
    expect(missBody).not.toBeNull();
    expect(missBody!.querySelector('.beread-lp-diagram-loading')?.textContent).toBe(
      '正在渲染公式…'
    );
    expect(missBody!.classList.contains('is-loading')).toBe(true);
    expect(renderKatexSpy).toHaveBeenCalledWith('x + y', true);

    await Promise.resolve();
    expect(missBody!.classList.contains('is-loading')).toBe(false);
    expect(missBody!.querySelector('[data-async-katex="display"]')).not.toBeNull();
  });

  it('delegates wikilink media resolution to shared resolveVaultWikilinkAsset when custom resolvers are omitted', () => {
    const tree: TreeNode[] = [
      {
        name: 'assets',
        path: '/DemoVault/assets',
        isDir: true,
        children: [
          {
            name: 'demo.mp4',
            path: '/DemoVault/assets/demo.mp4',
            isDir: false,
          },
        ],
      },
    ];
    useVaultStore.setState({ tree });

    const result = resolveLivePreviewMediaSource('demo.mp4', true, {
      getFilePath: () => '/DemoVault/doc.md',
      getVaultPath: () => '/DemoVault',
    });

    expect(result.resolvedUrl).toBe(
      resolveVaultWikilinkAsset('demo.mp4', tree, '/DemoVault/doc.md', '/DemoVault')
    );
    expect(result.binaryTarget).toBe('demo.mp4');
  });
});

describe('blockWidgets: table normalized caret overlay and non-cell padding mousedown guard', () => {
  it('mounts a normalized caret overlay inside TableBlockWidget frame, clamps height on cell focus, and blocks stray focus on non-cell padding clicks', () => {
    const doc = ['| Col A | Col B |', '| --- | --- |', '| 计算 | Dev |'].join('\n');
    const { parent } = mountView(doc, createConfig(), 0);

    const wrap = parent.querySelector<HTMLElement>('.beread-lp-table-wrap');
    const frame = parent.querySelector<HTMLElement>('.beread-lp-table-frame');
    const scrollEl = parent.querySelector<HTMLElement>('.beread-lp-table-scroll');
    const xbar = parent.querySelector<HTMLElement>('.beread-table-xbar');
    const toolbarBtn = parent.querySelector<HTMLButtonElement>('.beread-lp-table-btn');
    const cell = parent.querySelector<HTMLElement>(
      '.beread-lp-table [data-row="0"][data-col="0"][contenteditable="true"]'
    );

    expect(wrap).not.toBeNull();
    expect(frame).not.toBeNull();
    expect(scrollEl).not.toBeNull();
    expect(xbar).not.toBeNull();
    expect(toolbarBtn).not.toBeNull();
    expect(cell).not.toBeNull();

    const caretEl = frame!.querySelector<HTMLElement>('.beread-normalized-caret');
    expect(caretEl).not.toBeNull();
    expect(caretEl!.style.display).toBe('none');

    // Non-cell padding mousedown on wrap, frame, and scroll calls preventDefault()
    for (const deadTarget of [wrap!, frame!, scrollEl!]) {
      const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
      deadTarget.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
    }

    // Mousedown on editable cells and plain buttons is NOT blocked by the padding guard
    // (toolbar action buttons and .beread-table-xbar manage their own mousedown preventDefault)
    const plainBtn = document.createElement('button');
    plainBtn.type = 'button';
    frame!.appendChild(plainBtn);
    for (const interactiveTarget of [cell!, plainBtn]) {
      const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
      interactiveTarget.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    plainBtn.remove();

    // Focus cell with bloated 20px line-height rect on 14px text -> normalized to 16.5px
    cell!.style.fontSize = '14px';
    cell!.style.lineHeight = '20px';
    frame!.getBoundingClientRect = () =>
      ({ x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 120, width: 300, height: 120, toJSON: () => ({}) }) as DOMRect;
    scrollEl!.getBoundingClientRect = () =>
      ({ x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 120, width: 300, height: 120, toJSON: () => ({}) }) as DOMRect;

    const textNode = cell!.firstChild as globalThis.Text;
    const origGetRects = Range.prototype.getClientRects;
    const origGetBounding = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = function (this: Range) {
      if (this.startContainer === textNode && !this.collapsed) {
        return {
          x: 24,
          y: 40,
          left: 24,
          top: 40,
          right: 38,
          bottom: 60,
          width: 14,
          height: 20,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
    };
    Range.prototype.getClientRects = function (this: Range) {
      const r = this.getBoundingClientRect();
      return (r.height > 0 ? [r] : []) as unknown as DOMRectList;
    };

    try {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);

      cell!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      expect(caretEl!.style.display).toBe('block');
      expect(caretEl!.style.height).toBe('16.5px');

      cell!.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null })
      );
      expect(caretEl!.style.display).toBe('none');
    } finally {
      Range.prototype.getClientRects = origGetRects;
      Range.prototype.getBoundingClientRect = origGetBounding;
    }
  });
});
