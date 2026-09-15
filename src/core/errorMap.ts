// Once a tile decodes successfully, we know its exact original bytes -
// so we can regenerate the *ideal* module grid ourselves and compare it
// against what the camera/scanner actually captured. Any mismatch is a
// module QR's own internal Reed-Solomon silently corrected. This gives a
// real, measured bit-error rate (not an estimate) and exactly which
// modules were wrong, which is enough to draw a "red pixel" map.
//
// The projection from "ideal module grid" to "captured pixel" uses
// jsQR's own reported symbol corners (homography.ts), not an assumption
// about where the tile "should" be - so this stays accurate even for a
// somewhat skewed photo.

import { encodeQrModules } from "./qrTile";
import { unitSquareToQuad, type Quad } from "./homography";
import type { QrEccLevel } from "./qrCapacity";

export interface ModulePosition {
  row: number;
  col: number;
}

export interface ErrorMapResult {
  totalModules: number;
  mismatchedModules: ModulePosition[];
  errorRate: number; // mismatchedModules.length / totalModules
}

/**
 * `crop` is the RGBA pixel buffer the tile was decoded from; `quad` is
 * jsQR's reported symbol corners **within that crop's coordinate space**
 * (top-left/top-right/bottom-right/bottom-left of the QR symbol itself,
 * not including the quiet zone). `decodedBytes` is the exact payload
 * this tile decoded to - not a search key, a known-correct ground truth.
 */
export function computeErrorMap(
  crop: { data: Uint8ClampedArray; width: number; height: number },
  quad: Quad,
  decodedBytes: Uint8Array,
  version: number,
  ecc: QrEccLevel,
): ErrorMapResult {
  const ideal = encodeQrModules(decodedBytes, version, ecc);
  const size = ideal.size;
  const homography = unitSquareToQuad(quad);

  const mismatches: ModulePosition[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      // Sample at each module's center: (col+0.5)/size, (row+0.5)/size in unit-square space.
      const u = (col + 0.5) / size;
      const v = (row + 0.5) / size;
      const { x, y } = homography.map(u, v);
      const captured = sampleIsDark(crop, x, y);
      if (captured !== ideal.isDark(row, col)) {
        mismatches.push({ row, col });
      }
    }
  }

  return {
    totalModules: size * size,
    mismatchedModules: mismatches,
    errorRate: mismatches.length / (size * size),
  };
}

/** Samples a small neighborhood around (x,y) and returns whether it reads as a "dark" module. */
function sampleIsDark(crop: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number): boolean {
  const cx = Math.round(x);
  const cy = Math.round(y);
  let sum = 0;
  let count = 0;
  const radius = 1; // 3x3 neighborhood average - a little robust to sampling right on a module edge
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const px = cx + dx;
      const py = cy + dy;
      if (px < 0 || py < 0 || px >= crop.width || py >= crop.height) continue;
      const idx = (py * crop.width + px) * 4;
      // luminance
      const lum = 0.299 * crop.data[idx] + 0.587 * crop.data[idx + 1] + 0.114 * crop.data[idx + 2];
      sum += lum;
      count++;
    }
  }
  if (count === 0) return false;
  const avg = sum / count;
  return avg < 128; // dark modules render near-black (0), light near-white (255)
}
