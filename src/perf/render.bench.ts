/**
 * Rendering pipeline performance benchmarks for BeRead (1k / 10k / 50k lines).
 *
 * How to run:
 *   pnpm exec vitest bench --run src/perf
 *
 * Important caveats:
 * - These benchmarks measure JavaScript-side cost ONLY (document segmentation,
 *   UTF-8 line-byte table construction, markdown-it + highlight.js + DOMPurify
 *   prose rendering, and parse5 + DOMPurify HTML block binding extraction).
 * - They do NOT include macOS WKWebView / WebKit HTML parsing, Shadow DOM
 *   attachment, style recalculation, layout, paint, compositing, or React
 *   reconciliation / DOM mount time.
 * - Because Vitest runs in `jsdom`, DOMPurify uses jsdom's JS HTML parser
 *   rather than native WebKit DOM. Use these results for before/after
 *   regression comparisons on the same machine, not as absolute WebKit frame
 *   times.
 */

import { bench, describe } from 'vitest';
import { renderMarkdownProse } from '../editor/markdownRenderer';
import { parseHtmlBlockBindings } from '../html_blocks/astParser';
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

interface LineByteSpan {
  startByte: number;
  endByte: number;
}

const utf8Encoder = new TextEncoder();

/**
 * Exact replica of the unexported `computeLineByteSpans` helper in
 * `src/components/ReadingSurface.tsx`. Kept identical so this benchmark tracks
 * the real line-byte table cost without modifying `ReadingSurface.tsx`.
 */
function computeLineByteSpansReplica(content: string): {
  bytes: Uint8Array;
  lines: LineByteSpan[];
} {
  const bytes = utf8Encoder.encode(content);
  const lines: LineByteSpan[] = [];
  let lineStart = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) {
      lines.push({ startByte: lineStart, endByte: i + 1 });
      lineStart = i + 1;
    }
  }
  if (lineStart < bytes.length || lines.length === 0) {
    lines.push({ startByte: lineStart, endByte: bytes.length });
  }
  return { bytes, lines };
}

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
      'computeLineByteSpans (ReadingSurface replica)',
      () => {
        const { bytes, lines } = computeLineByteSpansReplica(source);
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
        'parseHtmlBlockBindings (all HTML blocks)',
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

    // End-to-end JS cost of opening a document: segmentation + all markdown prose
    // rendering + all HTML block binding extraction. (`computeLineByteSpans` is
    // benchmarked separately above.)
    bench(
      'open document total',
      () => {
        const segments = segmentMarkdownDocument(source);
        let acc = 0;
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i];
          if (seg.kind === 'markdown') {
            acc += renderMarkdownProse(seg.content).length;
          } else {
            const parsed = parseHtmlBlockBindings(seg.slice);
            acc +=
              parsed.bindings.length +
              parsed.checkboxBindings.length +
              parsed.annotatedHtml.length;
          }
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
