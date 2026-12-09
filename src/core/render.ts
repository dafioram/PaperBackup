// Renders one page (corner fiducials + a grid of QR tiles + a human-readable
// header/footer) onto a 2D canvas context. Written against the standard
// Canvas2D API subset (fillRect/fillText/strokeRect/etc.) so the exact same
// function works with a browser <canvas> and with node-canvas in tests.

import type { DensityProfile, PageSizeMm, TilePlan } from "./types";
import { encodeQrModules } from "./qrTile";
import { packTileHeader } from "./protocol";
import { LAYOUT, computeGridLayout } from "./density";
import { qrModuleCount } from "./qrCapacity";
import { drawFiducials } from "./fiducials";

// Minimal structural type so this file doesn't depend on lib.dom (keeps it
// usable from node-canvas, whose context isn't literally a DOM CanvasRenderingContext2D).
export interface Canvas2DLike {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
}

export interface PageMetadata {
  title: string;
  pageIndex: number; // 0-based
  pageCount: number;
  dateIso: string;
  profileLabel: string;
  docIdHex: string;
}

export function mmToPx(mm: number, dpi: number): number {
  return Math.round((mm * dpi) / 25.4);
}

/** Horizontal inset for header/footer text so it stays clear of the corner fiducials. */
const HEADER_FOOTER_INSET_MM = 16;

/**
 * Draws one full page: four corner fiducials (for automatic perspective
 * rectification), header strip, a grid of QR tiles (each tile's bytes =
 * packed header + shard payload), and a footer strip with a physical-scale
 * calibration ruler. `tiles` must have length <= tilesPerPage.
 */
export function renderPage(
  ctx: Canvas2DLike,
  tiles: TilePlan[],
  profile: DensityProfile,
  page: PageSizeMm,
  meta: PageMetadata,
): void {
  const dpi = profile.dpi;
  const pageWidthPx = mmToPx(page.widthMm, dpi);
  const pageHeightPx = mmToPx(page.heightMm, dpi);

  // background
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, pageWidthPx, pageHeightPx);
  ctx.fillStyle = "#000000";
  ctx.strokeStyle = "#000000";

  drawFiducials(ctx, page, dpi);

  const marginPx = mmToPx(LAYOUT.marginMm, dpi);
  const textInsetPx = mmToPx(HEADER_FOOTER_INSET_MM, dpi);
  const headerPx = mmToPx(LAYOUT.headerStripMm, dpi);
  const footerPx = mmToPx(LAYOUT.footerStripMm, dpi);

  drawHeader(ctx, meta, textInsetPx, marginPx, pageWidthPx, headerPx);
  drawGrid(ctx, tiles, profile, page, dpi, marginPx, headerPx);
  drawFooter(ctx, meta, textInsetPx, marginPx, pageWidthPx, pageHeightPx, footerPx, dpi);
}

function drawHeader(
  ctx: Canvas2DLike,
  meta: PageMetadata,
  textInsetPx: number,
  marginPx: number,
  pageWidthPx: number,
  headerPx: number,
): void {
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.font = "bold 16px sans-serif";
  ctx.fillText(meta.title || "Untitled document", textInsetPx, marginPx + headerPx * 0.45);

  ctx.font = "12px sans-serif";
  const pageLabel = `Page ${meta.pageIndex + 1} of ${meta.pageCount}`;
  ctx.fillText(pageLabel, textInsetPx, marginPx + headerPx * 0.8);

  ctx.textAlign = "right";
  ctx.fillText(`${meta.profileLabel}  ·  ${meta.dateIso}`, pageWidthPx - textInsetPx, marginPx + headerPx * 0.8);
  ctx.textAlign = "left";
}

function drawGrid(
  ctx: Canvas2DLike,
  tiles: TilePlan[],
  profile: DensityProfile,
  page: PageSizeMm,
  dpi: number,
  marginPx: number,
  headerPx: number,
): void {
  const grid = computeGridLayout(profile, page);
  const cellPx = mmToPx(profile.tileSizeMm, dpi);
  const gridOriginX = marginPx;
  const gridOriginY = marginPx + headerPx;

  const moduleCount = qrModuleCount(profile.qrVersion);
  const drawableCellPx = Math.floor(cellPx * LAYOUT.tileFillFraction);
  const modulePx = Math.max(1, Math.floor(drawableCellPx / moduleCount));
  const qrPx = modulePx * moduleCount;
  const cellPadding = Math.floor((cellPx - qrPx) / 2);

  tiles.forEach((tile, index) => {
    if (index >= grid.tilesPerPage) return; // caller error guard - never draw off-grid
    const col = index % grid.cols;
    const row = Math.floor(index / grid.cols);
    const cellX = gridOriginX + col * cellPx;
    const cellY = gridOriginY + row * cellPx;

    const headerBytes = packTileHeader(tile.header);
    const bytes = new Uint8Array(headerBytes.length + tile.shardData.length);
    bytes.set(headerBytes, 0);
    bytes.set(tile.shardData, headerBytes.length);

    const modules = encodeQrModules(bytes, profile.qrVersion, profile.qrEcc);

    const qrOriginX = cellX + cellPadding;
    const qrOriginY = cellY + cellPadding;
    ctx.fillStyle = "#000000";
    for (let r = 0; r < modules.size; r++) {
      for (let c = 0; c < modules.size; c++) {
        if (modules.isDark(r, c)) {
          ctx.fillRect(qrOriginX + c * modulePx, qrOriginY + r * modulePx, modulePx, modulePx);
        }
      }
    }
  });
}

function drawFooter(
  ctx: Canvas2DLike,
  meta: PageMetadata,
  textInsetPx: number,
  marginPx: number,
  pageWidthPx: number,
  pageHeightPx: number,
  footerPx: number,
  dpi: number,
): void {
  const rulerY = pageHeightPx - marginPx - footerPx * 0.35;
  const rulerStartX = textInsetPx;
  const rulerLengthMm = 20;
  const rulerEndX = rulerStartX + mmToPx(rulerLengthMm, dpi);

  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(rulerStartX, rulerY);
  ctx.lineTo(rulerEndX, rulerY);
  ctx.stroke();
  for (let mm = 0; mm <= rulerLengthMm; mm += 5) {
    const x = rulerStartX + mmToPx(mm, dpi);
    const tickHeight = mm % 10 === 0 ? 6 : 3;
    ctx.beginPath();
    ctx.moveTo(x, rulerY - tickHeight);
    ctx.lineTo(x, rulerY + tickHeight);
    ctx.stroke();
  }
  ctx.font = "9px sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(
    `${rulerLengthMm}mm scale reference - if printed to size, this line measures exactly 20mm`,
    rulerStartX,
    rulerY + footerPx * 0.4,
  );

  ctx.textAlign = "right";
  ctx.fillText(`doc ${meta.docIdHex}`, pageWidthPx - textInsetPx, rulerY + footerPx * 0.4);
  ctx.textAlign = "left";
}
