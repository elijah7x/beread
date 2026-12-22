import React, { useEffect, useRef, useState } from 'react';

interface ForestPalette {
  isDark: boolean;
  inkHex: number;
  farAlpha: number;
  farHatchAlpha: number;
  midAlpha: number;
  midHatchAlpha: number;
  nearAlpha: number;
  nearHatchAlpha: number;
  leafContourHex: number;
  leafContourAlpha: number;
  leafVeinAlpha: number;
  breezeAlpha: number;
}

interface EdgeFadeRange {
  fadeStart: number;
  fadeEnd: number;
}

class SeededRNG {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (Math.imul(this.state, 1_664_525) + 1_013_904_223) >>> 0;
    return this.state / 4_294_967_296.0;
  }
}

const FOREST_SEED = 81_573;
const CACHE_MAX_ENTRIES = 8;
const CACHE_PIXEL_QUANTUM = 4;

const renderCache = new Map<string, HTMLCanvasElement>();
const renderCacheOrder: string[] = [];

function rgba(hex: number, alpha: number): string {
  const r = (hex >> 16) & 0xff;
  const g = (hex >> 8) & 0xff;
  const b = hex & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function createPalette(isDark: boolean): ForestPalette {
  if (isDark) {
    // Soft moonlit silver-sage ink (#D4E7E4 at layered alphas 0.14–0.34)
    return {
      isDark: true,
      inkHex: 0xd4e7e4,
      farAlpha: 0.15,
      farHatchAlpha: 0.1,
      midAlpha: 0.24,
      midHatchAlpha: 0.14,
      nearAlpha: 0.34,
      nearHatchAlpha: 0.16,
      leafContourHex: 0xe6d5b8,
      leafContourAlpha: 0.44,
      leafVeinAlpha: 0.36,
      breezeAlpha: 0.22,
    };
  }
  // Quiet pine-graphite ink (#1F3C3A at layered alphas 0.14–0.36)
  return {
    isDark: false,
    inkHex: 0x1f3c3a,
    farAlpha: 0.16,
    farHatchAlpha: 0.1,
    midAlpha: 0.26,
    midHatchAlpha: 0.15,
    nearAlpha: 0.36,
    nearHatchAlpha: 0.18,
    leafContourHex: 0x4a3a26,
    leafContourAlpha: 0.46,
    leafVeinAlpha: 0.38,
    breezeAlpha: 0.24,
  };
}

function valleyY(
  x: number,
  w: number,
  h: number,
  center: number,
  baseY: number,
  flankRise: number,
  exponent: number,
  phase: number
): number {
  const u = x / Math.max(w, 1);
  const span = u < center ? Math.max(center, 0.001) : Math.max(1.0 - center, 0.001);
  const d = Math.min(1.0, Math.abs(u - center) / span);
  const rise = flankRise * Math.pow(d, exponent);
  const harmonic =
    0.02 * Math.sin(9.2 * u + phase) +
    0.01 * Math.sin(21.5 * u + phase * 1.7) +
    0.004 * Math.sin(46.0 * u + phase * 0.85);
  return h * (baseY - rise - harmonic);
}

function drawSketchedContour(
  ctx: CanvasRenderingContext2D,
  xStart: number,
  xEnd: number,
  w: number,
  ridgeLine: (x: number) => number,
  inkHex: number,
  baseAlpha: number,
  minLineWidth: number,
  maxLineWidth: number,
  centerSoftening: number,
  edgeFadeRange: EdgeFadeRange | null,
  rng: SeededRNG
): void {
  if (xEnd <= xStart) return;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const step = 4.2;
  let x = xStart;
  let prevX = x;
  let prevY = ridgeLine(x) + (rng.next() - 0.5) * 0.9;
  let prevEchoX = x;
  let prevEchoY = prevY + 0.95 + (rng.next() - 0.5) * 0.9;

  while (x < xEnd) {
    const segLen = step * (0.78 + 0.48 * rng.next());
    const nextX = Math.min(xEnd, x + segLen);
    const midX = (x + nextX) * 0.5;
    const u = midX / Math.max(w, 1);

    const wobble = (rng.next() - 0.5) * 1.15;
    const nextY = ridgeLine(nextX) + wobble;
    const nextEchoY = nextY + 0.85 + (rng.next() - 0.5) * 1.2;

    const centerDist = Math.abs(u - 0.5) / 0.5;
    const centerWeight =
      1.0 - centerSoftening * Math.pow(Math.max(0, 1.0 - centerDist * 1.6), 1.5);

    let endWeight = 1.0;
    if (edgeFadeRange) {
      const denom = edgeFadeRange.fadeEnd - edgeFadeRange.fadeStart;
      if (Math.abs(denom) > 0.001) {
        const t = (midX - edgeFadeRange.fadeStart) / denom;
        if (t > 0) {
          endWeight = Math.max(0, 1.0 - Math.min(1, t));
        }
      }
    }

    const weight = centerWeight * endWeight;
    if (weight > 0.02) {
      const liftThreshold = 0.055 + (1.0 - centerDist) * 0.075;
      const pressureWave = 0.5 + 0.5 * Math.sin(u * 26.0 + 0.8) * Math.cos(u * 11.0);
      const pressure = Math.min(1.0, Math.max(0.0, pressureWave * 0.65 + rng.next() * 0.35));

      if (rng.next() > liftThreshold) {
        const strokeWidth = minLineWidth + (maxLineWidth - minLineWidth) * pressure;
        const strokeAlpha = baseAlpha * weight * (0.7 + 0.3 * pressure);
        ctx.strokeStyle = rgba(inkHex, strokeAlpha);
        ctx.lineWidth = strokeWidth;
        ctx.beginPath();
        ctx.moveTo(prevX, prevY);
        ctx.lineTo(nextX, nextY);
        ctx.stroke();
      }

      if (rng.next() > 0.28) {
        const echoWidth = Math.max(0.45, minLineWidth * (0.68 + 0.22 * rng.next()));
        const echoAlpha = baseAlpha * weight * (0.28 + 0.18 * rng.next());
        ctx.strokeStyle = rgba(inkHex, echoAlpha);
        ctx.lineWidth = echoWidth;
        ctx.beginPath();
        ctx.moveTo(prevEchoX, prevEchoY);
        ctx.lineTo(nextX, nextEchoY);
        ctx.stroke();
      }
    }

    prevX = nextX;
    prevY = nextY;
    prevEchoX = nextX;
    prevEchoY = nextEchoY;
    x = nextX;
  }

  ctx.restore();
}

function drawSlopeHatching(
  ctx: CanvasRenderingContext2D,
  xStart: number,
  xEnd: number,
  ridgeLine: (x: number) => number,
  inkHex: number,
  baseAlpha: number,
  slopeSign: number,
  minLength: number,
  maxLength: number,
  spacing: number,
  rng: SeededRNG
): void {
  if (xEnd <= xStart) return;

  ctx.save();
  ctx.lineCap = 'round';

  let x = xStart + rng.next() * spacing * 0.5;
  while (x < xEnd) {
    if (rng.next() > 0.24) {
      const progress = (x - xStart) / Math.max(1, xEnd - xStart);
      const flankStrength =
        slopeSign > 0 ? 1.0 - progress * 0.55 : 0.45 + progress * 0.55;
      const len = (minLength + (maxLength - minLength) * rng.next()) * flankStrength;
      const angle = ((58.0 + rng.next() * 16.0) * Math.PI) / 180.0;
      const dx = slopeSign * Math.cos(angle) * len;
      const dy = Math.sin(angle) * len;
      const startY = ridgeLine(x) + 1.1 + rng.next() * 2.0;
      const bend = (rng.next() - 0.5) * 1.1;

      const p0x = x;
      const p0y = startY;
      const p1x = x + dx * 0.36 + bend * 0.3;
      const p1y = startY + dy * 0.36;
      const p2x = x + dx * 0.7 + bend * 0.7;
      const p2y = startY + dy * 0.7;
      const p3x = x + dx + bend;
      const p3y = startY + dy;

      const jitterAlpha = 0.72 + 0.28 * rng.next();
      const segments: ReadonlyArray<[number, number, number, number, number, number]> = [
        [p0x, p0y, p1x, p1y, baseAlpha * jitterAlpha * 0.95, 0.58],
        [p1x, p1y, p2x, p2y, baseAlpha * jitterAlpha * 0.52, 0.46],
        [p2x, p2y, p3x, p3y, baseAlpha * jitterAlpha * 0.2, 0.36],
      ];

      for (const [ax, ay, bx, by, alpha, lineWidth] of segments) {
        ctx.strokeStyle = rgba(inkHex, alpha);
        ctx.lineWidth = lineWidth;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      }
    }

    x += spacing * (0.65 + 0.85 * rng.next());
  }

  ctx.restore();
}

function drawSketchedPine(
  ctx: CanvasRenderingContext2D,
  x: number,
  baseY: number,
  h: number,
  inkHex: number,
  baseAlpha: number,
  breadthScale: number,
  detailLevel: number,
  rng: SeededRNG
): void {
  if (h <= 6) return;

  const lean = h * (rng.next() - 0.5) * 0.085;
  const breadth = h * (0.175 + rng.next() * 0.055) * breadthScale;
  const treeAlpha = baseAlpha * (0.8 + 0.2 * rng.next());

  ctx.save();
  ctx.translate(x, baseY);
  ctx.transform(1, 0, -lean / h, 1, 0, 0);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Tapered calligraphic trunk drawn in gentle wobbled segments
  const trunkSegments = detailLevel >= 2 ? 5 : 3;
  const trunkSway = (rng.next() - 0.5) * h * 0.032;
  let prevTrunkX = 0;
  let prevTrunkY = -h;
  for (let seg = 1; seg <= trunkSegments; seg += 1) {
    const t = seg / trunkSegments;
    const y = -h * (1.0 - t);
    const swayX = Math.sin(t * Math.PI) * trunkSway + (rng.next() - 0.5) * 0.45;
    const width = 0.42 + (detailLevel >= 2 ? 0.62 : 0.44) * t;
    const segAlpha = treeAlpha * (seg === trunkSegments ? 0.68 : 0.92);
    ctx.strokeStyle = rgba(inkHex, segAlpha);
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(prevTrunkX, prevTrunkY);
    ctx.lineTo(swayX, y);
    ctx.stroke();
    prevTrunkX = swayX;
    prevTrunkY = y;
  }

  // 2. Delicate feathery leader whiskers near the crown apex
  const crownFlicks = detailLevel >= 1 ? 4 : 2;
  for (let i = 0; i < crownFlicks; i += 1) {
    const side = i % 2 === 0 ? -1 : 1;
    const z = -h * (0.95 - i * 0.032);
    const reach = side * breadth * (0.14 + 0.09 * rng.next());
    const droop = h * (0.02 + 0.016 * rng.next());
    ctx.strokeStyle = rgba(inkHex, treeAlpha * 0.78);
    ctx.lineWidth = 0.46;
    ctx.beginPath();
    ctx.moveTo(0, z);
    ctx.quadraticCurveTo(reach * 0.55, z + droop * 1.15, reach, z + droop);
    ctx.stroke();
  }

  // 3. Sparse, wispy drooping hand-drawn boughs + feathery needle strokes
  const tierBase = detailLevel === 0 ? 7 : detailLevel === 1 ? 11 : 15;
  const tierCount = Math.max(
    6,
    Math.min(20, Math.trunc(tierBase * (0.75 + 0.45 * Math.min(1.0, h / 46.0))))
  );

  for (let i = 0; i < tierCount; i += 1) {
    const f = 0.11 + ((i + rng.next() * 0.65) / tierCount) * 0.77;
    const side = i % 2 === 0 ? -1 : 1;
    const envelope =
      0.16 + 0.88 * Math.pow(f, 0.78) * (1.0 - (0.14 * Math.max(0, f - 0.74)) / 0.26);
    const boughX = side * breadth * envelope * (0.74 + 0.42 * rng.next());
    const z = -h * (1.0 - f);
    const trunkX = Math.sin(f * Math.PI) * trunkSway;
    const droop = h * (0.032 + 0.036 * rng.next()) * (0.65 + 0.55 * f);
    const tipLift = droop * (0.18 + 0.16 * rng.next());

    const boughWidth = (0.48 + 0.34 * f) * (detailLevel >= 2 ? 1.0 : 0.88);
    const boughAlpha = treeAlpha * (0.74 + 0.24 * rng.next());
    ctx.strokeStyle = rgba(inkHex, boughAlpha);
    ctx.lineWidth = boughWidth;
    ctx.beginPath();
    ctx.moveTo(trunkX, z);
    ctx.quadraticCurveTo(
      trunkX + boughX * 0.56,
      z + droop * 0.96,
      trunkX + boughX,
      z + droop - tipLift
    );
    ctx.stroke();

    const needleCount = detailLevel === 0 ? 2 : detailLevel === 1 ? 3 : 4;
    for (let n = 0; n < needleCount; n += 1) {
      const u = 0.28 + ((n + 0.25 + rng.next() * 0.45) / needleCount) * 0.68;
      const bx = trunkX + boughX * u;
      const by = z + droop * (u * 0.86);
      const needleLen = Math.max(1.8, Math.abs(boughX) * (0.2 + 0.16 * rng.next()));
      const downSign = n % 3 === 0 && detailLevel >= 1 ? -0.35 : 1.0;
      const nx = bx + side * needleLen * (0.42 + 0.38 * rng.next());
      const ny = by + downSign * needleLen * (0.46 + 0.34 * rng.next());

      ctx.strokeStyle = rgba(inkHex, boughAlpha * (0.52 + 0.32 * rng.next()));
      ctx.lineWidth = 0.38 + 0.2 * rng.next();
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(nx, ny);
      ctx.stroke();
    }
  }

  ctx.restore();
}

function drawFarValleyLayer(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ForestPalette,
  rng: SeededRNG
): void {
  const ridge = (x: number) => valleyY(x, w, h, 0.515, 0.68, 0.35, 1.56, 1.15);

  drawSketchedContour(
    ctx,
    0,
    w,
    w,
    ridge,
    palette.inkHex,
    palette.farAlpha,
    0.6,
    0.84,
    0.42,
    null,
    rng
  );

  drawSlopeHatching(
    ctx,
    w * 0.03,
    w * 0.37,
    ridge,
    palette.inkHex,
    palette.farHatchAlpha,
    1,
    4.0,
    8.5,
    8.5,
    rng
  );
  drawSlopeHatching(
    ctx,
    w * 0.63,
    w * 0.97,
    ridge,
    palette.inkHex,
    palette.farHatchAlpha,
    -1,
    4.0,
    8.5,
    8.5,
    rng
  );

  const farAnchors: ReadonlyArray<[number, number]> = [
    [0.065, 0.2],
    [0.112, 0.22],
    [0.168, 0.18],
    [0.232, 0.16],
    [0.295, 0.13],
    [0.352, 0.11],
    [0.648, 0.11],
    [0.706, 0.135],
    [0.768, 0.165],
    [0.832, 0.185],
    [0.888, 0.215],
    [0.935, 0.2],
  ];
  for (const [anchorU, hFrac] of farAnchors) {
    const px = (anchorU + (rng.next() - 0.5) * 0.018) * w;
    const treeH = h * hFrac * (0.82 + 0.34 * rng.next());
    drawSketchedPine(
      ctx,
      px,
      ridge(px) + 1.5,
      treeH,
      palette.inkHex,
      palette.farAlpha * 1.05,
      0.92,
      0,
      rng
    );
  }
}

function drawMidValleyLayer(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ForestPalette,
  rng: SeededRNG
): void {
  const ridge = (x: number) => valleyY(x, w, h, 0.488, 0.78, 0.41, 1.48, 4.45);

  drawSketchedContour(
    ctx,
    0,
    w,
    w,
    ridge,
    palette.inkHex,
    palette.midAlpha,
    0.7,
    1.06,
    0.32,
    null,
    rng
  );

  drawSlopeHatching(
    ctx,
    w * 0.02,
    w * 0.4,
    ridge,
    palette.inkHex,
    palette.midHatchAlpha,
    1,
    5.5,
    12.5,
    7.2,
    rng
  );
  drawSlopeHatching(
    ctx,
    w * 0.6,
    w * 0.98,
    ridge,
    palette.inkHex,
    palette.midHatchAlpha,
    -1,
    5.5,
    12.5,
    7.2,
    rng
  );

  const midAnchors: ReadonlyArray<[number, number]> = [
    [0.05, 0.42],
    [0.098, 0.38],
    [0.145, 0.34],
    [0.198, 0.29],
    [0.252, 0.24],
    [0.308, 0.19],
    [0.365, 0.14],
    [0.635, 0.145],
    [0.692, 0.195],
    [0.748, 0.245],
    [0.802, 0.295],
    [0.855, 0.345],
    [0.902, 0.385],
    [0.95, 0.42],
  ];
  for (const [anchorU, hFrac] of midAnchors) {
    const px = (anchorU + (rng.next() - 0.5) * 0.016) * w;
    const treeH = h * hFrac * (0.84 + 0.3 * rng.next());
    drawSketchedPine(
      ctx,
      px,
      ridge(px) + 2.0,
      treeH,
      palette.inkHex,
      palette.midAlpha * 1.06,
      0.96,
      1,
      rng
    );
  }
}

function drawNearFlankLayer(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ForestPalette,
  rng: SeededRNG
): void {
  const leftShoulder = (x: number) => {
    const u = x / Math.max(w, 1);
    const t = Math.max(0, Math.min(1, (0.35 - u) / 0.35));
    const wave = 0.015 * Math.sin(16.0 * u + 2.1) + 0.006 * Math.sin(37.0 * u + 0.7);
    return h * (0.89 - 0.33 * Math.pow(t, 1.45) - wave);
  };

  const rightShoulder = (x: number) => {
    const u = x / Math.max(w, 1);
    const t = Math.max(0, Math.min(1, (u - 0.65) / 0.35));
    const wave = 0.015 * Math.sin(16.0 * u + 5.2) + 0.006 * Math.sin(37.0 * u + 3.4);
    return h * (0.89 - 0.34 * Math.pow(t, 1.45) - wave);
  };

  drawSketchedContour(
    ctx,
    0,
    w * 0.35,
    w,
    leftShoulder,
    palette.inkHex,
    palette.nearAlpha,
    0.76,
    1.15,
    0.0,
    { fadeStart: w * 0.24, fadeEnd: w * 0.35 },
    rng
  );
  drawSketchedContour(
    ctx,
    w * 0.65,
    w,
    w,
    rightShoulder,
    palette.inkHex,
    palette.nearAlpha,
    0.76,
    1.15,
    0.0,
    { fadeStart: w * 0.76, fadeEnd: w * 0.65 },
    rng
  );

  drawSlopeHatching(
    ctx,
    w * 0.02,
    w * 0.27,
    leftShoulder,
    palette.inkHex,
    palette.nearHatchAlpha,
    1,
    5.0,
    11.5,
    7.8,
    rng
  );
  drawSlopeHatching(
    ctx,
    w * 0.73,
    w * 0.98,
    rightShoulder,
    palette.inkHex,
    palette.nearHatchAlpha,
    -1,
    5.0,
    11.5,
    7.8,
    rng
  );

  const leftPines: ReadonlyArray<[number, number]> = [
    [0.074, 0.64],
    [0.128, 0.54],
    [0.186, 0.42],
    [0.248, 0.3],
  ];
  for (const [specU, hFrac] of leftPines) {
    const px = (specU + (rng.next() - 0.5) * 0.012) * w;
    const treeH = h * hFrac * (0.92 + 0.14 * rng.next());
    drawSketchedPine(
      ctx,
      px,
      leftShoulder(px) + 2.5,
      treeH,
      palette.inkHex,
      palette.nearAlpha,
      0.88,
      2,
      rng
    );
  }

  const rightPines: ReadonlyArray<[number, number]> = [
    [0.752, 0.3],
    [0.814, 0.43],
    [0.872, 0.55],
    [0.926, 0.65],
  ];
  for (const [specU, hFrac] of rightPines) {
    const px = (specU + (rng.next() - 0.5) * 0.012) * w;
    const treeH = h * hFrac * (0.92 + 0.14 * rng.next());
    drawSketchedPine(
      ctx,
      px,
      rightShoulder(px) + 2.5,
      treeH,
      palette.inkHex,
      palette.nearAlpha,
      0.88,
      2,
      rng
    );
  }
}

function drawDriftingLeaf(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ForestPalette
): void {
  const leafCenterX = w * 0.5;
  const leafCenterY = h * 0.36;
  const s = 12.0 / 28.5;

  ctx.save();
  ctx.translate(leafCenterX, leafCenterY);
  ctx.rotate((-11.5 * Math.PI) / 180.0);
  ctx.scale(s, s);
  ctx.translate(-14.5, 0.4);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Two whisper-fine breeze filaments trailing quietly behind
  ctx.strokeStyle = rgba(0xd99240, palette.breezeAlpha);
  ctx.lineWidth = 0.55 / s;
  ctx.beginPath();
  ctx.moveTo(-20.5, 1.5);
  ctx.bezierCurveTo(-15.5, -1.4, -10.5, 3.3, -5.2, 1.9);
  ctx.stroke();

  ctx.strokeStyle = rgba(palette.inkHex, palette.breezeAlpha * 0.78);
  ctx.lineWidth = 0.45 / s;
  ctx.beginPath();
  ctx.moveTo(-15.5, 6.0);
  ctx.quadraticCurveTo(-10.8, 4.3, -6.2, 5.3);
  ctx.stroke();

  // Delicate petiole stem
  ctx.strokeStyle = rgba(palette.leafContourHex, palette.leafContourAlpha);
  ctx.lineWidth = 0.65 / s;
  ctx.beginPath();
  ctx.moveTo(1.0, 3.5);
  ctx.quadraticCurveTo(-1.3, 4.9, -3.2, 4.6);
  ctx.stroke();

  const traceBlade = () => {
    ctx.beginPath();
    ctx.moveTo(1.0, 3.5);
    ctx.bezierCurveTo(5.8, -6.8, 18.2, -10.2, 29.5, -2.5);
    ctx.bezierCurveTo(22.8, 7.4, 11.0, 10.2, 1.0, 3.5);
    ctx.closePath();
  };

  // Subtle warm amber watercolor wash (#D99240 @ 0.55)
  ctx.save();
  traceBlade();
  ctx.clip();
  const watercolor = ctx.createLinearGradient(1, 6, 29, -4);
  watercolor.addColorStop(0.0, rgba(0xe6a34c, 0.46));
  watercolor.addColorStop(0.54, rgba(0xd99240, 0.55));
  watercolor.addColorStop(1.0, rgba(0xbc7b35, 0.44));
  ctx.fillStyle = watercolor;
  ctx.fillRect(-2, -14, 36, 28);
  ctx.restore();

  // Fine ink contour
  ctx.strokeStyle = rgba(palette.leafContourHex, palette.leafContourAlpha);
  ctx.lineWidth = 0.65 / s;
  traceBlade();
  ctx.stroke();

  // Delicate central midrib vein + two fine lateral ticks
  ctx.strokeStyle = rgba(palette.leafContourHex, palette.leafVeinAlpha);
  ctx.lineWidth = 0.48 / s;
  ctx.beginPath();
  ctx.moveTo(2.4, 3.2);
  ctx.quadraticCurveTo(14.8, 1.2, 27.0, -2.0);
  ctx.stroke();

  ctx.lineWidth = 0.38 / s;
  ctx.beginPath();
  ctx.moveTo(10.5, 1.6);
  ctx.lineTo(14.2, -2.2);
  ctx.moveTo(16.4, 0.6);
  ctx.lineTo(19.6, 3.1);
  ctx.stroke();

  ctx.restore();
}

function applyFourEdgeFeatherMask(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): void {
  const sideWidth = w * 0.12;
  const topHeight = h * 0.14;
  const bottomHeight = h * 0.24;

  const makeFeatherGradient = (x0: number, y0: number, x1: number, y1: number) => {
    const grad = ctx.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0.0, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(0.24, 'rgba(0, 0, 0, 0.74)');
    grad.addColorStop(0.58, 'rgba(0, 0, 0, 0.28)');
    grad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
    return grad;
  };

  // Left 12% horizontal feather
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = makeFeatherGradient(0, 0, sideWidth, 0);
  ctx.fillRect(0, 0, sideWidth + 1, h);
  ctx.restore();

  // Right 12% horizontal feather
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = makeFeatherGradient(w, 0, w - sideWidth, 0);
  ctx.fillRect(w - sideWidth - 1, 0, sideWidth + 1, h);
  ctx.restore();

  // Top 14% vertical dissolve
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = makeFeatherGradient(0, 0, 0, topHeight);
  ctx.fillRect(0, 0, w, topHeight + 1);
  ctx.restore();

  // Bottom 24% vertical dissolve
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = makeFeatherGradient(0, h, 0, h - bottomHeight);
  ctx.fillRect(0, h - bottomHeight - 1, w, bottomHeight + 1);
  ctx.restore();
}

function renderOffscreenForest(
  pixelWidth: number,
  pixelHeight: number,
  logicalWidth: number,
  logicalHeight: number,
  isDark: boolean
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;

  const offscreen = document.createElement('canvas');
  offscreen.width = pixelWidth;
  offscreen.height = pixelHeight;

  const ctx = offscreen.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, pixelWidth, pixelHeight);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.scale(pixelWidth / logicalWidth, pixelHeight / logicalHeight);

  const palette = createPalette(isDark);
  const rng = new SeededRNG(FOREST_SEED);

  drawFarValleyLayer(ctx, logicalWidth, logicalHeight, palette, rng);
  drawMidValleyLayer(ctx, logicalWidth, logicalHeight, palette, rng);
  drawNearFlankLayer(ctx, logicalWidth, logicalHeight, palette, rng);
  drawDriftingLeaf(ctx, logicalWidth, logicalHeight, palette);
  applyFourEdgeFeatherMask(ctx, logicalWidth, logicalHeight);

  return offscreen;
}

