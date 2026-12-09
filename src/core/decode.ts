// Decode-side orchestration.
//
// Locating tiles in an image combines four paths:
//  1. Direct known-grid slicing (clean exports, PDF renders, flat scans).
//  2. Corner-fiducial perspective rectification (tilted/rotated whole pages).
//  3. Blob-based QR region detection (`detectQrRegions`): isolates individual
//     square QR tiles regardless of desk borders, clipped fiducials, tilt, or
//     camera zoom level, bypassing jsQR's multi-symbol blind spot.
//  4. Sparse fallback (`scanAllQrCodes`) for single-tile close-ups.

import jsQR from "jsqr";
import { scanAllQrCodes, cropRgba } from "./qrTile";
import { unpackTileHeader, TILE_HEADER_BYTES, deriveBlockDataCount, reconstructBlock, InvalidTileError } from "./protocol";
import { DENSITY_PROFILES, PAGE_SIZES, LAYOUT, computeGridLayout } from "./density";
import { decryptWithPassphrase, sha256, WrongPassphraseError } from "./crypto";
import { computeErrorMap, type ErrorMapResult, type ModulePosition } from "./errorMap";
import { unpackEnvelope, Compression, type ContentTypeValue } from "./envelope";
import { inflateBytes } from "./compress";
import { findFiducials, rectifyPage, detectQrRegions } from "./fiducials";
import type { Quad } from "./homography";
import type { QrEccLevel } from "./qrCapacity";
import type { TileHeader, PageSizeMm } from "./types";

const VERSION_TO_ECC = new Map<number, QrEccLevel>(
  Object.values(DENSITY_PROFILES).map((p) => [p.qrVersion, p.qrEcc]),
);

export interface TileErrorStats {
  totalModules: number;
  mismatchedModules: number;
  errorRate: number;
}

export interface TileVisual {
  crop: { data: Uint8ClampedArray; width: number; height: number };
  quad: Quad;
  moduleCount: number;
  mismatchPositions: ModulePosition[];
  blockIndex: number;
  localShardIndex: number;
}

export interface LocatedTile {
  header: TileHeader;
  shardData: Uint8Array;
  errorStats?: TileErrorStats;
  visual?: TileVisual;
}

function unpackIfValid(bytes: Uint8Array): { header: TileHeader; shardData: Uint8Array } | null {
  try {
    const header = unpackTileHeader(bytes);
    return { header, shardData: bytes.slice(TILE_HEADER_BYTES) };
  } catch (e) {
    if (e instanceof InvalidTileError) return null;
    throw e;
  }
}

function tryComputeDiagnostics(
  crop: { data: Uint8ClampedArray; width: number; height: number },
  quad: Quad,
  decodedBytes: Uint8Array,
  version: number,
  ecc: QrEccLevel | undefined,
  blockIndex: number,
  localShardIndex: number,
): { errorStats: TileErrorStats; visual?: TileVisual } | undefined {
  if (!ecc) return undefined;
  let result: ErrorMapResult;
  try {
    result = computeErrorMap(crop, quad, decodedBytes, version, ecc);
  } catch {
    return undefined;
  }
  const errorStats: TileErrorStats = {
    totalModules: result.totalModules,
    mismatchedModules: result.mismatchedModules.length,
    errorRate: result.errorRate,
  };
  if (result.mismatchedModules.length === 0) return { errorStats };
  return {
    errorStats,
    visual: {
      crop,
      quad,
      moduleCount: Math.round(Math.sqrt(result.totalModules)),
      mismatchPositions: result.mismatchedModules,
      blockIndex,
      localShardIndex,
    },
  };
}

const ASPECT_RATIO_TOLERANCE = 0.15;

