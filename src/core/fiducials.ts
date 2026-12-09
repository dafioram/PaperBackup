// Corner fiducial markers, perspective rectification, and blob-based
// QR region detection (for photos with desk margins, clipped corners,
// or close-up/medium-zoom live camera frames).
//
// Every rendered page carries four 7x7 concentric-square targets (1:1:3:1:1
// dark:light:dark:light:dark ratio) centered 13.5mm from each page edge
// (outer edge 10.0mm from paper edge, safely inside printer unprintable
// margins). A small orientation square sits to the right of the top-left
// fiducial at (20.5mm, 13.5mm) to auto-detect 90/180/270-degree rotations.

import { unitSquareToQuad, type Point, type Quad } from "./homography";
import type { PageSizeMm } from "./types";
import type { Canvas2DLike } from "./render";

/** Center distance of each corner fiducial from the nearest page edges (mm). */
export const FIDUCIAL_INSET_MM = 13.5;
/** Outer width & height of each 7x7 corner fiducial target (mm). */
export const FIDUCIAL_SIZE_MM = 7.0;
/** Center X offset of the top-left orientation dot from the left edge (mm). */
export const ORIENTATION_DOT_X_MM = 20.5;
/** Width & height of the top-left orientation dot (mm). */
export const ORIENTATION_DOT_SIZE_MM = 2.4;

function mmToPx(mm: number, dpi: number): number {
  return Math.round((mm * dpi) / 25.4);
}

function drawConcentricTarget(ctx: Canvas2DLike, cx: number, cy: number, sizePx: number): void {
  const unit = sizePx / 7;
  const x0 = cx - sizePx / 2;
  const y0 = cy - sizePx / 2;

  ctx.fillStyle = "#000000";
  ctx.fillRect(x0, y0, sizePx, sizePx);

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(x0 + unit, y0 + unit, unit * 5, unit * 5);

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

  // Orientation dot directly to the right of the top-left fiducial
  const dotSize = Math.max(5, mmToPx(ORIENTATION_DOT_SIZE_MM, dpi));
  const dotCx = mmToPx(ORIENTATION_DOT_X_MM, dpi);
  const dotCy = insetPx;
  ctx.fillStyle = "#000000";
  ctx.fillRect(dotCx - dotSize / 2, dotCy - dotSize / 2, dotSize, dotSize);
}

// ---------------------------------------------------------------------------
// Shared grayscale + adaptive binarization helpers
// ---------------------------------------------------------------------------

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
  const binary = new Uint8Array(w * h);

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
      const v = gray[y * w + x];
      binary[y * w + x] = v < mean - 12 && v < 210 ? 1 : 0;
    }
  }
  return binary;
}

// ---------------------------------------------------------------------------
// Blob-based QR region detector (works without fiducials, at any zoom/margin)
// ---------------------------------------------------------------------------

export interface QrRegionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function findDenseSquareBlobs(
  binary: Uint8Array,
  w: number,
  h: number,
  r: number,
  minDensity: number,
): QrRegionBox[] {
  const integral = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += binary[y * w + x];
      integral[(y + 1) * (w + 1) + (x + 1)] = integral[y * (w + 1) + (x + 1)] + rowSum;
    }
  }

  const dense = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * (w + 1) + (x1 + 1)] -
        integral[y0 * (w + 1) + (x1 + 1)] -
        integral[(y1 + 1) * (w + 1) + x0] +
        integral[y0 * (w + 1) + x0];
      if (sum >= area * minDensity) dense[y * w + x] = 1;
    }
  }

  const visited = new Uint8Array(w * h);
  const queueX = new Int32Array(w * h);
  const queueY = new Int32Array(w * h);
  const minDim = Math.max(16, Math.round(Math.min(w, h) * 0.045));
  const maxDim = Math.round(Math.max(w, h) * 0.92);
  const boxes: QrRegionBox[] = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const startIdx = y * w + x;
      if (dense[startIdx] !== 1 || visited[startIdx]) continue;

      let head = 0;
      let tail = 0;
      visited[startIdx] = 1;
      queueX[tail] = x;
      queueY[tail] = y;
      tail++;

      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let count = 0;

      while (head < tail) {
        const cx = queueX[head];
        const cy = queueY[head];
        head++;
        count++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        if (cx + 1 < w) {
          const ni = cy * w + (cx + 1);
          if (dense[ni] === 1 && !visited[ni]) { visited[ni] = 1; queueX[tail] = cx + 1; queueY[tail] = cy; tail++; }
        }
        if (cx - 1 >= 0) {
          const ni = cy * w + (cx - 1);
          if (dense[ni] === 1 && !visited[ni]) { visited[ni] = 1; queueX[tail] = cx - 1; queueY[tail] = cy; tail++; }
        }
        if (cy + 1 < h) {
          const ni = (cy + 1) * w + cx;
          if (dense[ni] === 1 && !visited[ni]) { visited[ni] = 1; queueX[tail] = cx; queueY[tail] = cy + 1; tail++; }
        }
        if (cy - 1 >= 0) {
          const ni = (cy - 1) * w + cx;
          if (dense[ni] === 1 && !visited[ni]) { visited[ni] = 1; queueX[tail] = cx; queueY[tail] = cy - 1; tail++; }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (bw < minDim || bh < minDim || bw > maxDim || bh > maxDim) continue;
      const aspect = bw / bh;
      const fill = count / (bw * bh);
      if (aspect >= 0.62 && aspect <= 1.62 && fill >= 0.4) {
        boxes.push({ x: minX, y: minY, width: bw, height: bh });
      }
    }
  }
  return boxes;
}

