/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder.
 * Supports UTF-8 Byte Mode, Error Correction Level L, Versions 1..20 (up to 858 bytes).
 */

export interface QrMatrixResult {
  size: number;
  modules: boolean[][];
}

interface VersionSpecL {
  version: number;
  totalCodewords: number;
  ecCodewordsPerBlock: number;
  group1Blocks: number;
  group1DataCodewords: number;
  group2Blocks: number;
  group2DataCodewords: number;
  alignmentCoords: readonly number[];
}

// ISO/IEC 18004 Table 9 (Error Correction Level L) & Annex E Table E.1 (Versions 1..20)
const VERSION_SPECS_L: readonly VersionSpecL[] = [
  { version: 1, totalCodewords: 26, ecCodewordsPerBlock: 7, group1Blocks: 1, group1DataCodewords: 19, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [] },
  { version: 2, totalCodewords: 44, ecCodewordsPerBlock: 10, group1Blocks: 1, group1DataCodewords: 34, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 18] },
  { version: 3, totalCodewords: 70, ecCodewordsPerBlock: 15, group1Blocks: 1, group1DataCodewords: 55, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 22] },
  { version: 4, totalCodewords: 100, ecCodewordsPerBlock: 20, group1Blocks: 1, group1DataCodewords: 80, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 26] },
  { version: 5, totalCodewords: 134, ecCodewordsPerBlock: 26, group1Blocks: 1, group1DataCodewords: 108, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 30] },
  { version: 6, totalCodewords: 172, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 34] },
  { version: 7, totalCodewords: 196, ecCodewordsPerBlock: 20, group1Blocks: 2, group1DataCodewords: 78, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 97, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecCodewordsPerBlock: 30, group1Blocks: 2, group1DataCodewords: 116, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 2, group2DataCodewords: 69, alignmentCoords: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecCodewordsPerBlock: 20, group1Blocks: 4, group1DataCodewords: 81, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 92, group2Blocks: 2, group2DataCodewords: 93, alignmentCoords: [6, 32, 58] },
  { version: 13, totalCodewords: 532, ecCodewordsPerBlock: 26, group1Blocks: 4, group1DataCodewords: 107, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 34, 62] },
  { version: 14, totalCodewords: 581, ecCodewordsPerBlock: 30, group1Blocks: 3, group1DataCodewords: 115, group2Blocks: 1, group2DataCodewords: 116, alignmentCoords: [6, 26, 46, 66] },
  { version: 15, totalCodewords: 655, ecCodewordsPerBlock: 22, group1Blocks: 5, group1DataCodewords: 87, group2Blocks: 1, group2DataCodewords: 88, alignmentCoords: [6, 26, 48, 70] },
  { version: 16, totalCodewords: 733, ecCodewordsPerBlock: 24, group1Blocks: 5, group1DataCodewords: 98, group2Blocks: 1, group2DataCodewords: 99, alignmentCoords: [6, 26, 50, 74] },
  { version: 17, totalCodewords: 815, ecCodewordsPerBlock: 28, group1Blocks: 1, group1DataCodewords: 107, group2Blocks: 5, group2DataCodewords: 108, alignmentCoords: [6, 30, 54, 78] },
  { version: 18, totalCodewords: 901, ecCodewordsPerBlock: 30, group1Blocks: 5, group1DataCodewords: 120, group2Blocks: 1, group2DataCodewords: 121, alignmentCoords: [6, 30, 56, 82] },
  { version: 19, totalCodewords: 991, ecCodewordsPerBlock: 28, group1Blocks: 3, group1DataCodewords: 113, group2Blocks: 4, group2DataCodewords: 114, alignmentCoords: [6, 30, 58, 86] },
  { version: 20, totalCodewords: 1085, ecCodewordsPerBlock: 28, group1Blocks: 3, group1DataCodewords: 107, group2Blocks: 5, group2DataCodewords: 108, alignmentCoords: [6, 34, 62, 90] },
];

// GF(256) lookup tables using primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

