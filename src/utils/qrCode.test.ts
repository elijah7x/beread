import { describe, expect, it } from 'vitest';
import { encodeQrMatrix, renderQrSvgPath } from './qrCode';

function assertFinderPattern(modules: boolean[][], top: number, left: number): void {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
      const expected = dist !== 2;
      expect(modules[top + dr][left + dc]).toBe(expected);
    }
  }
}

function assertAlignmentPattern(modules: boolean[][], cy: number, cx: number): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      const expected = dist !== 1;
      expect(modules[cy + dr][cx + dc]).toBe(expected);
    }
  }
}

function extractFormatBitsCopy1(modules: boolean[][]): boolean[] {
  const bits: boolean[] = [];
  for (let i = 0; i <= 5; i += 1) bits.push(modules[i][8]);
  bits.push(modules[7][8]);
  bits.push(modules[8][8]);
  bits.push(modules[8][7]);
  for (let i = 9; i < 15; i += 1) bits.push(modules[8][14 - i]);
  return bits;
}

function extractFormatBitsCopy2(modules: boolean[][]): boolean[] {
  const size = modules.length;
  const bits: boolean[] = [];
  for (let i = 0; i < 8; i += 1) bits.push(modules[8][size - 1 - i]);
  for (let i = 8; i < 15; i += 1) bits.push(modules[size - 15 + i][8]);
  return bits;
}

describe('qrCode ISO/IEC 18004 encoder', () => {
  it('places finder patterns, separators, timing patterns, dark module, and mirrored format info for short strings', () => {
    const res1 = encodeQrMatrix('hello');
    const res2 = encodeQrMatrix('hello');

    expect(res1.size).toBe(21); // Version 1 (5 bytes <= 17 bytes)
    expect(res1.modules).toHaveLength(21);
    expect(res1.modules.every((row) => row.length === 21)).toBe(true);
    // Deterministic output
    expect(res1.modules).toEqual(res2.modules);

    // 3 corner finder patterns
    assertFinderPattern(res1.modules, 0, 0);
    assertFinderPattern(res1.modules, 0, res1.size - 7);
    assertFinderPattern(res1.modules, res1.size - 7, 0);

    // Separators around top-left finder
    for (let i = 0; i <= 7; i += 1) {
      expect(res1.modules[7][i]).toBe(false);
      expect(res1.modules[i][7]).toBe(false);
    }

    // Timing patterns on row 6 and col 6
    for (let i = 8; i <= res1.size - 9; i += 1) {
      expect(res1.modules[6][i]).toBe(i % 2 === 0);
      expect(res1.modules[i][6]).toBe(i % 2 === 0);
    }

    // Dark module at (4 * version + 9, 8) = (size - 8, 8)
    expect(res1.modules[res1.size - 8][8]).toBe(true);

    // Both format information copies must match bit-for-bit
    expect(extractFormatBitsCopy1(res1.modules)).toEqual(
      extractFormatBitsCopy2(res1.modules)
    );
  });

  it('encodes a 480-byte beread://sync?key=bereadsync1:... payload with V7+ version info and alignment patterns', () => {
    const prefix = 'beread://sync?key=bereadsync1:';
    const tokenBody = 'AbCdEf0123456789-_'.repeat(30);
    const payload = `${prefix}${tokenBody}`.slice(0, 480);
    expect(new TextEncoder().encode(payload).length).toBe(480);

    const qr = encodeQrMatrix(payload);
    // 480 bytes requires Version 15 (capacity 520 bytes, size 17 + 4*15 = 77)
    expect(qr.size).toBe(77);
    expect(qr.modules).toHaveLength(77);
    expect(qr.modules.every((row) => row.length === 77)).toBe(true);
    expect(encodeQrMatrix(payload).modules).toEqual(qr.modules);

    // Finder & timing patterns
    assertFinderPattern(qr.modules, 0, 0);
    assertFinderPattern(qr.modules, 0, qr.size - 7);
    assertFinderPattern(qr.modules, qr.size - 7, 0);
    for (let i = 8; i <= qr.size - 9; i += 1) {
      expect(qr.modules[6][i]).toBe(i % 2 === 0);
      expect(qr.modules[i][6]).toBe(i % 2 === 0);
    }
    expect(qr.modules[qr.size - 8][8]).toBe(true);

    // V15 alignment centers at [6, 26, 48, 70] (excluding 3 finder corners)
    assertAlignmentPattern(qr.modules, 26, 26);
    assertAlignmentPattern(qr.modules, 48, 48);
    assertAlignmentPattern(qr.modules, 70, 70);
    assertAlignmentPattern(qr.modules, 6, 48);
    assertAlignmentPattern(qr.modules, 48, 6);

    // Both format info copies match
    expect(extractFormatBitsCopy1(qr.modules)).toEqual(
      extractFormatBitsCopy2(qr.modules)
    );

    // Both 6x3 version info blocks are exact transposes of each other
    for (let i = 0; i < 18; i += 1) {
      const a = Math.floor(i / 3);
      const b = qr.size - 11 + (i % 3);
      expect(qr.modules[a][b]).toBe(qr.modules[b][a]);
    }
  });

  it('supports empty strings and multi-byte UTF-8 payloads up to Version 20 capacity', () => {
    const emptyQr = encodeQrMatrix('');
    expect(emptyQr.size).toBe(21);

    const maxPayload = 'x'.repeat(858);
    const v20Qr = encodeQrMatrix(maxPayload);
    expect(v20Qr.size).toBe(97); // Version 20: 17 + 4*20 = 97
  });

  it('formats renderQrSvgPath with quiet zone offsets and valid SVG path rectangles', () => {
    const defaultSvg = renderQrSvgPath('beread://sync?key=bereadsync1:demo');
    // 34 UTF-8 bytes exceeds Version 2 (32 bytes) -> selects Version 3 (53 bytes, 29x29)
    expect(defaultSvg.moduleCount).toBe(29);
    expect(defaultSvg.viewBoxSize).toBe(defaultSvg.moduleCount + 8);
    expect(defaultSvg.pathData.startsWith('M')).toBe(true);

    const customSvg = renderQrSvgPath('hello', 2);
    expect(customSvg.moduleCount).toBe(21);
    expect(customSvg.viewBoxSize).toBe(25);

    const segments = customSvg.pathData.match(/M(\d+) (\d+)h(\d+)v1h-\3z/g);
    expect(segments).not.toBeNull();
    expect(segments!.join('')).toBe(customSvg.pathData);
    for (const seg of segments!) {
      const m = /^M(\d+) (\d+)h(\d+)v1h-(\d+)z$/.exec(seg)!;
      const x = Number(m[1]);
      const y = Number(m[2]);
      const w = Number(m[3]);
      expect(x).toBeGreaterThanOrEqual(2);
      expect(y).toBeGreaterThanOrEqual(2);
      expect(x + w).toBeLessThanOrEqual(23);
      expect(y + 1).toBeLessThanOrEqual(23);
    }

    const zeroQz = renderQrSvgPath('hello', 0);
    expect(zeroQz.viewBoxSize).toBe(21);
  });

  it('throws a descriptive error when UTF-8 payload exceeds Version 20 Level L capacity', () => {
    expect(() => encodeQrMatrix('a'.repeat(859))).toThrow(/exceeds/i);
    // 300 CJK chars = 900 UTF-8 bytes > 858
    expect(() => encodeQrMatrix('中'.repeat(300))).toThrow(/exceeds/i);
  });
});
