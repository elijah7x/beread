/**
 * Rendering pipeline performance benchmarks for BeRead (1k / 10k / 50k lines).
 *
 * How to run:
 *   pnpm run bench
 *   # or: pnpm exec vitest bench --run src/perf
 *
 * Important caveats:
 * - These benchmarks measure JavaScript-side cost (document segmentation,
 *   UTF-8 line-byte table construction via `computeLineByteSpans`,
 *   markdown-it + highlight.js + DOMPurify prose rendering, parse5 + DOMPurify
 *   HTML block binding extraction, React/Shadow DOM HTML block mount, and
 *   CodeMirror inline-decoration single-character edit rebuilds).
 * - They do NOT include macOS WKWebView / WebKit HTML parsing, style
 *   recalculation, layout, paint, or compositing time.
 * - Because Vitest runs in `jsdom`, DOMPurify, Shadow DOM, and CodeMirror use
 *   jsdom's JS DOM implementation rather than native WebKit DOM. Use these
 *   results for before/after regression comparisons on the same machine, not
 *   as absolute WebKit frame times.
 */

import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { bench, describe } from 'vitest';
import { computeLineByteSpans } from '../editor/blockMap';
import { createInlineLivePreviewExtension } from '../editor/livePreview/inlineDecorations';
import { renderMarkdownProse } from '../editor/markdownRenderer';
import { parseHtmlBlockBindings, sanitizeHtmlBlockForDisplay } from '../html_blocks/astParser';
import { segmentMarkdownDocument } from '../html_blocks/detector';
import type { HtmlBlockSlice } from '../types';
import {
  FIXTURE_MIXED_1K,
  FIXTURE_MIXED_10K,
  FIXTURE_MIXED_50K,
  FIXTURE_PLAIN_50K,
} from './fixtures';

interface BenchTuning {
  readonly time: number;
  readonly iterations: number;
  readonly warmupTime: number;
  readonly warmupIterations: number;
}

const noop = (): void => {};
const identity = (raw: string): string => raw;
const getLightMode = (): 'light' | 'dark' => 'light';

// Sink to prevent dead-code elimination while keeping TypeScript strict checks happy.
const benchSink = { checksum: 0 };

const TUNING = {
  fast1k: { time: 300, iterations: 10, warmupTime: 50, warmupIterations: 2 },
  heavy1k: { time: 400, iterations: 5, warmupTime: 50, warmupIterations: 1 },
  fast10k: { time: 300, iterations: 5, warmupTime: 50, warmupIterations: 1 },
  heavy10k: { time: 500, iterations: 3, warmupTime: 50, warmupIterations: 1 },
  fast50k: { time: 300, iterations: 3, warmupTime: 50, warmupIterations: 1 },
  // Use time: 1 / warmupTime: 1 (truthy, immediately satisfied after 1 run) so
  // 50k-line heavy cases run exactly warmupIterations + iterations times and
  // finish well within one minute even under jsdom.
  heavy50k: { time: 1, iterations: 2, warmupTime: 1, warmupIterations: 1 },
} as const satisfies Record<string, BenchTuning>;

function registerRenderSuite(
  suiteName: string,
  source: string,
  fastOpts: BenchTuning,
  heavyOpts: BenchTuning
): void {
  describe(suiteName, () => {
    const preSegmented = segmentMarkdownDocument(source);
    const markdownContents: string[] = [];
    const htmlSlices: HtmlBlockSlice[] = [];

    for (const seg of preSegmented) {
      if (seg.kind === 'markdown') {
        markdownContents.push(seg.content);
      } else {
        htmlSlices.push(seg.slice);
      }
    }

    bench(
      'segmentMarkdownDocument',
      () => {
        const segments = segmentMarkdownDocument(source);
        benchSink.checksum = (benchSink.checksum + segments.length) | 0;
      },
      fastOpts
    );

    bench(
      'computeLineByteSpans',
      () => {
        const { bytes, lines } = computeLineByteSpans(source);
        benchSink.checksum = (benchSink.checksum + bytes.byteLength + lines.length) | 0;
      },
      fastOpts
    );

    bench(
      'renderMarkdownProse (all segments)',
      () => {
        let totalHtmlLen = 0;
        for (let i = 0; i < markdownContents.length; i++) {
          totalHtmlLen += renderMarkdownProse(markdownContents[i]).length;
        }
        benchSink.checksum = (benchSink.checksum + totalHtmlLen) | 0;
      },
      heavyOpts
    );

    if (htmlSlices.length > 0) {
      bench(
        'sanitizeHtmlBlockForDisplay (all HTML blocks, reading mode)',
        () => {
          let total = 0;
          for (let i = 0; i < htmlSlices.length; i++) {
            total += sanitizeHtmlBlockForDisplay(htmlSlices[i].rawHtml).length;
          }
          benchSink.checksum = (benchSink.checksum + total) | 0;
        },
        heavyOpts
      );
      bench(
        'parseHtmlBlockBindings (all HTML blocks, edit mode)',
        () => {
          let totalBindings = 0;
          for (let i = 0; i < htmlSlices.length; i++) {
            const parsed = parseHtmlBlockBindings(htmlSlices[i]);
            totalBindings +=
              parsed.bindings.length +
              parsed.checkboxBindings.length +
              parsed.annotatedHtml.length;
          }
          benchSink.checksum = (benchSink.checksum + totalBindings) | 0;
        },
        heavyOpts
      );
    }

    // End-to-end JS cost of opening a document in reading mode: segmentation, all
    // markdown prose, and read-only sanitizing of every HTML block (edit bindings
    // are built only when a block becomes editable).
    bench(
      'open document total (reading mode)',
      () => {
        const segments = segmentMarkdownDocument(source);
        let acc = 0;
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i];
          acc +=
            seg.kind === 'markdown'
              ? renderMarkdownProse(seg.content).length
              : sanitizeHtmlBlockForDisplay(seg.slice.rawHtml).length;
        }
        benchSink.checksum = (benchSink.checksum + acc) | 0;
      },
      heavyOpts
    );
  });
}