const rsGeneratorCache = new Map<number, Uint8Array>();
const utf8Encoder = new TextEncoder();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function getRsGeneratorPoly(degree: number): Uint8Array {
  const cached = rsGeneratorCache.get(degree);
  if (cached) return cached;
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  rsGeneratorCache.set(degree, poly);
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = getRsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1];
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function getTotalDataCodewords(spec: VersionSpecL): number {
  return (
    spec.group1Blocks * spec.group1DataCodewords +
    spec.group2Blocks * spec.group2DataCodewords
  );
}

function getByteModeCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function getMaxByteCapacity(spec: VersionSpecL): number {
  const totalDataBits = getTotalDataCodewords(spec) * 8;
  const headerBits = 4 + getByteModeCountBits(spec.version);
  return Math.floor((totalDataBits - headerBits) / 8);
}

function selectVersionForByteLength(byteLength: number): VersionSpecL {
  for (const spec of VERSION_SPECS_L) {
    if (byteLength <= getMaxByteCapacity(spec)) {
      return spec;
    }
  }
  const maxSpec = VERSION_SPECS_L[VERSION_SPECS_L.length - 1];
  throw new Error(
    `QR payload too large: ${byteLength} UTF-8 bytes exceeds Version ${maxSpec.version} (Level L) capacity of ${getMaxByteCapacity(maxSpec)} bytes`
  );
}

class BitBuffer {
  private readonly bytes: number[] = [];
  private bitLength = 0;

  get length(): number {
    return this.bitLength;
  }

  pushBits(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i -= 1) {
      const bit = (value >>> i) & 1;
      const byteIndex = this.bitLength >>> 3;
      if (byteIndex >= this.bytes.length) {
        this.bytes.push(0);
      }
      if (bit) {
        this.bytes[byteIndex] |= 1 << (7 - (this.bitLength & 7));
      }
      this.bitLength += 1;
    }
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

function encodeDataCodewords(payload: Uint8Array, spec: VersionSpecL): Uint8Array {
  const totalDataCodewords = getTotalDataCodewords(spec);
  const totalDataBits = totalDataCodewords * 8;
  const buf = new BitBuffer();

  // Byte Mode indicator (0100)
  buf.pushBits(0b0100, 4);
  // Character count indicator
  buf.pushBits(payload.length, getByteModeCountBits(spec.version));
  // Raw UTF-8 payload bytes
  for (let i = 0; i < payload.length; i += 1) {
    buf.pushBits(payload[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, totalDataBits - buf.length);
  if (terminatorLen > 0) {
    buf.pushBits(0, terminatorLen);
  }

  // Pad to byte boundary
  const remBits = buf.length & 7;
  if (remBits !== 0) {
    buf.pushBits(0, 8 - remBits);
  }

  // Pad codewords alternating 0xEC and 0x11
  const out = new Uint8Array(totalDataCodewords);
  const encoded = buf.toUint8Array();
  out.set(encoded, 0);
  let padToggle = true;
  for (let i = encoded.length; i < totalDataCodewords; i += 1) {
    out[i] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }
  return out;
}

function buildInterleavedCodewords(
  dataCodewords: Uint8Array,
  spec: VersionSpecL
): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.group1Blocks; i += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.group1DataCodewords);
    offset += spec.group1DataCodewords;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecCodewordsPerBlock));
  }
  for (let i = 0; i < spec.group2Blocks; i += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.group2DataCodewords);
    offset += spec.group2DataCodewords;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecCodewordsPerBlock));
  }

  const maxDataLen = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
  const result = new Uint8Array(spec.totalCodewords);
  let cursor = 0;

  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) {
      if (i < dataBlocks[b].length) {
        result[cursor] = dataBlocks[b][i];
        cursor += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (let b = 0; b < ecBlocks.length; b += 1) {
      result[cursor] = ecBlocks[b][i];
      cursor += 1;
    }
  }

  return result;
}

