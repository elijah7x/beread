export interface MinimalBytePatch {
  startByte: number;
  endByte: number;
  oldText: string;
  newText: string;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Converts a UTF-16 code unit offset in `text` to its exact UTF-8 byte offset.
 * Handles ASCII (1B), 2-byte Unicode, BMP/CJK (3B), surrogate pairs / emoji (4B),
 * and lone surrogates (encoded as U+FFFD, 3B). If `charOffset` points inside a
 * surrogate pair, returns the start byte of that pair.
 */
export function charOffsetToByteOffset(text: string, charOffset: number): number {
  if (charOffset <= 0 || text.length === 0) {
    return 0;
  }

  const len = text.length;
  const limit = Math.min(charOffset, len);
  let bytes = 0;
  let i = 0;

  while (i < limit) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
      i += 1;
    } else if (code < 0x800) {
      bytes += 2;
      i += 1;
    } else if (
      isHighSurrogate(code) &&
      i + 1 < len &&
      isLowSurrogate(text.charCodeAt(i + 1))
    ) {
      if (i + 2 > limit) {
        break;
      }
      bytes += 4;
      i += 2;
    } else {
      bytes += 3;
      i += 1;
    }
  }

  return bytes;
}

/**
 * Converts a UTF-8 byte offset in `text` to the corresponding UTF-16 code unit offset.
 * If `byteOffset` falls inside a multi-byte UTF-8 sequence, returns the UTF-16 offset
 * of the start of that character so multi-byte characters and surrogate pairs are never split.
 */
export function byteOffsetToCharOffset(text: string, byteOffset: number): number {
  if (byteOffset <= 0 || text.length === 0) {
    return 0;
  }

  const len = text.length;
  let bytes = 0;
  let i = 0;

  while (i < len) {
    if (bytes >= byteOffset) {
      return i;
    }

    const code = text.charCodeAt(i);
    let charBytes: number;
    let codeUnits: number;

    if (code < 0x80) {
      charBytes = 1;
      codeUnits = 1;
    } else if (code < 0x800) {
      charBytes = 2;
      codeUnits = 1;
    } else if (
      isHighSurrogate(code) &&
      i + 1 < len &&
      isLowSurrogate(text.charCodeAt(i + 1))
    ) {
      charBytes = 4;
      codeUnits = 2;
    } else {
      charBytes = 3;
      codeUnits = 1;
    }

    if (bytes + charBytes > byteOffset) {
      return i;
    }

    bytes += charBytes;
    i += codeUnits;
  }

  return len;
}

/**
 * Computes the minimal surrogate-pair-safe UTF-8 byte patch transforming `oldText`
 * into `newText`, or `null` if the two strings are identical.
 */
export function computeMinimalBytePatch(
  oldText: string,
  newText: string
): MinimalBytePatch | null {
  if (oldText === newText) {
    return null;
  }

  const oldLen = oldText.length;
  const newLen = newText.length;
  const minLen = Math.min(oldLen, newLen);

  let prefixLen = 0;
  while (
    prefixLen < minLen &&
    oldText.charCodeAt(prefixLen) === newText.charCodeAt(prefixLen)
  ) {
    prefixLen++;
  }

  // Never split a surrogate pair at the end of the common prefix.
  if (
    prefixLen > 0 &&
    isHighSurrogate(oldText.charCodeAt(prefixLen - 1)) &&
    ((prefixLen < oldLen && isLowSurrogate(oldText.charCodeAt(prefixLen))) ||
      (prefixLen < newLen && isLowSurrogate(newText.charCodeAt(prefixLen))))
  ) {
    prefixLen -= 1;
  }

  const maxSuffixLen = Math.min(oldLen - prefixLen, newLen - prefixLen);
  let suffixLen = 0;
  while (
    suffixLen < maxSuffixLen &&
    oldText.charCodeAt(oldLen - 1 - suffixLen) ===
      newText.charCodeAt(newLen - 1 - suffixLen)
  ) {
    suffixLen++;
  }

  // Never split a surrogate pair at the start of the common suffix.
  if (suffixLen > 0) {
    const oldSuffixStart = oldLen - suffixLen;
    const newSuffixStart = newLen - suffixLen;
    const splitsOld =
      oldSuffixStart > 0 &&
      isHighSurrogate(oldText.charCodeAt(oldSuffixStart - 1)) &&
      isLowSurrogate(oldText.charCodeAt(oldSuffixStart));
    const splitsNew =
      newSuffixStart > 0 &&
      isHighSurrogate(newText.charCodeAt(newSuffixStart - 1)) &&
      isLowSurrogate(newText.charCodeAt(newSuffixStart));

    if (splitsOld || splitsNew) {
      suffixLen -= 1;
    }
  }

  const oldEndChar = oldLen - suffixLen;
  const newEndChar = newLen - suffixLen;
  const oldSlice = oldText.slice(prefixLen, oldEndChar);
  const newSlice = newText.slice(prefixLen, newEndChar);
  const startByte = charOffsetToByteOffset(oldText, prefixLen);
  const endByte = startByte + charOffsetToByteOffset(oldSlice, oldSlice.length);

  return {
    startByte,
    endByte,
    oldText: oldSlice,
    newText: newSlice,
  };
}
