const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/**
 * Returns the exact UTF-8 byte length of a JavaScript UTF-16 string.
 */
export function utf8ByteLength(str: string): number {
  return utf8Encoder.encode(str).byteLength;
}

/**
 * Returns an array of UTF-8 byte offsets for the start of each 0-based line in `source`.
 */
export function buildLineStartBytes(source: string): number[] {
  const lineStarts: number[] = [0];
  let byteOffset = 0;
  let lineStartIdx = 0;

  while (true) {
    const nlIdx = source.indexOf('\n', lineStartIdx);
    if (nlIdx === -1) {
      break;
    }
    byteOffset += utf8ByteLength(source.slice(lineStartIdx, nlIdx + 1));
    lineStarts.push(byteOffset);
    lineStartIdx = nlIdx + 1;
  }

  return lineStarts;
}

/**
 * Builds an O(1)-lookup mapper from UTF-16 code unit index inside `text`
 * to exact UTF-8 byte offset in the containing file.
 * Handles ASCII (1B), BMP multi-byte including CJK (2-3B), and surrogate pairs (4B).
 */
export function createUtf16ToByteMapper(
  text: string,
  baseFileStartByte = 0
): (utf16Index: number) => number {
  const len = text.length;
  const byteOffsets = new Uint32Array(len + 1);
  let bytes = 0;

  for (let i = 0; i < len; i++) {
    byteOffsets[i] = bytes;
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // Surrogate pair: 2 UTF-16 code units -> 4 UTF-8 bytes
        byteOffsets[i + 1] = bytes;
        bytes += 4;
        i++;
        continue;
      }
      // Lone high surrogate encodes as U+FFFD (3 bytes)
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  byteOffsets[len] = bytes;

  return (utf16Index: number): number => {
    if (utf16Index <= 0) {
      return baseFileStartByte;
    }
    if (utf16Index >= len) {
      return baseFileStartByte + byteOffsets[len];
    }
    return baseFileStartByte + byteOffsets[utf16Index];
  };
}

/**
 * Decodes the UTF-8 byte range `[startByte, endByte)` from `source`.
 */
export function sliceUtf8Bytes(
  source: string,
  startByte: number,
  endByte: number
): string {
  const bytes = utf8Encoder.encode(source);
  if (
    !Number.isInteger(startByte) ||
    !Number.isInteger(endByte) ||
    startByte < 0 ||
    endByte < startByte ||
    endByte > bytes.byteLength
  ) {
    throw new RangeError(
      `Invalid UTF-8 byte range [${startByte}, ${endByte}) for length ${bytes.byteLength}`
    );
  }
  return utf8Decoder.decode(bytes.subarray(startByte, endByte));
}

/**
 * Replaces the UTF-8 byte range `[startByte, endByte)` in `source` with `replacement`,
 * preserving all surrounding bytes identically.
 */
export function replaceUtf8ByteRange(
  source: string,
  startByte: number,
  endByte: number,
  replacement: string
): string {
  const bytes = utf8Encoder.encode(source);
  if (
    !Number.isInteger(startByte) ||
    !Number.isInteger(endByte) ||
    startByte < 0 ||
    endByte < startByte ||
    endByte > bytes.byteLength
  ) {
    throw new RangeError(
      `Invalid UTF-8 byte range [${startByte}, ${endByte}) for length ${bytes.byteLength}`
    );
  }

  const replacementBytes = utf8Encoder.encode(replacement);
  const next = new Uint8Array(
    bytes.byteLength - (endByte - startByte) + replacementBytes.byteLength
  );
  next.set(bytes.subarray(0, startByte), 0);
  next.set(replacementBytes, startByte);
  next.set(bytes.subarray(endByte), startByte + replacementBytes.byteLength);
  return utf8Decoder.decode(next);
}
