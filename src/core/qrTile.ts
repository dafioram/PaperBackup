// Thin wrapper around the `qrcode` (encode) and `jsQR` (decode) libraries.
//
// jsQR only locates and decodes ONE QR symbol per call - it doesn't do
// multi-symbol detection out of the box. Since a page (or even a single
// video frame during a close-up scan) can contain many tiles, `scanAll`
// below repeatedly calls jsQR and blanks out each match's bounding box
// before scanning again, until no more symbols are found. This is a
// well-known, simple way to get multi-symbol scanning out of a
// single-symbol detector for a still image.

import QRCode from "qrcode";
import jsQR from "jsqr";
import type { QrEccLevel } from "./qrCapacity";

export interface QrModuleMatrix {
  size: number; // modules per side
  /** true = dark module. Row-major, size*size entries. */
  isDark: (row: number, col: number) => boolean;
}

/** Encodes raw bytes into a QR module matrix at a fixed version/ECC (never auto-upgrades version). */
export function encodeQrModules(data: Uint8Array, version: number, ecc: QrEccLevel): QrModuleMatrix {
  // Passed as an explicit byte-mode segment (rather than a bare string/array) so the
  // library never tries to auto-detect numeric/alphanumeric mode for binary shard data.
  const qr = QRCode.create([{ data, mode: "byte" }], { version, errorCorrectionLevel: ecc });
  const { modules } = qr;
  const size = modules.size;
  return {
    size,
    isDark: (row, col) => modules.get(row, col) === 1,
  };
}

export interface ScannedTile {
  bytes: Uint8Array;
  version: number;
  location: { topLeftCorner: Point; topRightCorner: Point; bottomRightCorner: Point; bottomLeftCorner: Point };
}

export interface Point {
  x: number;
  y: number;
}

/**
 * Finds and decodes every QR symbol in an RGBA image buffer. Mutates a
 * copy of the pixel data internally (never the caller's buffer).
 */
export function scanAllQrCodes(imageData: Uint8ClampedArray, width: number, height: number): ScannedTile[] {
  const pixels = new Uint8ClampedArray(imageData); // jsQR reads only; copy so we can blank matches
  const found: ScannedTile[] = [];
  const MAX_SYMBOLS_PER_IMAGE = 2000; // safety valve against pathological loops

  for (let i = 0; i < MAX_SYMBOLS_PER_IMAGE; i++) {
    const result = jsQR(pixels, width, height, { inversionAttempts: "dontInvert" });
    if (!result) break;

    found.push({
      bytes: new Uint8Array(result.binaryData),
      version: result.version,
      location: {
        topLeftCorner: result.location.topLeftCorner,
        topRightCorner: result.location.topRightCorner,
        bottomRightCorner: result.location.bottomRightCorner,
        bottomLeftCorner: result.location.bottomLeftCorner,
      },
    });

    blankRegion(pixels, width, height, result.location);
  }

  return found;
}

interface QrLocation {
  topLeftCorner: { x: number; y: number };
  topRightCorner: { x: number; y: number };
  bottomLeftCorner: { x: number; y: number };
  bottomRightCorner: { x: number; y: number };
}

/**
 * Crops a rectangular region out of an RGBA buffer. Pure pixel math, no
 * canvas dependency, so it works identically in the browser and in tests.
 */
export function cropRgba(
  src: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  x: number,
  y: number,
  w: number,
  h: number,
): { data: Uint8ClampedArray; width: number; height: number } {
  const clampedX = Math.max(0, Math.min(x, srcWidth));
  const clampedY = Math.max(0, Math.min(y, srcHeight));
  const clampedW = Math.max(0, Math.min(w, srcWidth - clampedX));
  const clampedH = Math.max(0, Math.min(h, srcHeight - clampedY));
  const out = new Uint8ClampedArray(Math.max(0, clampedW) * Math.max(0, clampedH) * 4);

  for (let row = 0; row < clampedH; row++) {
    const srcStart = ((clampedY + row) * srcWidth + clampedX) * 4;
    const destStart = row * clampedW * 4;
    out.set(src.subarray(srcStart, srcStart + clampedW * 4), destStart);
  }

  return { data: out, width: clampedW, height: clampedH };
}

function blankRegion(pixels: Uint8ClampedArray, width: number, height: number, location: QrLocation): void {
  const xs = [location.topLeftCorner.x, location.topRightCorner.x, location.bottomLeftCorner.x, location.bottomRightCorner.x];
  const ys = [location.topLeftCorner.y, location.topRightCorner.y, location.bottomLeftCorner.y, location.bottomRightCorner.y];
  // pad the bounding box slightly so quiet-zone remnants don't re-trigger a partial detection
  const pad = 4;
  const minX = Math.max(0, Math.floor(Math.min(...xs)) - pad);
  const maxX = Math.min(width, Math.ceil(Math.max(...xs)) + pad);
  const minY = Math.max(0, Math.floor(Math.min(...ys)) - pad);
  const maxY = Math.min(height, Math.ceil(Math.max(...ys)) + pad);

  for (let y = minY; y < maxY; y++) {
    for (let x = minX; x < maxX; x++) {
      const idx = (y * width + x) * 4;
      pixels[idx] = 255;
      pixels[idx + 1] = 255;
      pixels[idx + 2] = 255;
      pixels[idx + 3] = 255;
    }
  }
}
