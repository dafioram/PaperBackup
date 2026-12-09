// "Eye-chart" printer/camera calibration sheet generator & automatic grader.
//
// Renders a single 600-DPI test page with 6 rows of increasing QR density
// (3 tiles per row: Left edge, Center, Right edge) plus corner fiducials and
// the 20mm scale ruler. Each tile carries a deterministic pseudo-random
// payload matching real encrypted/compressed byte entropy.
//
// Uploading a photo or scan of the printed test sheet automatically detects
// the calibration tiles, rectifies perspective via corner fiducials, measures
// exact bit-error rate (BER) per tile using errorMap.ts, and recommends which
// print-quality profile (Robust / Standard / Archival) is safe for that
// specific printer + camera combination.

import jsQR from "jsqr";
import type { DensityProfile, PageSizeMm } from "./types";
import type { Canvas2DLike } from "./render";
import { LAYOUT, PAGE_SIZES } from "./density";
import { qrByteCapacity, qrModuleCount, type QrEccLevel } from "./qrCapacity";
import { encodeQrModules, cropRgba } from "./qrTile";
import { computeErrorMap } from "./errorMap";
import { drawFiducials, findFiducials, rectifyPage } from "./fiducials";
import type { Quad } from "./homography";

export const CALIBRATION_MAGIC = 0xc4;
export const CALIBRATION_VERSION = 1;
export const CALIBRATION_DPI = 600;
export const CALIBRATION_COLS = 3; // 0 = Left, 1 = Center, 2 = Right

export interface CalibrationRowSpec {
  rowIndex: number;
  label: string;
  qrVersion: number;
  qrEcc: QrEccLevel;
  tileSizeMm: number;
  profileMatch: DensityProfile["id"] | null;
}

export const CALIBRATION_ROWS: CalibrationRowSpec[] = [
  { rowIndex: 0, label: "Baseline", qrVersion: 6, qrEcc: "Q", tileSizeMm: 28, profileMatch: null },
  { rowIndex: 1, label: "Robust", qrVersion: 8, qrEcc: "Q", tileSizeMm: 28, profileMatch: "robust" },
  { rowIndex: 2, label: "Standard", qrVersion: 12, qrEcc: "M", tileSizeMm: 26, profileMatch: "standard" },
  { rowIndex: 3, label: "Fine", qrVersion: 16, qrEcc: "M", tileSizeMm: 25, profileMatch: null },
  { rowIndex: 4, label: "Archival", qrVersion: 24, qrEcc: "M", tileSizeMm: 24, profileMatch: "archival" },
  { rowIndex: 5, label: "Stress", qrVersion: 28, qrEcc: "L", tileSizeMm: 24, profileMatch: null },
];

const ROW_PITCH_MM = 36;
const ROW_LABEL_HEIGHT_MM = 5.5;
const EDGE_INSET_MM = 16;

function mmToPx(mm: number, dpi: number): number {
  return Math.round((mm * dpi) / 25.4);
}

/** Module size in mm for a given calibration row. */
export function calibrationModuleSizeMm(row: CalibrationRowSpec): number {
  const modules = qrModuleCount(row.qrVersion);
  return (row.tileSizeMm * LAYOUT.tileFillFraction) / modules;
}