function getCachedForestCanvas(
  width: number,
  height: number,
  dpr: number,
  isDark: boolean
): HTMLCanvasElement | null {
  const clampedScale = Math.max(1, dpr);
  const rawW = Math.max(1, Math.round(width * clampedScale));
  const rawH = Math.max(1, Math.round(height * clampedScale));
  const qW = Math.max(
    CACHE_PIXEL_QUANTUM,
    Math.floor((rawW + CACHE_PIXEL_QUANTUM / 2) / CACHE_PIXEL_QUANTUM) *
      CACHE_PIXEL_QUANTUM
  );
  const qH = Math.max(
    CACHE_PIXEL_QUANTUM,
    Math.floor((rawH + CACHE_PIXEL_QUANTUM / 2) / CACHE_PIXEL_QUANTUM) *
      CACHE_PIXEL_QUANTUM
  );

  const key = `${qW}x${qH}:${isDark ? 'd' : 'l'}`;
  const cached = renderCache.get(key);
  if (cached) return cached;

  const rendered = renderOffscreenForest(
    qW,
    qH,
    qW / clampedScale,
    qH / clampedScale,
    isDark
  );
  if (!rendered) return null;

  if (renderCacheOrder.length >= CACHE_MAX_ENTRIES) {
    const evicted = renderCacheOrder.shift();
    if (evicted !== undefined) {
      renderCache.delete(evicted);
    }
  }
  renderCache.set(key, rendered);
  renderCacheOrder.push(key);
  return rendered;
}

