// Decode-side orchestration.
//
// Locating tiles in an image happens two ways, tried together:
//
//  1. Known-grid slicing: this app only ever produces 6 possible page
//     layouts (3 density profiles x 2 page sizes), each with an exact,
//     precomputed grid of cell positions. For a fairly flat, page-filling
//     image (our own generated PNG, a PDF render, a decent scan, or a
//     careful whole-page phone photo) we try all 6 known layouts, slice
//     the image into that layout's cells, and decode each cell on its
//     own - one QR per crop, which is what jsQR is actually good at (it
//     gets confused and finds nothing at all when 2+ symbols are visible
//     in the same call). The layout that decodes the most cells wins.
//
//  2. Sparse fallback: for a close-up live-scan frame that only shows a
//     handful of tiles and doesn't match any full-page aspect ratio, fall
//     through to qrTile's blank-and-retry scanner.
//
// Neither of these corrects for a rotated or keystoned photo - see
// README.md's "Known limitations" section. Both assume a reasonably flat,
// reasonably page-filling capture.
//
// Every successfully-located tile also gets a bit-level error map (see
// errorMap.ts): since we know the tile's exact decoded bytes, we
// re-render the ideal module grid ourselves and diff it against what was
// actually captured. That's a real, measured error rate - not an
// estimate - and exactly which modules disagreed, which is what powers
// the "red pixel" diagnostic view and the "N% of error budget used"
// reporting in the UI.

import jsQR from "jsqr";
import { scanAllQrCodes, cropRgba } from "./qrTile";
import { unpackTileHeader, TILE_HEADER_BYTES, deriveBlockDataCount, reconstructBlock, InvalidTileError } from "./protocol";
import { DENSITY_PROFILES, PAGE_SIZES, LAYOUT, computeGridLayout } from "./density";
import { decryptWithPassphrase, sha256, WrongPassphraseError } from "./crypto";
import { computeErrorMap, type ErrorMapResult, type ModulePosition } from "./errorMap";
import { unpackEnvelope, type ContentTypeValue } from "./envelope";
import type { Quad } from "./homography";
import type { QrEccLevel } from "./qrCapacity";
import type { TileHeader } from "./types";

// Every profile uses a distinct QR version, so a decoded symbol's reported
// version unambiguously tells us which ECC level it must have used - even
// on the sparse (close-up) scanning path, which doesn't otherwise know
// which profile produced the tile it just found.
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

/**
 * Best-effort diagnostics: never lets a diagnostics failure (e.g. a
 * degenerate/near-singular homography from a barely-valid detection)
 * break the actual decode, which only needs header+shardData.
 */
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

export function locateTilesByKnownGrid(rgba: Uint8ClampedArray, width: number, height: number): LocatedTile[] {
  const imageAspect = width / height;
  let best: LocatedTile[] = [];

  for (const page of Object.values(PAGE_SIZES)) {
    const pageAspect = page.widthMm / page.heightMm;
    if (Math.abs(imageAspect - pageAspect) / pageAspect > ASPECT_RATIO_TOLERANCE) continue;

    // Self-calibrate to whatever resolution the input image actually is,
    // rather than assuming it was rendered at the profile's nominal DPI -
    // a photo's pixel dimensions have nothing to do with print DPI.
    const pxPerMm = width / page.widthMm;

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
          if (crop.width < 21 || crop.height < 21) continue; // smaller than any valid QR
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
  }
  return best;
}

