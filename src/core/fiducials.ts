// Corner fiducial markers + perspective rectification.
//
// Every rendered page carries four 7x7 concentric-square targets (1:1:3:1:1
// dark:light:dark:light:dark ratio, the same geometry as QR finder patterns)
// centered 8.5mm from each page corner. They are 7.0mm wide - roughly 2x to
// 5x larger than any QR tile's finder pattern - so the detector can cleanly
// separate page corners from QR tiles even on densely packed archival pages.
//
// A small orientation square sits directly below the top-left fiducial at
// (8.5mm, 15.0mm), allowing the rectifier to automatically detect and undo
// 90/180/270-degree rotations in addition to arbitrary perspective skew.

import { unitSquareToQuad, type Point, type Quad } from "./homography";
import type { PageSizeMm } from "./types";
import type { Canvas2DLike } from "./render";

/** Center distance of each corner fiducial from the nearest page edges (mm). */
export const FIDUCIAL_INSET_MM = 8.5;
/** Outer width & height of each 7x7 corner fiducial target (mm). */
export const FIDUCIAL_SIZE_MM = 7.0;
/** Center Y offset of the top-left orientation dot below the top edge (mm). */
export const ORIENTATION_DOT_Y_MM = 15.0;
/** Width & height of the top-left orientation dot (mm). */
export const ORIENTATION_DOT_SIZE_MM = 2.4;

function mmToPx(mm: number, dpi: number): number {
  return Math.round((mm * dpi) / 25.4);
}

/** Draws a single 7x7 concentric 1:1:3:1:1 square centered at (cx, cy). */
function drawConcentricTarget(ctx: Canvas2DLike, cx: number, cy: number, sizePx: number): void {
  const unit = sizePx / 7;
  const x0 = cx - sizePx / 2;
  const y0 = cy - sizePx / 2;

  // Quiet zone + outer black 7x7
  ctx.fillStyle = "#000000";
  ctx.fillRect(x0, y0, sizePx, sizePx);

  // Inner white 5x5
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(x0 + unit, y0 + unit, unit * 5, unit * 5);

  // Center black 3x3
  ctx.fillStyle = "#000000";
  ctx.fillRect(x0 + unit * 2, y0 + unit * 2, unit * 3, unit * 3);
}

/** Draws all four corner fiducials plus the top-left orientation dot. */
export function drawFiducials(ctx: Canvas2DLike, page: PageSizeMm, dpi: number): void {
  const pageW = mmToPx(page.widthMm, dpi);
  const pageH = mmToPx(page.heightMm, dpi);
  const insetPx = mmToPx(FIDUCIAL_INSET_MM, dpi);
  const sizePx = Math.max(14, mmToPx(FIDUCIAL_SIZE_MM, dpi));

  const corners: [number, number][] = [
    [insetPx, insetPx],
    [pageW - insetPx, insetPx],
    [pageW - insetPx, pageH - insetPx],
    [insetPx, pageH - insetPx],
  ];

  for (const [cx, cy] of corners) {
    drawConcentricTarget(ctx, cx, cy, sizePx);
  }

  // Orientation dot directly below top-left fiducial
  const dotSize = Math.max(5, mmToPx(ORIENTATION_DOT_SIZE_MM, dpi));
  const dotCx = insetPx;
  const dotCy = mmToPx(ORIENTATION_DOT_Y_MM, dpi);
  ctx.fillStyle = "#000000";
  ctx.fillRect(dotCx - dotSize / 2, dotCy - dotSize / 2, dotSize, dotSize);
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

interface Candidate {
  x: number;
  y: number;
  size: number;
  hits: number;
}

/** Downsamples RGBA to grayscale (0..255) with max dimension <= maxDim. */
function downsampleGray(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxDim = 1000,
): { gray: Uint8Array; w: number; h: number; scale: number } {
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const gray = new Uint8Array(w * h);

  for (let y = 0; y < h; y++) {
    const sy = Math.min(height - 1, Math.floor(y / scale));
    const rowOff = sy * width;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(width - 1, Math.floor(x / scale));
      const idx = (rowOff + sx) * 4;
      gray[y * w + x] = (rgba[idx] * 77 + rgba[idx + 1] * 150 + rgba[idx + 2] * 29) >> 8;
    }
  }
  return { gray, w, h, scale };
}

