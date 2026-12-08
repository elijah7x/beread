import type { EditableTextBinding, SurgicalPatchRequest } from '../types';
import {
  replaceUtf8ByteRange,
  sliceUtf8Bytes,
  utf8ByteLength,
} from './offsetMapper';

/**
 * Normalizes line endings in committed HTML text so CRLF documents keep CRLF
 * line endings when multi-line text nodes are edited.
 */
export function normalizeLineEndingsForHtmlText(
  text: string,
  useCrlf: boolean
): string {
  if (!useCrlf) {
    return text;
  }
  return text.replace(/\r?\n/g, '\r\n');
}

/**
 * Escapes only the minimal HTML text characters (`&`, `<`, `>`),
 * preserving quotes, CJK, emoji, and punctuation untouched.
 */
export function escapeMinimalHtmlText(text: string): string {
  return text.replace(/[&<>]/g, (ch) => {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    return '&gt;';
  });
}

/**
 * Verifies optimistic concurrency lock against `expectedOldUtf8` at `[startByte, endByte)`,
 * throwing `Error('STALE_OFFSET')` on any mismatch or out-of-bounds range,
 * and returns the patched document along with `deltaBytes`.
 */
export function applySurgicalPatchInMemory(
  source: string,
  patch: SurgicalPatchRequest
): { nextSource: string; deltaBytes: number } {
  let currentOld: string;
  try {
    currentOld = sliceUtf8Bytes(source, patch.startByte, patch.endByte);
  } catch {
    throw new Error('STALE_OFFSET');
  }

  if (currentOld !== patch.expectedOldUtf8) {
    throw new Error('STALE_OFFSET');
  }

  const nextSource = replaceUtf8ByteRange(
    source,
    patch.startByte,
    patch.endByte,
    patch.newUtf8
  );
  const deltaBytes =
    utf8ByteLength(patch.newUtf8) - (patch.endByte - patch.startByte);

  return { nextSource, deltaBytes };
}

/**
 * Shifts all `EditableTextBinding` entries whose `fileStartByte` lies strictly
 * after `afterByte` by `deltaBytes` without re-parsing the DOM.
 */
export function shiftBindingsAfterPatch(
  bindings: EditableTextBinding[],
  afterByte: number,
  deltaBytes: number
): EditableTextBinding[] {
  if (deltaBytes === 0) {
    return bindings.map((b) => ({ ...b }));
  }

  return bindings.map((binding) => {
    if (binding.fileStartByte > afterByte) {
      return {
        ...binding,
        fileStartByte: binding.fileStartByte + deltaBytes,
        fileEndByte: binding.fileEndByte + deltaBytes,
      };
    }
    return { ...binding };
  });
}