/** Deterministic PRNG payload filling a calibration tile's exact QR capacity. */
export function buildCalibrationPayload(rowIndex: number, colIndex: number): Uint8Array {
  const spec = CALIBRATION_ROWS[rowIndex];
  if (!spec) throw new Error(`Invalid calibration row ${rowIndex}`);
  const capacity = qrByteCapacity(spec.qrVersion, spec.qrEcc);
  const out = new Uint8Array(capacity);
  out[0] = CALIBRATION_MAGIC;
  out[1] = CALIBRATION_VERSION;
  out[2] = rowIndex;
  out[3] = colIndex;

  // xorshift32 seeded deterministically per (row, col)
  let state = (0x50424341 ^ ((rowIndex + 1) * 0x9e3779b1) ^ ((colIndex + 1) * 0x85ebca6b)) >>> 0;
  if (state === 0) state = 1;
  for (let i = 4; i < capacity; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

/** Cell bounding box (in mm) for a tile at (rowIndex, colIndex) on the given page. */
function tileCellMm(
  row: CalibrationRowSpec,
  colIndex: number,
  page: PageSizeMm,
): { xMm: number; yMm: number; sizeMm: number } {
  const sizeMm = row.tileSizeMm;
  const rowTopMm = LAYOUT.marginMm + LAYOUT.headerStripMm + row.rowIndex * ROW_PITCH_MM;
  const yMm = rowTopMm + ROW_LABEL_HEIGHT_MM;

  let xMm: number;
  if (colIndex === 0) {
    xMm = EDGE_INSET_MM;
  } else if (colIndex === 1) {
    xMm = (page.widthMm - sizeMm) / 2;
  } else {
    xMm = page.widthMm - EDGE_INSET_MM - sizeMm;
  }
  return { xMm, yMm, sizeMm };
}

/** Renders the 600-DPI eye-chart calibration sheet onto a 2D canvas context. */
export function renderCalibrationPage(ctx: Canvas2DLike, page: PageSizeMm): void {
  const dpi = CALIBRATION_DPI;
  const pageW = mmToPx(page.widthMm, dpi);
  const pageH = mmToPx(page.heightMm, dpi);

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, pageW, pageH);
  ctx.fillStyle = "#000000";
  ctx.strokeStyle = "#000000";

  drawFiducials(ctx, page, dpi);

  const textInsetPx = mmToPx(EDGE_INSET_MM, dpi);
  const marginPx = mmToPx(LAYOUT.marginMm, dpi);
  const headerPx = mmToPx(LAYOUT.headerStripMm, dpi);
  const footerPx = mmToPx(LAYOUT.footerStripMm, dpi);

  // Header
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.font = `bold ${Math.round(dpi * 0.11)}px sans-serif`;
  ctx.fillText("Paper Backup — Printer & Camera Density Test", textInsetPx, marginPx + headerPx * 0.45);
  ctx.font = `${Math.round(dpi * 0.075)}px sans-serif`;
  ctx.fillText(
    "Print at 100% Actual Size, then photograph or scan and upload in the Decode tab.",
    textInsetPx,
    marginPx + headerPx * 0.82,
  );

  // 6 density rows x 3 columns (Left / Center / Right)
  for (const row of CALIBRATION_ROWS) {
    const rowTopMm = LAYOUT.marginMm + LAYOUT.headerStripMm + row.rowIndex * ROW_PITCH_MM;
    const modMm = calibrationModuleSizeMm(row);
    const modCount = qrModuleCount(row.qrVersion);

    ctx.fillStyle = "#000000";
    ctx.textAlign = "left";
    ctx.font = `bold ${Math.round(dpi * 0.068)}px sans-serif`;
    ctx.fillText(
      `Row ${row.rowIndex + 1} · ${row.label}  —  QR V${row.qrVersion}/${row.qrEcc} (${modCount}×${modCount}, ${modMm.toFixed(2)}mm/mod, ${row.tileSizeMm}mm tile)`,
      textInsetPx,
      mmToPx(rowTopMm + 3.8, dpi),
    );

    for (let col = 0; col < CALIBRATION_COLS; col++) {
      const cell = tileCellMm(row, col, page);
      const cellX = mmToPx(cell.xMm, dpi);
      const cellY = mmToPx(cell.yMm, dpi);
      const cellPx = mmToPx(cell.sizeMm, dpi);

      const payload = buildCalibrationPayload(row.rowIndex, col);
      const modules = encodeQrModules(payload, row.qrVersion, row.qrEcc);

      const drawablePx = Math.floor(cellPx * LAYOUT.tileFillFraction);
      const modulePx = Math.max(1, Math.floor(drawablePx / modules.size));
      const qrPx = modulePx * modules.size;
      const pad = Math.floor((cellPx - qrPx) / 2);

      const ox = cellX + pad;
      const oy = cellY + pad;
      ctx.fillStyle = "#000000";
      for (let r = 0; r < modules.size; r++) {
        for (let c = 0; c < modules.size; c++) {
          if (modules.isDark(r, c)) {
            ctx.fillRect(ox + c * modulePx, oy + r * modulePx, modulePx, modulePx);
          }
        }
      }
    }
  }

  // Footer 20mm calibration ruler
  const rulerY = pageH - marginPx - footerPx * 0.35;
  const rulerStartX = textInsetPx;
  const rulerLengthMm = 20;
  const rulerEndX = rulerStartX + mmToPx(rulerLengthMm, dpi);
  ctx.lineWidth = Math.max(1, Math.round(dpi / 300));
  ctx.beginPath();
  ctx.moveTo(rulerStartX, rulerY);
  ctx.lineTo(rulerEndX, rulerY);
  ctx.stroke();
  for (let mm = 0; mm <= rulerLengthMm; mm += 5) {
    const x = rulerStartX + mmToPx(mm, dpi);
    const tickH = Math.round((mm % 10 === 0 ? 6 : 3) * (dpi / 300));
    ctx.beginPath();
    ctx.moveTo(x, rulerY - tickH);
    ctx.lineTo(x, rulerY + tickH);
    ctx.stroke();
  }
  ctx.font = `${Math.round(dpi * 0.055)}px sans-serif`;
  ctx.textAlign = "left";
  ctx.fillText("20mm scale reference", rulerStartX, rulerY + footerPx * 0.42);
  ctx.textAlign = "right";
  ctx.fillText(`${page.label} · 600 DPI`, pageW - textInsetPx, rulerY + footerPx * 0.42);
  ctx.textAlign = "left";
}

// ---------------------------------------------------------------------------
// Grader / Decoder
// ---------------------------------------------------------------------------

export interface CalibrationTileResult {
  colIndex: number;
  position: "Left" | "Center" | "Right";
  decoded: boolean;
  verified: boolean;
  errorRate: number | null;
  mismatchedModules: number | null;
}

export interface CalibrationRowResult {
  spec: CalibrationRowSpec;
  moduleSizeMm: number;
  tiles: CalibrationTileResult[];
  decodedCount: number;
  maxErrorRate: number | null;
  status: "pass" | "marginal" | "fail";
}

export interface CalibrationReport {
  rectified: boolean;
  pageId: PageSizeMm["id"];
  totalDecoded: number;
  totalTiles: number;
  rows: CalibrationRowResult[];
  recommendedProfile: DensityProfile["id"] | null;
  edgeSoftnessDetected: boolean;
  summary: string;
}

const COL_LABELS: ["Left", "Center", "Right"] = ["Left", "Center", "Right"];

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function gradeOnPage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  page: PageSizeMm,
  rectified: boolean,
): CalibrationReport {
  const pxPerMm = width / page.widthMm;
  const rows: CalibrationRowResult[] = [];
  let totalDecoded = 0;
  let edgeErrSum = 0;
  let edgeErrCount = 0;
  let centerErrSum = 0;
  let centerErrCount = 0;
  let edgeFails = 0;
  let centerFails = 0;

  for (const spec of CALIBRATION_ROWS) {
    const tiles: CalibrationTileResult[] = [];
    for (let col = 0; col < CALIBRATION_COLS; col++) {
      const cell = tileCellMm(spec, col, page);
      const padMm = 2.5;
      const cx = Math.max(0, Math.round((cell.xMm - padMm) * pxPerMm));
      const cy = Math.max(0, Math.round((cell.yMm - padMm) * pxPerMm));
      const cw = Math.min(width - cx, Math.round((cell.sizeMm + padMm * 2) * pxPerMm));
      const ch = Math.min(height - cy, Math.round((cell.sizeMm + padMm * 2) * pxPerMm));

      let decoded = false;
      let verified = false;
      let errorRate: number | null = null;
      let mismatchedModules: number | null = null;

      if (cw >= 21 && ch >= 21) {
        const crop = cropRgba(rgba, width, height, cx, cy, cw, ch);
        const res = jsQR(crop.data, crop.width, crop.height, { inversionAttempts: "dontInvert" });
        if (res) {
          const bytes = new Uint8Array(res.binaryData);
          if (
            bytes.length >= 4 &&
            bytes[0] === CALIBRATION_MAGIC &&
            bytes[1] === CALIBRATION_VERSION &&
            bytes[2] === spec.rowIndex &&
            bytes[3] === col
          ) {
            decoded = true;
            const expected = buildCalibrationPayload(spec.rowIndex, col);
            verified = bytesEqual(bytes, expected);
            if (verified) {
              totalDecoded++;
              const quad: Quad = {
                topLeft: res.location.topLeftCorner,
                topRight: res.location.topRightCorner,
                bottomRight: res.location.bottomRightCorner,
                bottomLeft: res.location.bottomLeftCorner,
              };
              try {
                const em = computeErrorMap(crop, quad, bytes, spec.qrVersion, spec.qrEcc);
                errorRate = em.errorRate;
                mismatchedModules = em.mismatchedModules.length;
                if (col === 1) {
                  centerErrSum += em.errorRate;
                  centerErrCount++;
                } else {
                  edgeErrSum += em.errorRate;
                  edgeErrCount++;
                }
              } catch {
                // Keep decoded=true, verified=true even if homography diagnostics fail
              }
            }
          }
        }
      }

      if (!verified) {
        if (col === 1) centerFails++;
        else edgeFails++;
      }

      tiles.push({
        colIndex: col,
        position: COL_LABELS[col],
        decoded,
        verified,
        errorRate,
        mismatchedModules,
      });
    }

    const decodedCount = tiles.filter((t) => t.verified).length;
    const rates = tiles.map((t) => t.errorRate).filter((r): r is number => r !== null);
    const maxErrorRate = rates.length > 0 ? Math.max(...rates) : null;

    let status: CalibrationRowResult["status"];
    if (decodedCount < CALIBRATION_COLS) status = "fail";
    else if (maxErrorRate !== null && maxErrorRate >= 0.02) status = "marginal";
    else status = "pass";

    rows.push({
      spec,
      moduleSizeMm: calibrationModuleSizeMm(spec),
      tiles,
      decodedCount,
      maxErrorRate,
      status,
    });
  }

  // Pick the highest-density built-in profile whose row passed cleanly (or marginal if none passed cleanly)
  const profileRows = rows.filter((r) => r.spec.profileMatch !== null);
  let recommendedProfile: DensityProfile["id"] | null = null;
  for (const r of profileRows) {
    if (r.status === "pass") recommendedProfile = r.spec.profileMatch;
  }
  if (!recommendedProfile) {
    for (const r of profileRows) {
      if (r.status === "marginal") recommendedProfile = r.spec.profileMatch;
    }
  }

  const avgEdgeErr = edgeErrCount > 0 ? edgeErrSum / edgeErrCount : 0;
  const avgCenterErr = centerErrCount > 0 ? centerErrSum / centerErrCount : 0;
  const edgeSoftnessDetected =
    (edgeFails > centerFails * 2 && edgeFails >= 2) ||
    (edgeErrCount > 0 && centerErrCount > 0 && avgEdgeErr > avgCenterErr * 2.5 && avgEdgeErr > 0.005);

  const cleanestRow = [...rows].reverse().find((r) => r.status === "pass");
  let summary: string;
  if (recommendedProfile) {
    const label = recommendedProfile.charAt(0).toUpperCase() + recommendedProfile.slice(1);
    summary = `Clean reads down to ${cleanestRow ? cleanestRow.moduleSizeMm.toFixed(2) + "mm/module (Row " + (cleanestRow.spec.rowIndex + 1) + ")" : "baseline"}. Recommended profile: ${label}.`;
  } else {
    summary =
      "No built-in profile passed all 3 tiles cleanly. Try brighter even lighting, a steadier shot, or printing at a higher quality setting.";
  }
  if (edgeSoftnessDetected) {
    summary += " Edge tiles showed noticeably more errors than center tiles - hold the camera slightly farther back or use a flatbed scanner.";
  }

  return {
    rectified,
    pageId: page.id,
    totalDecoded,
    totalTiles: CALIBRATION_ROWS.length * CALIBRATION_COLS,
    rows,
    recommendedProfile,
    edgeSoftnessDetected,
    summary,
  };
}

/**
 * Inspects an image to see if it is a Paper Backup calibration sheet.
 * Automatically rectifies perspective using corner fiducials if found.
 * Returns null if no calibration tiles were detected.
 */
export function analyzeCalibrationImage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): CalibrationReport | null {
  let best: CalibrationReport | null = null;
  const quad = findFiducials(rgba, width, height);

  if (quad) {
    for (const page of Object.values(PAGE_SIZES)) {
      const rect = rectifyPage(rgba, width, height, quad, page);
      const report = gradeOnPage(rect.data, rect.width, rect.height, page, true);
      if (!best || report.totalDecoded > best.totalDecoded) best = report;
      if (best.totalDecoded === best.totalTiles) return best;
    }
  }

  // Also check un-rectified image (e.g. direct PNG export or cropped flatbed scan)
  const imageAspect = width / height;
  for (const page of Object.values(PAGE_SIZES)) {
    const pageAspect = page.widthMm / page.heightMm;
    if (Math.abs(imageAspect - pageAspect) / pageAspect > 0.15) continue;
    const report = gradeOnPage(rgba, width, height, page, false);
    if (!best || report.totalDecoded > best.totalDecoded) best = report;
  }

  return best && best.totalDecoded > 0 ? best : null;
}