function boxIoU(a: QrRegionBox, b: QrRegionBox): number {
  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(a.x + a.width, b.x + b.width);
  const iy1 = Math.min(a.y + a.height, b.y + b.height);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (inter === 0) return 0;
  return inter / (a.width * a.height + b.width * b.height - inter);
}

/**
 * Locates individual square QR-like dense ink regions in an arbitrary photo
 * or camera frame (independent of page margins, desk borders, tilt, or zoom),
 * returning padded full-resolution crop rectangles suitable for single-symbol
 * jsQR decoding.
 */
export function detectQrRegions(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxRegions = 90,
): QrRegionBox[] {
  if (width < 60 || height < 60) return [];
  const { gray, w, h, scale } = downsampleGray(rgba, width, height, 600);
  const binary = adaptiveBinarize(gray, w, h);

  // Two passes: r=2 keeps densely packed full-page QR grids separate;
  // r=5 merges larger zoomed-in QR modules cleanly for close-up camera shots.
  const raw = [
    ...findDenseSquareBlobs(binary, w, h, 2, 0.25),
    ...findDenseSquareBlobs(binary, w, h, 5, 0.22),
  ];

  // Deduplicate overlapping boxes (prefer slightly tighter r=2 boxes first)
  const deduped: QrRegionBox[] = [];
  for (const box of raw) {
    if (deduped.some((existing) => boxIoU(existing, box) > 0.45)) continue;
    deduped.push(box);
  }

  // Convert back to full-res coordinates with a quiet-zone margin (~14% on each side)
  const full: QrRegionBox[] = [];
  for (const b of deduped.slice(0, maxRegions)) {
    const padX = b.width * 0.14;
    const padY = b.height * 0.14;
    const x0 = Math.max(0, Math.floor((b.x - padX) / scale));
    const y0 = Math.max(0, Math.floor((b.y - padY) / scale));
    const x1 = Math.min(width, Math.ceil((b.x + b.width + padX) / scale));
    const y1 = Math.min(height, Math.ceil((b.y + b.height + padY) / scale));
    if (x1 - x0 >= 25 && y1 - y0 >= 25) {
      full.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    }
  }
  return full;
}

// ---------------------------------------------------------------------------
// Corner Fiducial Detection
// ---------------------------------------------------------------------------

interface Candidate {
  x: number;
  y: number;
  size: number;
  hits: number;
}