function locateTilesForPage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  page: PageSizeMm,
): LocatedTile[] {
  const pxPerMm = width / page.widthMm;
  let best: LocatedTile[] = [];

  for (const profile of Object.values(DENSITY_PROFILES)) {
    const grid = computeGridLayout(profile, page);
    const cellPx = Math.round(profile.tileSizeMm * pxPerMm);
    const marginPx = Math.round(LAYOUT.marginMm * pxPerMm);
    const headerPx = Math.round(LAYOUT.headerStripMm * pxPerMm);
    const originX = marginPx;
    const originY = marginPx + headerPx;

    const found: LocatedTile[] = [];
    for (let row = 0; row < grid.rows; row++) {
      for (let col = 0; col < grid.cols; col++) {
        const cx = originX + col * cellPx;
        const cy = originY + row * cellPx;
        if (cx + cellPx > width || cy + cellPx > height) continue;
        const crop = cropRgba(rgba, width, height, cx, cy, cellPx, cellPx);
        if (crop.width < 21 || crop.height < 21) continue;
        const result = jsQR(crop.data, crop.width, crop.height, { inversionAttempts: "dontInvert" });
        if (!result) continue;
        const decodedBytes = new Uint8Array(result.binaryData);
        const parsed = unpackIfValid(decodedBytes);
        if (!parsed) continue;

        const quad: Quad = {
          topLeft: result.location.topLeftCorner,
          topRight: result.location.topRightCorner,
          bottomRight: result.location.bottomRightCorner,
          bottomLeft: result.location.bottomLeftCorner,
        };
        const diagnostics = tryComputeDiagnostics(
          crop,
          quad,
          decodedBytes,
          profile.qrVersion,
          profile.qrEcc,
          parsed.header.blockIndex,
          parsed.header.localShardIndex,
        );
        found.push({ ...parsed, ...diagnostics });
      }
    }
    if (found.length > best.length) best = found;
  }
  return best;
}

export function locateTilesByKnownGrid(rgba: Uint8ClampedArray, width: number, height: number): LocatedTile[] {
  const imageAspect = width / height;
  let best: LocatedTile[] = [];

  for (const page of Object.values(PAGE_SIZES)) {
    const pageAspect = page.widthMm / page.heightMm;
    if (Math.abs(imageAspect - pageAspect) / pageAspect > ASPECT_RATIO_TOLERANCE) continue;
    const found = locateTilesForPage(rgba, width, height, page);
    if (found.length > best.length) best = found;
  }
  return best;
}

/** Isolates each QR-like blob in the image and runs jsQR on each crop individually. */
export function locateTilesByRegions(rgba: Uint8ClampedArray, width: number, height: number): LocatedTile[] {
  const regions = detectQrRegions(rgba, width, height);
  const found: LocatedTile[] = [];
  for (const r of regions) {
    const crop = cropRgba(rgba, width, height, r.x, r.y, r.width, r.height);
    if (crop.width < 21 || crop.height < 21) continue;
    const res = jsQR(crop.data, crop.width, crop.height, { inversionAttempts: "dontInvert" });
    if (!res) continue;
    const decodedBytes = new Uint8Array(res.binaryData);
    const parsed = unpackIfValid(decodedBytes);
    if (!parsed) continue;

    const quad: Quad = {
      topLeft: res.location.topLeftCorner,
      topRight: res.location.topRightCorner,
      bottomRight: res.location.bottomRightCorner,
      bottomLeft: res.location.bottomLeftCorner,
    };
    const diagnostics = tryComputeDiagnostics(
      crop,
      quad,
      decodedBytes,
      res.version,
      VERSION_TO_ECC.get(res.version),
      parsed.header.blockIndex,
      parsed.header.localShardIndex,
    );
    found.push({ ...parsed, ...diagnostics });
  }
  return found;
}

function locateSparseInRegion(rgba: Uint8ClampedArray, width: number, height: number): LocatedTile[] {
  const sparse: LocatedTile[] = [];
  for (const scanned of scanAllQrCodes(rgba, width, height)) {
    const parsed = unpackIfValid(scanned.bytes);
    if (!parsed) continue;

    const xs = [
      scanned.location.topLeftCorner.x,
      scanned.location.topRightCorner.x,
      scanned.location.bottomLeftCorner.x,
      scanned.location.bottomRightCorner.x,
    ];
    const ys = [
      scanned.location.topLeftCorner.y,
      scanned.location.topRightCorner.y,
      scanned.location.bottomLeftCorner.y,
      scanned.location.bottomRightCorner.y,
    ];
    const pad = 6;
    const minX = Math.max(0, Math.floor(Math.min(...xs)) - pad);
    const minY = Math.max(0, Math.floor(Math.min(...ys)) - pad);
    const maxX = Math.min(width, Math.ceil(Math.max(...xs)) + pad);
    const maxY = Math.min(height, Math.ceil(Math.max(...ys)) + pad);
    const crop = cropRgba(rgba, width, height, minX, minY, maxX - minX, maxY - minY);
    const tileQuad: Quad = {
      topLeft: { x: scanned.location.topLeftCorner.x - minX, y: scanned.location.topLeftCorner.y - minY },
      topRight: { x: scanned.location.topRightCorner.x - minX, y: scanned.location.topRightCorner.y - minY },
      bottomRight: { x: scanned.location.bottomRightCorner.x - minX, y: scanned.location.bottomRightCorner.y - minY },
      bottomLeft: { x: scanned.location.bottomLeftCorner.x - minX, y: scanned.location.bottomLeftCorner.y - minY },
    };

    const diagnostics = tryComputeDiagnostics(
      crop,
      tileQuad,
      scanned.bytes,
      scanned.version,
      VERSION_TO_ECC.get(scanned.version),
      parsed.header.blockIndex,
      parsed.header.localShardIndex,
    );
    sparse.push({ ...parsed, ...diagnostics });
  }
  return sparse;
}