function detectIsDarkMode(): boolean {
  if (typeof document !== 'undefined') {
    const mode = document.documentElement.getAttribute('data-color-mode');
    if (mode === 'dark') return true;
    if (mode === 'light') return false;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

export interface HushwoodForestBackdropProps {
  className?: string;
}

export const HushwoodForestBackdrop: React.FC<HushwoodForestBackdropProps> = ({
  className,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [isDark, setIsDark] = useState<boolean>(detectIsDarkMode);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncColorScheme = () => setIsDark(detectIsDarkMode());
    syncColorScheme();

    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(syncColorScheme)
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-color-mode'],
    });

    const mql =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    mql?.addEventListener?.('change', syncColorScheme);

    return () => {
      observer?.disconnect();
      mql?.removeEventListener?.('change', syncColorScheme);
    };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const updateSize = () => {
      const rect = container.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      if (nextW > 1 && nextH > 1) {
        setSize((prev) =>
          prev.width === nextW && prev.height === nextH
            ? prev
            : { width: nextW, height: nextH }
        );
      }
    };

    updateSize();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(container);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || size.width <= 1 || size.height <= 1) return;

    const dpr =
      typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
    const offscreen = getCachedForestCanvas(size.width, size.height, dpr, isDark);
    if (!offscreen) return;

    const targetW = Math.max(1, Math.round(size.width * dpr));
    const targetH = Math.max(1, Math.round(size.height * dpr));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, targetW, targetH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(offscreen, 0, 0, targetW, targetH);
  }, [size.width, size.height, isDark]);

  return (
    <div
      ref={containerRef}
      className={`beread-hushwood-forest${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="beread-hushwood-forest-canvas" />
    </div>
  );
};