/** Tries known-grid slicing (whole-page images) and sparse scanning (close-up frames), merges results. */
export function locateAllTiles(rgba: Uint8ClampedArray, width: number, height: number): LocatedTile[] {
  const gridTiles = locateTilesByKnownGrid(rgba, width, height);

  const sparse: LocatedTile[] = [];
  for (const scanned of scanAllQrCodes(rgba, width, height)) {
    const parsed = unpackIfValid(scanned.bytes);
    if (!parsed) continue;

    // scanned.location corners are in full-image coordinates; crop a small
    // margin around them and re-express the quad in the crop's own local
    // coordinate space for the homography.
    const xs = [scanned.location.topLeftCorner.x, scanned.location.topRightCorner.x, scanned.location.bottomLeftCorner.x, scanned.location.bottomRightCorner.x];
    const ys = [scanned.location.topLeftCorner.y, scanned.location.topRightCorner.y, scanned.location.bottomLeftCorner.y, scanned.location.bottomRightCorner.y];
    const pad = 6;
    const minX = Math.max(0, Math.floor(Math.min(...xs)) - pad);
    const minY = Math.max(0, Math.floor(Math.min(...ys)) - pad);
    const maxX = Math.min(width, Math.ceil(Math.max(...xs)) + pad);
    const maxY = Math.min(height, Math.ceil(Math.max(...ys)) + pad);
    const crop = cropRgba(rgba, width, height, minX, minY, maxX - minX, maxY - minY);
    const quad: Quad = {
      topLeft: { x: scanned.location.topLeftCorner.x - minX, y: scanned.location.topLeftCorner.y - minY },
      topRight: { x: scanned.location.topRightCorner.x - minX, y: scanned.location.topRightCorner.y - minY },
      bottomRight: { x: scanned.location.bottomRightCorner.x - minX, y: scanned.location.bottomRightCorner.y - minY },
      bottomLeft: { x: scanned.location.bottomLeftCorner.x - minX, y: scanned.location.bottomLeftCorner.y - minY },
    };

    const diagnostics = tryComputeDiagnostics(
      crop,
      quad,
      scanned.bytes,
      scanned.version,
      VERSION_TO_ECC.get(scanned.version),
      parsed.header.blockIndex,
      parsed.header.localShardIndex,
    );
    sparse.push({ ...parsed, ...diagnostics });
  }

  const merged = new Map<string, LocatedTile>();
  for (const t of [...gridTiles, ...sparse]) {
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
  /** How many of the k ORIGINAL data-tile positions were missing and had to be reconstructed via parity. */
  dataShardsMissing: number;
  /** How many more shards could still be lost and this block would still succeed (only meaningful once received >= k). */
  spareShards: number;
  status: "incomplete" | "perfect" | "recovered" | "at-limit";
}

export interface DiagnosticsReport {
  blocks: BlockStats[];
  /** No block needed any erasure recovery - every data tile was read directly. */
  perfectScan: boolean;
  /** Highest (dataShardsMissing / m) across all blocks, as a percentage - how close the tightest block came to failing. */
  worstBlockMarginUsedPct: number;
  totalTilesRead: number;
  totalTilesPossible: number;
  tilesWithBitErrorStats: number;
  tilesWithBitErrors: number;
  averageBitErrorRate: number;
  worstTileBitErrorRate: number;
}

/**
 * Accumulates tiles across as many images/frames as it's fed (one photo,
 * several photos, every page of a PDF, live camera frames - doesn't
 * matter), and reconstructs the original payload once enough shards from
 * every erasure-coding block have been seen. Tiles from a different docId
 * than the first one seen are ignored, so scanning two unrelated
 * documents in one session can't cross-contaminate the result.
 */
export class DecodeSession {
  private docId: number | null = null;
  private sampleHeader: TileHeader | null = null;
  private blocks = new Map<number, Map<number, Uint8Array>>();
  private blockParityCounts = new Map<number, number>();
  private ignoredForeignTiles = 0;

  private errorStatsByKey = new Map<string, TileErrorStats>();
  private visualsByKey = new Map<string, TileVisual & { errorRate: number }>();
  private static readonly MAX_RETAINED_VISUALS = 30;

  /** Feeds one image's worth of pixels in; returns how many *new* tiles it contributed. */
  addImage(rgba: Uint8ClampedArray, width: number, height: number): number {
    const tiles = locateAllTiles(rgba, width, height);
    let added = 0;
    for (const tile of tiles) {
      if (this.addTile(tile)) added++;
    }
    return added;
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

  /** Per-block and aggregate shard-margin + bit-error statistics. Meaningful any time after the first tile arrives. */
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
    const averageBitErrorRate = allErrorStats.length > 0 ? allErrorStats.reduce((sum, s) => sum + s.errorRate, 0) / allErrorStats.length : 0;
    const worstTileBitErrorRate = allErrorStats.length > 0 ? Math.max(...allErrorStats.map((s) => s.errorRate)) : 0;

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

  /** The tiles with the highest measured bit-error rate, for a "here's what was corrected" visualization. */
  getWorstTiles(limit = 8): (TileVisual & { errorRate: number })[] {
    return [...this.visualsByKey.values()].sort((a, b) => b.errorRate - a.errorRate).slice(0, limit);
  }

  /** Reconstructs the ciphertext (or plaintext, if the document wasn't encrypted). Does NOT verify the checksum - see finishDecode. */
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
}

/**
 * Verifies the reconstructed ciphertext's checksum, decrypts (if needed)
 * with the given passphrase, then unwraps the content envelope to
 * recover the content type/filename/bytes. Call only once
 * `session.isReadyToReconstruct()`.
 */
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
  return { contentType: envelope.contentType, filename: envelope.filename, content: envelope.content };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