/**
 * Tries direct known-grid slicing, fiducial perspective rectification,
 * region-blob isolation (rescues desk-border/cropped/clipped-fiducial photos),
 * and sparse scanning, then merges all unique tiles.
 */
export function locateAllTiles(rgba: Uint8ClampedArray, width: number, height: number): LocatedTile[] {
  const directGridTiles = locateTilesByKnownGrid(rgba, width, height);

  let rectifiedTiles: LocatedTile[] = [];
  const quad = findFiducials(rgba, width, height);
  if (quad) {
    const avgW =
      (Math.hypot(quad.topRight.x - quad.topLeft.x, quad.topRight.y - quad.topLeft.y) +
        Math.hypot(quad.bottomRight.x - quad.bottomLeft.x, quad.bottomRight.y - quad.bottomLeft.y)) /
      2;
    const avgH =
      (Math.hypot(quad.bottomLeft.x - quad.topLeft.x, quad.bottomLeft.y - quad.topLeft.y) +
        Math.hypot(quad.bottomRight.x - quad.topRight.x, quad.bottomRight.y - quad.topRight.y)) /
      2;
    const quadAspect = avgH > 0 ? avgW / avgH : 0.75;
    const orderedPages = [...Object.values(PAGE_SIZES)].sort(
      (a, b) => Math.abs(a.widthMm / a.heightMm - quadAspect) - Math.abs(b.widthMm / b.heightMm - quadAspect),
    );

    for (const page of orderedPages) {
      const rect = rectifyPage(rgba, width, height, quad, page);
      const found = locateTilesForPage(rect.data, rect.width, rect.height, page);
      if (found.length > rectifiedTiles.length) rectifiedTiles = found;
      if (rectifiedTiles.length >= 4) break;
    }
  }

  // If full-page paths found few/no tiles (e.g. photo with desk border, cropped sheet, or clipped fiducials),
  // isolate each QR blob directly so jsQR sees one symbol per crop.
  const bestFullPage = Math.max(directGridTiles.length, rectifiedTiles.length);
  const regionTiles = bestFullPage < 4 ? locateTilesByRegions(rgba, width, height) : [];
  const sparse = bestFullPage === 0 && regionTiles.length === 0 ? locateSparseInRegion(rgba, width, height) : [];

  const merged = new Map<string, LocatedTile>();
  const primary = rectifiedTiles.length >= directGridTiles.length ? rectifiedTiles : directGridTiles;
  const secondary = rectifiedTiles.length >= directGridTiles.length ? directGridTiles : rectifiedTiles;
  for (const t of [...sparse, ...regionTiles, ...secondary, ...primary]) {
    merged.set(`${t.header.docId}:${t.header.blockIndex}:${t.header.localShardIndex}`, t);
  }
  return [...merged.values()];
}

// ---------------------------------------------------------------------------

export type DecodeProgress =
  | { status: "empty" }
  | { status: "collecting"; docId: number; blocksComplete: number; blocksTotal: number; tilesCollected: number };

export class HashMismatchError extends Error {
  constructor() {
    super(
      "Reconstructed data doesn't match its expected checksum - the document is corrupted beyond what redundancy could recover, or tiles from two different documents got mixed together.",
    );
    this.name = "HashMismatchError";
  }
}

export interface BlockStats {
  blockIndex: number;
  k: number;
  m: number;
  n: number;
  received: number;
  dataShardsMissing: number;
  spareShards: number;
  status: "incomplete" | "perfect" | "recovered" | "at-limit";
}

export interface DiagnosticsReport {
  blocks: BlockStats[];
  perfectScan: boolean;
  worstBlockMarginUsedPct: number;
  totalTilesRead: number;
  totalTilesPossible: number;
  tilesWithBitErrorStats: number;
  tilesWithBitErrors: number;
  averageBitErrorRate: number;
  worstTileBitErrorRate: number;
}

export class DecodeSession {
  private docId: number | null = null;
  private sampleHeader: TileHeader | null = null;
  private blocks = new Map<number, Map<number, Uint8Array>>();
  private blockParityCounts = new Map<number, number>();
  private ignoredForeignTiles = 0;

