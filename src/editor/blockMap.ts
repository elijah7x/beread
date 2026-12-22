const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true }); // keep a leading BOM byte-exact

export interface LineByteSpan {
  /** Inclusive start UTF-8 byte offset of this 0-based line in the full file */
  startByte: number;
  /** Exclusive end UTF-8 byte offset including trailing `\n`, `\r\n`, or `\r` if present */
  endByte: number;
  /** Exclusive end UTF-8 byte offset excluding trailing `\r\n`, `\n`, or lone `\r` */
  contentEndByte: number;
}

export interface LineByteIndex {
  bytes: Uint8Array;
  lines: LineByteSpan[];
  hasBom: boolean;
  lineEnding: '\r\n' | '\n';
}

export interface BlockByteRange {
  startByte: number;
  endByte: number;
  /** 1-based inclusive start line in the full file */
  startLine: number;
  /** 1-based inclusive end line in the full file */
  endLine: number;
  /** Exact UTF-8 text sliced from `[startByte, endByte)` */
  rawText: string;
}

export interface ResolveBlockByteRangeOptions {
  /** Precomputed line index for `content` to avoid re-encoding large files */
  index?: LineByteIndex;
  /**
   * When true (default), trims trailing blank lines absorbed by markdown-it's
   * `token.map` (such as blank separator lines after lists) so edits preserve
   * inter-block spacing.
   */
  trimTrailingBlankLines?: boolean;
}

function isBlankLineBytes(
  bytes: Uint8Array,
  startByte: number,
  contentEndByte: number
): boolean {
  for (let i = startByte; i < contentEndByte; i++) {
    const b = bytes[i];
    if (b !== 0x20 && b !== 0x09) {
      return false;
    }
  }
  return true;
}

/**
 * Single-pass UTF-8 line byte indexer supporting LF, CRLF, CR-only (matching
 * markdown-it's `/\r\n?|\n/g` normalization), UTF-8 BOM, CJK, Emoji, and files
 * without a trailing newline.
 */
export function computeLineByteSpans(content: string): LineByteIndex {
  const bytes = utf8Encoder.encode(content);
  const hasBom =
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf;

  const lines: LineByteSpan[] = [];
  let lineStart = 0;
  let crlfCount = 0;
  let lfCount = 0;

  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x0a) {
      lfCount++;
      lines.push({
        startByte: lineStart,
        contentEndByte: i,
        endByte: i + 1,
      });
      lineStart = i + 1;
    } else if (b === 0x0d) {
      if (i + 1 < bytes.length && bytes[i + 1] === 0x0a) {
        crlfCount++;
        lines.push({
          startByte: lineStart,
          contentEndByte: i,
          endByte: i + 2,
        });
        i++;
        lineStart = i + 1;
      } else {
        lines.push({
          startByte: lineStart,
          contentEndByte: i,
          endByte: i + 1,
        });
        lineStart = i + 1;
      }
    }
  }

  if (lineStart < bytes.length || lines.length === 0) {
    lines.push({
      startByte: lineStart,
      contentEndByte: bytes.length,
      endByte: bytes.length,
    });
  }

  const lineEnding: '\r\n' | '\n' = crlfCount > lfCount ? '\r\n' : '\n';
  return { bytes, lines, hasBom, lineEnding };
}

/**
 * Binary-searches the 1-based line number containing `byteOffset`.
 */
export function findLineNumberForByte(
  lines: readonly LineByteSpan[],
  byteOffset: number
): number {
  if (lines.length === 0) {
    return 1;
  }
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const line = lines[mid];
    if (byteOffset < line.startByte) {
      hi = mid - 1;
    } else if (byteOffset >= line.endByte && mid < lines.length - 1) {
      lo = mid + 1;
    } else {
      return mid + 1;
    }
  }
  return Math.max(1, Math.min(lines.length, lo + 1));
}

/**
 * Resolves a block's `[startByte, endByte)` range in the full document from its
 * segment's 1-based `segmentStartLine` and the block's 0-based `[bkStart, bkEnd)`
 * line range (from `data-bk-start` / `data-bk-end`, matching `token.map`).
 *
 * Excludes the trailing line terminator of the final line so CRLF/LF and EOF
 * without newline are preserved byte-for-byte. Skips a leading UTF-8 BOM on
 * line 0 so editing the first block never corrupts the file's BOM.
 */
export function resolveBlockByteRange(
  content: string,
  segmentStartLine: number,
  bkStart: number,
  bkEnd: number,
  options?: ResolveBlockByteRangeOptions
): BlockByteRange | null {
  if (
    !Number.isInteger(segmentStartLine) ||
    !Number.isInteger(bkStart) ||
    !Number.isInteger(bkEnd) ||
    segmentStartLine < 1 ||
    bkStart < 0 ||
    bkEnd <= bkStart
  ) {
    return null;
  }

  const index = options?.index ?? computeLineByteSpans(content);
  const { bytes, lines, hasBom } = index;

  const absStartLine = segmentStartLine - 1 + bkStart;
  let absEndLine = Math.min(lines.length, segmentStartLine - 1 + bkEnd);

  if (absStartLine < 0 || absStartLine >= lines.length || absEndLine <= absStartLine) {
    return null;
  }

  const shouldTrimTrailingBlank = options?.trimTrailingBlankLines !== false;
  if (shouldTrimTrailingBlank) {
    while (absEndLine > absStartLine + 1) {
      const lastLine = lines[absEndLine - 1];
      if (isBlankLineBytes(bytes, lastLine.startByte, lastLine.contentEndByte)) {
        absEndLine--;
      } else {
        break;
      }
    }
  }

  const firstSpan = lines[absStartLine];
  const lastSpan = lines[absEndLine - 1];

  const bomSkip = absStartLine === 0 && hasBom ? 3 : 0;
  const startByte = Math.min(firstSpan.startByte + bomSkip, firstSpan.contentEndByte);
  const endByte = Math.max(startByte, lastSpan.contentEndByte);
  const rawText = utf8Decoder.decode(bytes.subarray(startByte, endByte));

  return {
    startByte,
    endByte,
    startLine: absStartLine + 1,
    endLine: absEndLine,
    rawText,
  };
}

/**
 * Resolves the exact editable UTF-8 byte range of a YAML frontmatter segment
 * (`startLine`..`endLine`, 1-based inclusive), skipping any leading UTF-8 BOM
 * and preserving the trailing line terminator.
 */
export function resolveFrontmatterByteRange(
  content: string,
  startLine: number,
  endLine: number,
  index?: LineByteIndex
): BlockByteRange | null {
  if (endLine < startLine) {
    return null;
  }
  return resolveBlockByteRange(content, startLine, 0, endLine - startLine + 1, {
    index,
    trimTrailingBlankLines: false,
  });
}