/** Local adaptive binarization via an integral image (handles uneven lighting/shadows). */
function adaptiveBinarize(gray: Uint8Array, w: number, h: number): Uint8Array {
  const integral = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += gray[y * w + x];
      integral[(y + 1) * (w + 1) + (x + 1)] = integral[y * (w + 1) + (x + 1)] + rowSum;
    }
  }

  const radius = Math.max(12, Math.round(Math.min(w, h) * 0.04));
  const binary = new Uint8Array(w * h); // 1 = dark, 0 = light

  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      const count = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * (w + 1) + (x1 + 1)] -
        integral[y0 * (w + 1) + (x1 + 1)] -
        integral[(y1 + 1) * (w + 1) + x0] +
        integral[y0 * (w + 1) + x0];
      const mean = sum / count;
      // Pixel is dark if noticeably darker than local neighborhood (and not bright white)
      const v = gray[y * w + x];
      binary[y * w + x] = v < mean - 12 && v < 210 ? 1 : 0;
    }
  }
  return binary;
}

function isFinderRatio(r0: number, r1: number, r2: number, r3: number, r4: number): boolean {
  const total = r0 + r1 + r2 + r3 + r4;
  if (total < 14) return false;
  const u = total / 7;
  const maxVar = u * 0.6;
  return (
    Math.abs(r0 - u) <= maxVar &&
    Math.abs(r1 - u) <= maxVar &&
    Math.abs(r2 - 3 * u) <= maxVar * 2.2 &&
    Math.abs(r3 - u) <= maxVar &&
    Math.abs(r4 - u) <= maxVar
  );
}

/** Checks for a vertical 1:1:3:1:1 run centered around (cx, startY). */
function crossCheckVertical(
  binary: Uint8Array,
  w: number,
  h: number,
  cx: number,
  startY: number,
  expectedTotal: number,
): { cy: number; total: number } | null {
  if (cx < 0 || cx >= w || startY < 0 || startY >= h || binary[startY * w + cx] !== 1) return null;

  // Walk up from center black bar
  let y = startY;
  let r2Up = 0;
  while (y >= 0 && binary[y * w + cx] === 1) { r2Up++; y--; }
  let r1 = 0;
  while (y >= 0 && binary[y * w + cx] === 0) { r1++; y--; }
  let r0 = 0;
  while (y >= 0 && binary[y * w + cx] === 1) { r0++; y--; }
  if (r0 === 0 || r1 === 0) return null;

  // Walk down from center black bar
  y = startY + 1;
  let r2Down = 0;
  while (y < h && binary[y * w + cx] === 1) { r2Down++; y++; }
  let r3 = 0;
  while (y < h && binary[y * w + cx] === 0) { r3++; y++; }
  let r4 = 0;
  while (y < h && binary[y * w + cx] === 1) { r4++; y++; }
  if (r3 === 0 || r4 === 0) return null;

  const r2 = r2Up + r2Down;
  const total = r0 + r1 + r2 + r3 + r4;
  if (Math.abs(total - expectedTotal) > expectedTotal * 0.45) return null;
  if (!isFinderRatio(r0, r1, r2, r3, r4)) return null;

  const cy = y - r4 - r3 - r2 / 2;
  return { cy, total };
}

function quadArea(pts: Point[]): number {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Orders 4 points clockwise around their centroid. */
function orderClockwise(pts: Point[]): Point[] {
  const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4;
  const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;
  return [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
}

function isStrictlyConvex(ordered: Point[]): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = ordered[i];
    const b = ordered[(i + 1) % 4];
    const c = ordered[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-3) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Samples average grayscale brightness (0..255) in a small 3x3 neighborhood at (x, y). */
function sampleGray(rgba: Uint8ClampedArray, width: number, height: number, x: number, y: number): number {
  const ix = Math.round(x);
  const iy = Math.round(y);
  let sum = 0;
  let n = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const px = ix + dx;
      const py = iy + dy;
      if (px < 0 || px >= width || py < 0 || py >= height) continue;
      const idx = (py * width + px) * 4;
      sum += (rgba[idx] * 77 + rgba[idx + 1] * 150 + rgba[idx + 2] * 29) >> 8;
      n++;
    }
  }
  return n > 0 ? sum / n : 255;
}

/**
 * Picks which of the 4 clockwise corners is Top-Left by checking the
 * orientation dot position directly below each candidate top-left corner.
 */
