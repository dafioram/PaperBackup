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

import jsQR from "jsqr";
import { scanAllQrCodes, cropRgba } from "./qrTile";
import { unpackTileHeader, TILE_HEADER_BYTES, deriveBlockDataCount, reconstructBlock, InvalidTileError } from "./protocol";
import { DENSITY_PROFILES, PAGE_SIZES, LAYOUT, computeGridLayout } from "./density";
import { decryptWithPassphrase, sha256, WrongPassphraseError } from "./crypto";
import type { TileHeader } from "./types";

export interface LocatedTile {
  header: TileHeader;
  shardData: Uint8Array;
}

function unpackIfValid(bytes: Uint8Array): LocatedTile | null {
  try {
    const header = unpackTileHeader(bytes);
    return { header, shardData: bytes.slice(TILE_HEADER_BYTES) };
  } catch (e) {
    if (e instanceof InvalidTileError) return null;
    throw e;
  }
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
          const tile = unpackIfValid(new Uint8Array(result.binaryData));
          if (tile) found.push(tile);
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
  const sparse = scanAllQrCodes(rgba, width, height)
    .map((s) => unpackIfValid(s.bytes))
    .filter((t): t is LocatedTile => t !== null);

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
    return isNew;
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
  plaintext: Uint8Array;
}

/**
 * Verifies the reconstructed ciphertext's checksum, then decrypts (if
 * needed) with the given passphrase. Call only once `session.isReadyToReconstruct()`.
 */
export async function finishDecode(session: DecodeSession, passphrase: string | null): Promise<FinishDecodeResult> {
  const { bytes, encrypted } = session.reconstructCiphertext();
  const expectedPrefix = session.getExpectedHashPrefix();
  const actualHash = await sha256(bytes);
  if (!expectedPrefix || !bytesEqual(actualHash.slice(0, 8), expectedPrefix)) {
    throw new HashMismatchError();
  }

  if (!encrypted) {
    return { plaintext: bytes };
  }
  if (!passphrase) {
    throw new Error("This document is encrypted - a passphrase is required.");
  }
  try {
    const plaintext = await decryptWithPassphrase(bytes, passphrase);
    return { plaintext };
  } catch (e) {
    if (e instanceof WrongPassphraseError) throw e;
    throw new WrongPassphraseError();
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