  private errorStatsByKey = new Map<string, TileErrorStats>();
  private visualsByKey = new Map<string, TileVisual & { errorRate: number }>();
  private static readonly MAX_RETAINED_VISUALS = 30;

  addImage(rgba: Uint8ClampedArray, width: number, height: number): number {
    const tiles = locateAllTiles(rgba, width, height);
    let added = 0;
    for (const tile of tiles) {
      if (this.addTile(tile)) added++;
    }
    return added;
  }

  /**
   * Live camera frame entry point: runs region-blob isolation + sparse scan
   * (fast and zoom-independent), plus fiducial rectification if all 4 corners
   * are in view.
   */
  addCameraFrame(rgba: Uint8ClampedArray, width: number, height: number): number {
    let added = 0;
    for (const tile of locateTilesByRegions(rgba, width, height)) {
      if (this.addTile(tile)) added++;
    }
    if (added > 0) return added;

    // Fallback to full locateAllTiles (fiducials / known grid / sparse)
    return this.addImage(rgba, width, height);
  }

  private addTile(tile: LocatedTile): boolean {
    if (this.docId === null) {
      this.docId = tile.header.docId;
      this.sampleHeader = tile.header;
    } else if (tile.header.docId !== this.docId) {
      this.ignoredForeignTiles++;
      return false;
    }

    if (!this.blockParityCounts.has(tile.header.blockIndex)) {
      this.blockParityCounts.set(tile.header.blockIndex, tile.header.localParityCount);
    }

    if (!this.blocks.has(tile.header.blockIndex)) {
      this.blocks.set(tile.header.blockIndex, new Map());
    }
    const block = this.blocks.get(tile.header.blockIndex)!;
    const isNew = !block.has(tile.header.localShardIndex);
    block.set(tile.header.localShardIndex, tile.shardData);

    const key = `${tile.header.blockIndex}:${tile.header.localShardIndex}`;
    if (tile.errorStats) this.errorStatsByKey.set(key, tile.errorStats);
    if (tile.visual) this.recordVisual(key, tile.visual, tile.errorStats?.errorRate ?? 0);

    return isNew;
  }

  private recordVisual(key: string, visual: TileVisual, errorRate: number): void {
    this.visualsByKey.set(key, { ...visual, errorRate });
    if (this.visualsByKey.size > DecodeSession.MAX_RETAINED_VISUALS) {
      let minKey: string | null = null;
      let minRate = Infinity;
      for (const [k, v] of this.visualsByKey) {
        if (v.errorRate < minRate) {
          minRate = v.errorRate;
          minKey = k;
        }
      }
      if (minKey) this.visualsByKey.delete(minKey);
    }
  }

  getIgnoredForeignTileCount(): number {
    return this.ignoredForeignTiles;
  }

  progress(): DecodeProgress {
    if (!this.sampleHeader) return { status: "empty" };
    const sample = this.sampleHeader;
    const totalDataShards = Math.max(1, Math.ceil(sample.totalPayloadLength / sample.shardPayloadSize));
    const numBlocks = Math.max(1, Math.ceil(totalDataShards / sample.blockSize));

    let blocksComplete = 0;
    let tilesCollected = 0;
    for (const [, shards] of this.blocks) tilesCollected += shards.size;
    for (let blockIndex = 0; blockIndex < numBlocks; blockIndex++) {
      const k = deriveBlockDataCount({ ...sample, blockIndex });
      const have = this.blocks.get(blockIndex)?.size ?? 0;
      if (have >= k) blocksComplete++;
    }

    return { status: "collecting", docId: sample.docId, blocksComplete, blocksTotal: numBlocks, tilesCollected };
  }

  isReadyToReconstruct(): boolean {
    const p = this.progress();
    return p.status === "collecting" && p.blocksComplete === p.blocksTotal;
  }