function isFinderRatio(r0: number, r1: number, r2: number, r3: number, r4: number): boolean {
  const total = r0 + r1 + r2 + r3 + r4;
  if (total < 10) return false;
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

function crossCheckVertical(
  binary: Uint8Array,
  w: number,
  h: number,
  cx: number,
  startY: number,
  expectedTotal: number,
): { cy: number; total: number } | null {
  if (cx < 0 || cx >= w || startY < 0 || startY >= h || binary[startY * w + cx] !== 1) return null;

  let y = startY;
  let r2Up = 0;
  while (y >= 0 && binary[y * w + cx] === 1) { r2Up++; y--; }
  let r1 = 0;
  while (y >= 0 && binary[y * w + cx] === 0) { r1++; y--; }
  let r0 = 0;
  while (y >= 0 && binary[y * w + cx] === 1) { r0++; y--; }
  if (r0 === 0 || r1 === 0) return null;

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

function pixelGray(rgba: Uint8ClampedArray, width: number, x: number, y: number): number {
  const idx = (y * width + x) * 4;
  return (rgba[idx] * 77 + rgba[idx + 1] * 150 + rgba[idx + 2] * 29) >> 8;
}

function refineFiducialCenter(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  est: Point,
  estSizePx: number,
): Point {
  const ix = Math.round(est.x);
  const iy = Math.round(est.y);
  const sampleR = Math.max(6, Math.round(estSizePx * 0.45));
  if (ix - sampleR < 0 || iy - sampleR < 0 || ix + sampleR >= width || iy + sampleR >= height) {
    return est;
  }

  let minG = 255;
  let maxG = 0;
  const stride = Math.max(1, Math.floor(sampleR / 16));
  for (let y = iy - sampleR; y <= iy + sampleR; y += stride) {
    for (let x = ix - sampleR; x <= ix + sampleR; x += stride) {
      const g = pixelGray(rgba, width, x, y);
      if (g < minG) minG = g;
      if (g > maxG) maxG = g;
    }
  }
  if (maxG - minG < 30) return est;
  const thresh = (minG + maxG) / 2;

  let seedX = ix;
  let seedY = iy;
  if (pixelGray(rgba, width, seedX, seedY) >= thresh) {
    const searchR = Math.max(3, Math.round(estSizePx * 0.15));
    let found = false;
    for (let r = 1; r <= searchR && !found; r++) {
      for (let dy = -r; dy <= r && !found; dy++) {
        for (let dx = -r; dx <= r && !found; dx++) {
          const px = ix + dx;
          const py = iy + dy;
          if (px >= 0 && px < width && py >= 0 && py < height && pixelGray(rgba, width, px, py) < thresh) {
            seedX = px;
            seedY = py;
            found = true;
          }
        }
      }
    }
    if (!found) return est;
  }

  const boxR = Math.max(5, Math.round(estSizePx * 0.36));
  const boxW = boxR * 2 + 1;
  const x0 = seedX - boxR;
  const y0 = seedY - boxR;
  if (x0 < 0 || y0 < 0 || x0 + boxW > width || y0 + boxW > height) return est;

  const visited = new Uint8Array(boxW * boxW);
  const queueX = new Int32Array(boxW * boxW);
  const queueY = new Int32Array(boxW * boxW);
  let head = 0;
  let tail = 0;
  visited[boxR * boxW + boxR] = 1;
  queueX[tail] = seedX;
  queueY[tail] = seedY;
  tail++;

  let sumX = 0;
  let sumY = 0;
  let count = 0;

  while (head < tail) {
    const px = queueX[head];
    const py = queueY[head];
    head++;

    const lx = px - x0;
    const ly = py - y0;
    if (lx === 0 || ly === 0 || lx === boxW - 1 || ly === boxW - 1) {
      return est;
    }

    sumX += px + 0.5;
    sumY += py + 0.5;
    count++;

    const neighbors: [number, number][] = [
      [px + 1, py],
      [px - 1, py],
      [px, py + 1],
      [px, py - 1],
    ];
    for (const [nx, ny] of neighbors) {
      const nlx = nx - x0;
      const nly = ny - y0;
      const vIdx = nly * boxW + nlx;
      if (visited[vIdx]) continue;
      visited[vIdx] = 1;
      if (pixelGray(rgba, width, nx, ny) < thresh) {
        queueX[tail] = nx;
        queueY[tail] = ny;
        tail++;
      }
    }
  }

  if (count < 4) return est;
  const rx = sumX / count;
  const ry = sumY / count;
  if (Math.hypot(rx - est.x, ry - est.y) > estSizePx * 0.3) return est;
  return { x: rx, y: ry };
}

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
      sum += pixelGray(rgba, width, px, py);
      n++;
    }
  }
  return n > 0 ? sum / n : 255;
}

