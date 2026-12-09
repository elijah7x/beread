import type {
  EditableCheckboxBinding,
  EditableTextBinding,
  SurgicalPatchRequest,
} from '../types';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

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
 * Encodes `source` and `patch.newUtf8` once each with byte-identical output.
 */
export function applySurgicalPatchInMemory(
  source: string,
  patch: SurgicalPatchRequest
): { nextSource: string; deltaBytes: number } {
  const bytes = utf8Encoder.encode(source);
  const { startByte, endByte } = patch;
  if (
    !Number.isInteger(startByte) ||
    !Number.isInteger(endByte) ||
    startByte < 0 ||
    endByte < startByte ||
    endByte > bytes.byteLength
  ) {
    throw new Error('STALE_OFFSET');
  }

  const currentOld = utf8Decoder.decode(bytes.subarray(startByte, endByte));
  if (currentOld !== patch.expectedOldUtf8) {
    throw new Error('STALE_OFFSET');
  }

  const replacementBytes = utf8Encoder.encode(patch.newUtf8);
  const deltaBytes = replacementBytes.byteLength - (endByte - startByte);
  const next = new Uint8Array(bytes.byteLength + deltaBytes);
  next.set(bytes.subarray(0, startByte), 0);
  next.set(replacementBytes, startByte);
  next.set(bytes.subarray(endByte), startByte + replacementBytes.byteLength);

  return {
    nextSource: utf8Decoder.decode(next),
    deltaBytes,
  };
}

/**
 * Shifts all text or checkbox bindings whose start byte lies strictly
 * after `afterByte` by `deltaBytes` without re-parsing the DOM.
 */
export function shiftBindingsAfterPatch(
  bindings: EditableTextBinding[],
  afterByte: number,
  deltaBytes: number
): EditableTextBinding[];
export function shiftBindingsAfterPatch(
  bindings: EditableCheckboxBinding[],
  afterByte: number,
  deltaBytes: number
): EditableCheckboxBinding[];
export function shiftBindingsAfterPatch(
  bindings: Array<EditableTextBinding | EditableCheckboxBinding>,
  afterByte: number,
  deltaBytes: number
): Array<EditableTextBinding | EditableCheckboxBinding> {
  if (deltaBytes === 0) {
    return bindings.map((b) => ({ ...b }));
  }

  return bindings.map((binding) => {
    if ('fileStartByte' in binding) {
      return binding.fileStartByte > afterByte
        ? {
            ...binding,
            fileStartByte: binding.fileStartByte + deltaBytes,
            fileEndByte: binding.fileEndByte + deltaBytes,
          }
        : { ...binding };
    }
    return binding.tagStartByte > afterByte
      ? {
          ...binding,
          tagStartByte: binding.tagStartByte + deltaBytes,
          tagEndByte: binding.tagEndByte + deltaBytes,
        }
      : { ...binding };
  });
}