  getDiagnostics(): DiagnosticsReport | null {
    if (!this.sampleHeader) return null;
    const sample = this.sampleHeader;
    const totalDataShards = Math.max(1, Math.ceil(sample.totalPayloadLength / sample.shardPayloadSize));
    const numBlocks = Math.max(1, Math.ceil(totalDataShards / sample.blockSize));

    const blocks: BlockStats[] = [];
    for (let blockIndex = 0; blockIndex < numBlocks; blockIndex++) {
      const k = deriveBlockDataCount({ ...sample, blockIndex });
      const m = this.blockParityCounts.get(blockIndex) ?? 0;
      const receivedMap = this.blocks.get(blockIndex);
      const received = receivedMap?.size ?? 0;
      let dataShardsMissing = 0;
      for (let i = 0; i < k; i++) {
        if (!receivedMap?.has(i)) dataShardsMissing++;
      }
      const spareShards = received >= k ? received - k : 0;

      let status: BlockStats["status"];
      if (received < k) status = "incomplete";
      else if (dataShardsMissing === 0) status = "perfect";
      else if (spareShards === 0) status = "at-limit";
      else status = "recovered";

      blocks.push({ blockIndex, k, m, n: k + m, received, dataShardsMissing, spareShards, status });
    }

    const perfectScan = blocks.every((b) => b.dataShardsMissing === 0);
    const worstBlockMarginUsedPct = Math.max(
      0,
      ...blocks.map((b) => (b.m > 0 ? (b.dataShardsMissing / b.m) * 100 : b.dataShardsMissing > 0 ? 100 : 0)),
    );

    const allErrorStats = [...this.errorStatsByKey.values()];
    const tilesWithBitErrors = allErrorStats.filter((s) => s.mismatchedModules > 0).length;
    const averageBitErrorRate =
      allErrorStats.length > 0 ? allErrorStats.reduce((sum, s) => sum + s.errorRate, 0) / allErrorStats.length : 0;
    const worstTileBitErrorRate =
      allErrorStats.length > 0 ? Math.max(...allErrorStats.map((s) => s.errorRate)) : 0;

    return {
      blocks,
      perfectScan,
      worstBlockMarginUsedPct,
      totalTilesRead: blocks.reduce((sum, b) => sum + b.received, 0),
      totalTilesPossible: blocks.reduce((sum, b) => sum + b.n, 0),
      tilesWithBitErrorStats: allErrorStats.length,
      tilesWithBitErrors,
      averageBitErrorRate,
      worstTileBitErrorRate,
    };
  }

  getWorstTiles(limit = 8): (TileVisual & { errorRate: number })[] {
    return [...this.visualsByKey.values()].sort((a, b) => b.errorRate - a.errorRate).slice(0, limit);
  }

  reconstructCiphertext(): { bytes: Uint8Array; encrypted: boolean } {
    if (!this.sampleHeader) throw new Error("No tiles collected yet");
    const sample = this.sampleHeader;
    const totalDataShards = Math.max(1, Math.ceil(sample.totalPayloadLength / sample.shardPayloadSize));
    const numBlocks = Math.max(1, Math.ceil(totalDataShards / sample.blockSize));

    const dataChunks: Uint8Array[] = [];
    for (let blockIndex = 0; blockIndex < numBlocks; blockIndex++) {
      const k = deriveBlockDataCount({ ...sample, blockIndex });
      const received = this.blocks.get(blockIndex);
      if (!received || received.size < k) {
        throw new Error(`Not enough tiles for block ${blockIndex}: have ${received?.size ?? 0}, need ${k}`);
      }
      const m = this.blockParityCounts.get(blockIndex) ?? sample.localParityCount;
      const recovered = reconstructBlock(received, k, m);
      dataChunks.push(...recovered);
    }

    const full = new Uint8Array(dataChunks.length * sample.shardPayloadSize);
    dataChunks.forEach((chunk, i) => full.set(chunk, i * sample.shardPayloadSize));
    return { bytes: full.slice(0, sample.totalPayloadLength), encrypted: sample.encrypted };
  }

  getExpectedHashPrefix(): Uint8Array | null {
    return this.sampleHeader?.payloadHashPrefix ?? null;
  }
}

export interface FinishDecodeResult {
  contentType: ContentTypeValue;
  filename: string | null;
  content: Uint8Array;
  compressed: boolean;
}

export async function finishDecode(session: DecodeSession, passphrase: string | null): Promise<FinishDecodeResult> {
  const { bytes, encrypted } = session.reconstructCiphertext();
  const expectedPrefix = session.getExpectedHashPrefix();
  const actualHash = await sha256(bytes);
  if (!expectedPrefix || !bytesEqual(actualHash.slice(0, 8), expectedPrefix)) {
    throw new HashMismatchError();
  }

  let envelopeBytes: Uint8Array;
  if (!encrypted) {
    envelopeBytes = bytes;
  } else {
    if (!passphrase) {
      throw new Error("This document is encrypted - a passphrase is required.");
    }
    try {
      envelopeBytes = await decryptWithPassphrase(bytes, passphrase);
    } catch (e) {
      if (e instanceof WrongPassphraseError) throw e;
      throw new WrongPassphraseError();
    }
  }

  const envelope = unpackEnvelope(envelopeBytes);
  const compressed = envelope.compression === Compression.DEFLATE;
  const content = compressed ? await inflateBytes(envelope.content) : envelope.content;
  return { contentType: envelope.contentType, filename: envelope.filename, content, compressed };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