registerRenderSuite('mixed 1k lines', FIXTURE_MIXED_1K, TUNING.fast1k, TUNING.heavy1k);
registerRenderSuite('mixed 10k lines', FIXTURE_MIXED_10K, TUNING.fast10k, TUNING.heavy10k);
registerRenderSuite('mixed 50k lines', FIXTURE_MIXED_50K, TUNING.fast50k, TUNING.heavy50k);
registerRenderSuite(
  'plain 50k lines (control)',
  FIXTURE_PLAIN_50K,
  TUNING.fast50k,
  TUNING.heavy50k
);

function findProseEditOffset(source: string): number {
  const lines = source.split('\n');
  let offset = 0;
  let inFrontmatter = lines[0] === '---';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i > 0 && inFrontmatter) {
      if (line === '---') {
        inFrontmatter = false;
      }
    } else if (
      !inFrontmatter &&
      line.length >= 20 &&
      !line.startsWith('#') &&
      !line.startsWith('>') &&
      !line.startsWith('-') &&
      !line.startsWith('|') &&
      !line.startsWith('`') &&
      !line.startsWith('<')
    ) {
      return offset + line.length;
    }
    offset += line.length + 1;
  }
  return Math.min(10, source.length);
}

function registerInlineDecorationEditSuite(
  suiteLabel: string,
  source: string,
  opts: BenchTuning
): void {
  if (typeof document === 'undefined') {
    return;
  }

  const editPos = findProseEditOffset(source);

  describe(`live preview inline decoration single-char edit (${suiteLabel}, jsdom)`, () => {
    let view: EditorView | null = null;
    let host: HTMLDivElement | null = null;
    let inserted = false;

    const ensureView = (): EditorView => {
      if (view) return view;
      host = document.createElement('div');
      document.body.appendChild(host);
      const state = EditorState.create({
        doc: source,
        selection: EditorSelection.cursor(editPos),
        extensions: [
          markdown({ base: markdownLanguage }),
          createInlineLivePreviewExtension({
            resolveAssetUrl: identity,
            onLinkClick: noop,
            getColorMode: getLightMode,
          }),
        ],
      });
      view = new EditorView({ state, parent: host });
      return view;
    };

    const teardownView = (): void => {
      if (view) {
        view.destroy();
        view = null;
      }
      if (host) {
        host.remove();
        host = null;
      }
      inserted = false;
    };

    bench(
      'single-character edit inline-decoration rebuild',
      () => {
        const v = ensureView();
        if (inserted) {
          v.dispatch({
            changes: { from: editPos, to: editPos + 1, insert: '' },
            selection: EditorSelection.cursor(editPos),
          });
        } else {
          v.dispatch({
            changes: { from: editPos, to: editPos, insert: 'x' },
            selection: EditorSelection.cursor(editPos + 1),
          });
        }
        inserted = !inserted;
        benchSink.checksum = (benchSink.checksum + v.state.doc.length) | 0;
      },
      {
        ...opts,
        setup: () => {
          ensureView();
        },
        teardown: teardownView,
      }
    );
  });
}

registerInlineDecorationEditSuite('1k lines', FIXTURE_MIXED_1K, TUNING.fast1k);
registerInlineDecorationEditSuite('10k lines', FIXTURE_MIXED_10K, TUNING.fast10k);
