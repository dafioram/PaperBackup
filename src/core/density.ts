// Print-quality/DPI presets. Picking a preset drives everything else:
// the QR version and error-correction level used for every tile, the
// physical size of a tile on paper, and the export raster resolution.
// Higher density (smaller tiles, higher QR version) trades reliability
// for capacity, so it's paired with a lower per-block parity ratio for
// "archival" (assumes a flatbed scan or steady macro shot) and a higher
// parity ratio for "robust" (assumes one imperfect handheld phone photo).
//
// The exact numbers here are engineering estimates, not lab-measured
// guarantees - see README.md's "Tuning the density profiles" section.
// Print real test pages and measure actual capture success rates before
// relying on this for anything irreplaceable.

import type { DensityProfile, PageSizeMm, EncodePlan } from "./types";
import { qrByteCapacity, qrModuleCount } from "./qrCapacity";
import { TILE_HEADER_BYTES } from "./protocol";
import { summarizeChunking } from "./protocol";

export const DENSITY_PROFILES: Record<DensityProfile["id"], DensityProfile> = {
  robust: {
    id: "robust",
    label: "Robust (300 DPI)",
    description:
      "Large, sparse codes for a single handheld phone photo in imperfect light. Lowest density, highest tolerance for blur/glare/skew.",
    dpi: 300,
    qrVersion: 8,
    qrEcc: "Q",
    tileSizeMm: 28,
    parityRatio: 0.5,
  },
  standard: {
    id: "standard",
    label: "Standard (300 DPI)",
    description:
      "The default. Tuned for one reasonably careful handheld phone photo - decent light, held fairly flat.",
    dpi: 300,
    qrVersion: 12,
    qrEcc: "M",
    tileSizeMm: 26,
    parityRatio: 0.35,
  },
  archival: {
    id: "archival",
    label: "Archival (600 DPI)",
    description:
      "Smallest, densest codes. Assumes a flatbed scanner or a steady tripod macro shot, not a casual handheld snapshot.",
    dpi: 600,
    qrVersion: 24,
    qrEcc: "M",
    tileSizeMm: 24,
    parityRatio: 0.25,
  },
};

export const PAGE_SIZES: Record<PageSizeMm["id"], PageSizeMm> = {
  letter: { id: "letter", label: "US Letter", widthMm: 215.9, heightMm: 279.4 },
  a4: { id: "a4", label: "A4", widthMm: 210, heightMm: 297 },
};

/** Page margins and reserved header/footer strips (title, page label, calibration ruler). See render.ts. */
export const LAYOUT = {
  marginMm: 10,
  headerStripMm: 16,
  footerStripMm: 12,
  /** Fraction of each grid cell actually drawn as QR modules; the rest is inter-tile gap / quiet zone. */
  tileFillFraction: 0.9,
};

export interface GridLayout {
  cols: number;
  rows: number;
  tilesPerPage: number;
  cellSizeMm: number;
  usableWidthMm: number;
  usableHeightMm: number;
}

export function computeGridLayout(profile: DensityProfile, page: PageSizeMm): GridLayout {
  const usableWidthMm = page.widthMm - 2 * LAYOUT.marginMm;
  const usableHeightMm = page.heightMm - 2 * LAYOUT.marginMm - LAYOUT.headerStripMm - LAYOUT.footerStripMm;
  const cols = Math.max(1, Math.floor(usableWidthMm / profile.tileSizeMm));
  const rows = Math.max(1, Math.floor(usableHeightMm / profile.tileSizeMm));
  return {
    cols,
    rows,
    tilesPerPage: cols * rows,
    cellSizeMm: profile.tileSizeMm,
    usableWidthMm,
    usableHeightMm,
  };
}

export function shardPayloadSizeFor(profile: DensityProfile): number {
  const capacity = qrByteCapacity(profile.qrVersion, profile.qrEcc);
  const payload = capacity - TILE_HEADER_BYTES;
  if (payload <= 0) {
    throw new Error(
      `Density profile "${profile.id}" has no room for payload: QR version ${profile.qrVersion}/${profile.qrEcc} only holds ${capacity} bytes, header alone needs ${TILE_HEADER_BYTES}.`,
    );
  }
  return payload;
}

/**
 * Estimates the full encode plan (shard/page counts) BEFORE actually
 * encrypting or rendering anything, so the UI can show "~N pages" live
 * as the person types or changes options.
 */
export function estimateEncodePlan(
  totalPayloadLength: number,
  profile: DensityProfile,
  page: PageSizeMm,
): EncodePlan {
  const shardPayloadSize = shardPayloadSizeFor(profile);
  const chunking = summarizeChunking(totalPayloadLength, shardPayloadSize, profile.parityRatio);
  const grid = computeGridLayout(profile, page);
  const pageCount = Math.max(1, Math.ceil(chunking.totalShards / grid.tilesPerPage));

  return {
    totalPayloadLength,
    shardPayloadSize,
    totalDataShards: chunking.totalDataShards,
    totalParityShards: chunking.totalParityShards,
    totalShards: chunking.totalShards,
    blocks: chunking.blocks.map((b) => ({ k: b.k, m: b.m })),
    tilesPerPage: grid.tilesPerPage,
    pageCount,
    gridCols: grid.cols,
    gridRows: grid.rows,
  };
}

// ---------------------------------------------------------------------------
// Robustness info surfaced on the Encode tab: physical module size, and
// how much per-tile pixel damage the QR standard's own error correction
// can shrug off. These are the two numbers that answer "how big does a
// scan error have to be before this actually breaks?"

/**
 * Standard ISO/IEC 18004 error-correction capacities: the maximum
 * fraction of a QR symbol's codewords that can be wrong and still
 * recovered. Applies to *scattered* damage - QR's interleaving spreads a
 * contiguous smudge across multiple codewords, which helps, but a smudge
 * covering a large fraction of the symbol is still riskier than the same
 * module count scattered randomly, regardless of what this percentage says.
 */
export const QR_ECC_TOLERANCE_PCT: Record<DensityProfile["qrEcc"], number> = {
  L: 7,
  M: 15,
  Q: 25,
  H: 30,
};

export interface TileRobustness {
  moduleCount: number;
  moduleSizeMm: number;
  modulePx: number;
  eccTolerancePct: number;
}

export function computeTileRobustness(profile: DensityProfile): TileRobustness {
  const moduleCount = qrModuleCount(profile.qrVersion);
  const drawableSizeMm = profile.tileSizeMm * LAYOUT.tileFillFraction;
  const moduleSizeMm = drawableSizeMm / moduleCount;
  const modulePx = (moduleSizeMm * profile.dpi) / 25.4;
  return {
    moduleCount,
    moduleSizeMm,
    modulePx,
    eccTolerancePct: QR_ECC_TOLERANCE_PCT[profile.qrEcc],
  };
}