function orientQuad(ordered: Point[], rgba: Uint8ClampedArray, width: number, height: number): Quad {
  // Normalized vertical offset from top-left fiducial center (8.5mm) to dot center (15.0mm)
  // over a typical page span (~262mm - 280mm) is roughly 0.024 of the fiducial-box height.
  const dotV = (ORIENTATION_DOT_Y_MM - FIDUCIAL_INSET_MM) / 268;

  let bestRot = 0;
  let bestScore = -Infinity;

  for (let rot = 0; rot < 4; rot++) {
    const candidate: Quad = {
      topLeft: ordered[rot],
      topRight: ordered[(rot + 1) % 4],
      bottomRight: ordered[(rot + 2) % 4],
      bottomLeft: ordered[(rot + 3) % 4],
    };
    try {
      const h = unitSquareToQuad(candidate);
      const pDot = h.map(0, dotV);
      const pOther1 = h.map(1, dotV);
      const pOther2 = h.map(0, 1 - dotV);
      const pOther3 = h.map(1, 1 - dotV);

      const dotLum = sampleGray(rgba, width, height, pDot.x, pDot.y);
      const othersAvg =
        (sampleGray(rgba, width, height, pOther1.x, pOther1.y) +
          sampleGray(rgba, width, height, pOther2.x, pOther2.y) +
          sampleGray(rgba, width, height, pOther3.x, pOther3.y)) /
        3;

      const score = othersAvg - dotLum;
      if (score > bestScore) {
        bestScore = score;
        bestRot = rot;
      }
    } catch {
      continue;
    }
  }

  // If the orientation dot contrast is strong (> 35 gray levels), trust it;
  // otherwise fall back to the corner closest to the image's top-left (0, 0).
  if (bestScore > 35) {
    return {
      topLeft: ordered[bestRot],
      topRight: ordered[(bestRot + 1) % 4],
      bottomRight: ordered[(bestRot + 2) % 4],
      bottomLeft: ordered[(bestRot + 3) % 4],
    };
  }

  let tlIdx = 0;
  let minDist = Infinity;
  for (let i = 0; i < 4; i++) {
    const d = ordered[i].x + ordered[i].y;
    if (d < minDist) {
      minDist = d;
      tlIdx = i;
    }
  }
  return {
    topLeft: ordered[tlIdx],
    topRight: ordered[(tlIdx + 1) % 4],
    bottomRight: ordered[(tlIdx + 2) % 4],
    bottomLeft: ordered[(tlIdx + 3) % 4],
  };
}

/**
 * Detects the 4 corner fiducial centers in an image.
 * Returns null if fewer than 4 valid page fiducials are found (e.g. legacy
 * pages without fiducials, or close-up photos that crop out corners).
 */
export function findFiducials(rgba: Uint8ClampedArray, width: number, height: number): Quad | null {
  if (width < 200 || height < 200) return null;

  const { gray, w, h, scale } = downsampleGray(rgba, width, height, 1000);
  const binary = adaptiveBinarize(gray, w, h);

  const candidates: Candidate[] = [];
  const stepY = h > 500 ? 2 : 1;

  for (let y = 0; y < h; y += stepY) {
    const runs: number[] = [0, 0, 0, 0, 0];
    let state = 0; // 0:B, 1:W, 2:B, 3:W, 4:B

    for (let x = 0; x < w; x++) {
      const dark = binary[y * w + x] === 1;
      if (dark) {
        if (state % 2 === 1) state++;
        runs[state]++;
      } else {
        if (state % 2 === 0) {
          if (state === 4) {
            if (isFinderRatio(runs[0], runs[1], runs[2], runs[3], runs[4])) {
              const totalX = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
              const cx = x - runs[4] - runs[3] - runs[2] / 2;
              const vCheck = crossCheckVertical(binary, w, h, Math.round(cx), y, totalX);
              if (vCheck) {
                const size = (totalX + vCheck.total) / 2;
                let merged = false;
                for (const c of candidates) {
                  if (Math.hypot(c.x - cx, c.y - vCheck.cy) < Math.max(c.size, size) * 0.6) {
                    const n = c.hits + 1;
                    c.x = (c.x * c.hits + cx) / n;
                    c.y = (c.y * c.hits + vCheck.cy) / n;
                    c.size = (c.size * c.hits + size) / n;
                    c.hits = n;
                    merged = true;
                    break;
                  }
                }
                if (!merged) {
                  candidates.push({ x: cx, y: vCheck.cy, size, hits: 1 });
                }
              }
            }
            // Shift pattern left by 2 runs
            runs[0] = runs[2];
            runs[1] = runs[3];
            runs[2] = runs[4];
            runs[3] = 1;
            runs[4] = 0;
            state = 3;
          } else {
            state++;
            runs[state]++;
          }
        } else {
          runs[state]++;
        }
      }
    }
  }

  // Filter out weak single-hit noise and keep candidates near the largest target size
  // (page fiducials are 7mm, ~2x-5x larger than any QR tile's finder patterns).
  const strong = candidates.filter((c) => c.hits >= 2);
  if (strong.length < 4) return null;

  strong.sort((a, b) => b.size - a.size);
  const maxSize = strong[0].size;
  const top = strong.filter((c) => c.size >= maxSize * 0.5).slice(0, 12);
  if (top.length < 4) return null;

  // Pick the 4 candidates forming the largest convex quad whose fiducial-size-to-span
  // ratio matches our 7mm page fiducials (rejects legacy pages whose only finders are QR tiles).
  let bestQuad: Point[] | null = null;
  let bestArea = 0;
  const imgArea = w * h;

  for (let i = 0; i < top.length; i++) {
    for (let j = i + 1; j < top.length; j++) {
      for (let k = j + 1; k < top.length; k++) {
        for (let l = k + 1; l < top.length; l++) {
          const group = [top[i], top[j], top[k], top[l]];
          const ordered = orderClockwise(group);
          if (!isStrictlyConvex(ordered)) continue;

          const area = quadArea(ordered);
          if (area < imgArea * 0.12 || area <= bestArea) continue;

          // Physical ratio check: 7mm fiducial / ~195mm short-edge span ≈ 0.036.
          // QR tile finders are <= 3.6mm (ratio <= 0.019), so 0.024..0.058 cleanly separates them.
          const edges = [
            dist(ordered[0], ordered[1]),
            dist(ordered[1], ordered[2]),
            dist(ordered[2], ordered[3]),
            dist(ordered[3], ordered[0]),
          ];
          const shortSpan = Math.min((edges[0] + edges[2]) / 2, (edges[1] + edges[3]) / 2);
          const avgSize = (group[0].size + group[1].size + group[2].size + group[3].size) / 4;
          const ratio = avgSize / shortSpan;
          if (ratio < 0.024 || ratio > 0.058) continue;

          bestArea = area;
          bestQuad = ordered;
        }
      }
    }
  }

  if (!bestQuad) return null;

  // Scale back to full-resolution coordinates
  const fullPts = bestQuad.map((p) => ({ x: p.x / scale, y: p.y / scale }));
  return orientQuad(fullPts, rgba, width, height);
}