/**
 * Picks which of the 4 clockwise corners is Top-Left by checking the
 * orientation dot directly to the right of each candidate top-left corner.
 */
function orientQuad(ordered: Point[], rgba: Uint8ClampedArray, width: number, height: number): Quad {
  // Normalized horizontal offset from top-left fiducial center (13.5mm) to dot center (20.5mm)
  // over Letter/A4 fiducial span (183mm..189mm) is ~0.0376.
  const dotU = (ORIENTATION_DOT_X_MM - FIDUCIAL_INSET_MM) / 186;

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
      const pDot = h.map(dotU, 0);
      const pOther1 = h.map(1 - dotU, 0);
      const pOther2 = h.map(dotU, 1);
      const pOther3 = h.map(1 - dotU, 1);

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
 * Detects the 4 corner fiducial centers in an image (refined to sub-pixel
 * accuracy in full resolution). Returns null if fewer than 4 valid page
 * fiducials are found.
 */
export function findFiducials(rgba: Uint8ClampedArray, width: number, height: number): Quad | null {
  if (width < 200 || height < 200) return null;

  const { gray, w, h, scale } = downsampleGray(rgba, width, height, 1000);
  const binary = adaptiveBinarize(gray, w, h);

  const candidates: Candidate[] = [];
  const stepY = h > 500 ? 2 : 1;

  for (let y = 0; y < h; y += stepY) {
    const runs: number[] = [0, 0, 0, 0, 0];
    let state = 0;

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

  // Filter to plausible physical fiducial sizes (prevents a large background
  // pattern on a desk/couch from poisoning maxSize and hiding the real corners).
  const minDim = Math.min(w, h);
  const plausible = candidates
    .filter((c) => c.hits >= 2 && c.size >= minDim * 0.012 && c.size <= minDim * 0.12)
    .sort((a, b) => b.size - a.size)
    .slice(0, 20);
  if (plausible.length < 4) return null;

  let bestGroup: Candidate[] | null = null;
  let bestArea = 0;
  const imgArea = w * h;

  for (let i = 0; i < plausible.length; i++) {
    for (let j = i + 1; j < plausible.length; j++) {
      for (let k = j + 1; k < plausible.length; k++) {
        for (let l = k + 1; l < plausible.length; l++) {
          const group = [plausible[i], plausible[j], plausible[k], plausible[l]];
          const minS = Math.min(group[0].size, group[1].size, group[2].size, group[3].size);
          const maxS = Math.max(group[0].size, group[1].size, group[2].size, group[3].size);
          if (maxS > minS * 1.8) continue;

          const ordered = orderClockwise(group);
          if (!isStrictlyConvex(ordered)) continue;

          const area = quadArea(ordered);
          if (area < imgArea * 0.1 || area <= bestArea) continue;

          // Physical ratio check: 7mm fiducial / ~186mm short-edge span ≈ 0.0376.
          const edges = [
            dist(ordered[0], ordered[1]),
            dist(ordered[1], ordered[2]),
            dist(ordered[2], ordered[3]),
            dist(ordered[3], ordered[0]),
          ];
          const shortSpan = Math.min((edges[0] + edges[2]) / 2, (edges[1] + edges[3]) / 2);
          const avgSize = (group[0].size + group[1].size + group[2].size + group[3].size) / 4;
          const ratio = avgSize / shortSpan;
          if (ratio < 0.024 || ratio > 0.062) continue;

          bestArea = area;
          bestGroup = group;
        }
      }
    }
  }

  if (!bestGroup) return null;

  const avgFullSize =
    ((bestGroup[0].size + bestGroup[1].size + bestGroup[2].size + bestGroup[3].size) / 4) / scale;
  const ordered = orderClockwise(bestGroup);
  const fullPts = ordered.map((p) =>
    refineFiducialCenter(rgba, width, height, { x: p.x / scale, y: p.y / scale }, avgFullSize),
  );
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

export function rectifyPage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  quad: Quad,
  page: PageSizeMm,
  maxWidthPx = 5100,
): RectifiedImage {
  const spanWidthMm = page.widthMm - 2 * FIDUCIAL_INSET_MM;
  const spanHeightMm = page.heightMm - 2 * FIDUCIAL_INSET_MM;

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