// BCH(15, 5) format information for Error Correction Level L (01) with XOR mask 0x5412
function computeFormatInfoBits(maskPattern: number): number {
  const data = (0b01 << 3) | (maskPattern & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

// BCH(18, 6) version information for Versions 7..20
function computeVersionInfoBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createEmptyGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

function cloneGrid(grid: boolean[][]): boolean[][] {
  return grid.map((row) => row.slice());
}

function drawFunctionPatterns(
  spec: VersionSpecL,
  modules: boolean[][],
  isFunction: boolean[][]
): void {
  const size = modules.length;

  const setFn = (r: number, c: number, dark: boolean): void => {
    modules[r][c] = dark;
    isFunction[r][c] = true;
  };

  // 1. Finder patterns (7x7) with 1-module light separator
  const drawFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      const r = top + dr;
      if (r < 0 || r >= size) continue;
      for (let dc = -1; dc <= 7; dc += 1) {
        const c = left + dc;
        if (c < 0 || c >= size) continue;
        if (dr === -1 || dr === 7 || dc === -1 || dc === 7) {
          setFn(r, c, false);
        } else {
          const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          setFn(r, c, dist !== 2);
        }
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 2. Timing patterns (row 6 and col 6 between separators)
  for (let i = 8; i <= size - 9; i += 1) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // 3. Alignment patterns (5x5)
  const coords = spec.alignmentCoords;
  const lastIdx = coords.length - 1;
  for (let iy = 0; iy < coords.length; iy += 1) {
    for (let ix = 0; ix < coords.length; ix += 1) {
      if (
        (iy === 0 && ix === 0) ||
        (iy === 0 && ix === lastIdx) ||
        (iy === lastIdx && ix === 0)
      ) {
        continue;
      }
      const cy = coords[iy];
      const cx = coords[ix];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(cy + dr, cx + dc, dist !== 1);
        }
      }
    }
  }

  // 4. Dark module at (4 * version + 9, 8)
  setFn(4 * spec.version + 9, 8, true);

  // 5. Reserve format information modules (populated per candidate mask)
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      isFunction[8][i] = true;
      isFunction[i][8] = true;
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    isFunction[8][i] = true;
  }
  for (let i = size - 7; i < size; i += 1) {
    isFunction[i][8] = true;
  }

  // 6. Version information blocks (Versions 7..20)
  if (spec.version >= 7) {
    const bits = computeVersionInfoBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, dark);
      setFn(b, a, dark);
    }
  }
}

function drawFormatInfo(modules: boolean[][], maskPattern: number): void {
  const size = modules.length;
  const bits = computeFormatInfoBits(maskPattern);

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i += 1) {
    modules[i][8] = ((bits >>> i) & 1) !== 0;
  }
  modules[7][8] = ((bits >>> 6) & 1) !== 0;
  modules[8][8] = ((bits >>> 7) & 1) !== 0;
  modules[8][7] = ((bits >>> 8) & 1) !== 0;
  for (let i = 9; i < 15; i += 1) {
    modules[8][14 - i] = ((bits >>> i) & 1) !== 0;
  }

  // Copy 2: top-right and bottom-left strips
  for (let i = 0; i < 8; i += 1) {
    modules[8][size - 1 - i] = ((bits >>> i) & 1) !== 0;
  }
  for (let i = 8; i < 15; i += 1) {
    modules[size - 15 + i][8] = ((bits >>> i) & 1) !== 0;
  }
}

function placeDataCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  codewords: Uint8Array
): void {
  const size = modules.length;
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (!isFunction[r][c]) {
          const dark =
            bitIdx < totalBits
              ? ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0
              : false;
          modules[r][c] = dark;
          bitIdx += 1;
        }
      }
    }
    upward = !upward;
  }
}

function shouldMaskModule(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMaskPattern(
  baseModules: boolean[][],
  isFunction: boolean[][],
  mask: number
): boolean[][] {
  const size = baseModules.length;
  const masked = cloneGrid(baseModules);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFunction[r][c] && shouldMaskModule(mask, r, c)) {
        masked[r][c] = !masked[r][c];
      }
    }
  }
  drawFormatInfo(masked, mask);
  return masked;
}