// ---------------------------------------------------------------------------
// Perspective Warp (Rectification)
// ---------------------------------------------------------------------------

export interface RectifiedImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  quad: Quad;
}

/**
 * Warps a skewed/rotated photo back into a flat, upright page image using
 * the 4 detected corner fiducials and bilinear interpolation.
 */
export function rectifyPage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  quad: Quad,
  page: PageSizeMm,
  maxWidthPx = 2400,
): RectifiedImage {
  const spanWidthMm = page.widthMm - 2 * FIDUCIAL_INSET_MM;
  const spanHeightMm = page.heightMm - 2 * FIDUCIAL_INSET_MM;

  // Match output resolution to the captured photo's actual pixel density along the page
  const avgHorizPx = (dist(quad.topLeft, quad.topRight) + dist(quad.bottomLeft, quad.bottomRight)) / 2;
  const estPxPerMm = avgHorizPx / spanWidthMm;
  const outWidth = Math.max(600, Math.min(maxWidthPx, Math.round(page.widthMm * estPxPerMm)));
  const outHeight = Math.round(outWidth * (page.heightMm / page.widthMm));

  const homography = unitSquareToQuad(quad);
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);

  for (let oy = 0; oy < outHeight; oy++) {
    const yMm = ((oy + 0.5) / outHeight) * page.heightMm;
    const v = (yMm - FIDUCIAL_INSET_MM) / spanHeightMm;
    for (let ox = 0; ox < outWidth; ox++) {
      const xMm = ((ox + 0.5) / outWidth) * page.widthMm;
      const u = (xMm - FIDUCIAL_INSET_MM) / spanWidthMm;
      const src = homography.map(u, v);

      const outIdx = (oy * outWidth + ox) * 4;
      const x0 = Math.floor(src.x);
      const y0 = Math.floor(src.y);

      if (x0 < 0 || y0 < 0 || x0 + 1 >= width || y0 + 1 >= height) {
        // Fill out-of-bounds margin pixels with white
        out[outIdx] = 255;
        out[outIdx + 1] = 255;
        out[outIdx + 2] = 255;
        out[outIdx + 3] = 255;
        continue;
      }

      const fx = src.x - x0;
      const fy = src.y - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * width + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + width * 4;
      const i11 = i01 + 4;

      out[outIdx] = Math.round(rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11);
      out[outIdx + 1] = Math.round(rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11);
      out[outIdx + 2] = Math.round(rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11);
      out[outIdx + 3] = 255;
    }
  }

  return { data: out, width: outWidth, height: outHeight, quad };
}