// ISO/IEC 18004 Section 7.8.3.1 mask evaluation penalty score
function computePenaltyScore(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: adjacent modules in row/column with same color (>= 5 in a row)
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += runLen - 2;
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += runLen - 2;
  }

  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += runLen - 2;
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += runLen - 2;
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isFinderLikeAtRow = (r: number, c: number): boolean => {
    const a =
      modules[r][c] &&
      !modules[r][c + 1] &&
      modules[r][c + 2] &&
      modules[r][c + 3] &&
      modules[r][c + 4] &&
      !modules[r][c + 5] &&
      modules[r][c + 6] &&
      !modules[r][c + 7] &&
      !modules[r][c + 8] &&
      !modules[r][c + 9] &&
      !modules[r][c + 10];
    if (a) return true;
    return (
      !modules[r][c] &&
      !modules[r][c + 1] &&
      !modules[r][c + 2] &&
      !modules[r][c + 3] &&
      modules[r][c + 4] &&
      !modules[r][c + 5] &&
      modules[r][c + 6] &&
      modules[r][c + 7] &&
      modules[r][c + 8] &&
      !modules[r][c + 9] &&
      modules[r][c + 10]
    );
  };

  const isFinderLikeAtCol = (r: number, c: number): boolean => {
    const a =
      modules[r][c] &&
      !modules[r + 1][c] &&
      modules[r + 2][c] &&
      modules[r + 3][c] &&
      modules[r + 4][c] &&
      !modules[r + 5][c] &&
      modules[r + 6][c] &&
      !modules[r + 7][c] &&
      !modules[r + 8][c] &&
      !modules[r + 9][c] &&
      !modules[r + 10][c];
    if (a) return true;
    return (
      !modules[r][c] &&
      !modules[r + 1][c] &&
      !modules[r + 2][c] &&
      !modules[r + 3][c] &&
      modules[r + 4][c] &&
      !modules[r + 5][c] &&
      modules[r + 6][c] &&
      modules[r + 7][c] &&
      modules[r + 8][c] &&
      !modules[r + 9][c] &&
      modules[r + 10][c]
    );
  };

  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c <= size - 11; c += 1) {
      if (isFinderLikeAtRow(r, c)) {
        penalty += 40;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r <= size - 11; r += 1) {
      if (isFinderLikeAtCol(r, c)) {
        penalty += 40;
      }
    }
  }

  // Rule 4: balance of dark vs light modules
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text: string): QrMatrixResult {
  const payload = utf8Encoder.encode(text);
  const spec = selectVersionForByteLength(payload.length);
  const dataCodewords = encodeDataCodewords(payload, spec);
  const interleaved = buildInterleavedCodewords(dataCodewords, spec);

  const size = 17 + 4 * spec.version;
  const baseModules = createEmptyGrid(size);
  const isFunction = createEmptyGrid(size);

  drawFunctionPatterns(spec, baseModules, isFunction);
  placeDataCodewords(baseModules, isFunction, interleaved);

  let bestModules: boolean[][] | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMaskPattern(baseModules, isFunction, mask);
    const penalty = computePenaltyScore(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestModules = candidate;
    }
  }

  return {
    size,
    modules: bestModules ?? applyMaskPattern(baseModules, isFunction, 0),
  };
}

export function renderQrSvgPath(
  text: string,
  quietZone = 4
): { viewBoxSize: number; pathData: string; moduleCount: number } {
  const qz = Math.max(0, Math.floor(Number.isFinite(quietZone) ? quietZone : 4));
  const { size, modules } = encodeQrMatrix(text);
  const parts: string[] = [];

  for (let r = 0; r < size; r += 1) {
    const row = modules[r];
    let c = 0;
    while (c < size) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && row[c]) {
        c += 1;
      }
      const runLen = c - start;
      parts.push(`M${start + qz} ${r + qz}h${runLen}v1h-${runLen}z`);
    }
  }

  return {
    viewBoxSize: size + qz * 2,
    pathData: parts.join(''),
    moduleCount: size,
  };
}
