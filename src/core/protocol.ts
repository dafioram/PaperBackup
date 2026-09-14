// The document -> shards -> tiles pipeline.
//
// A document is: [payload bytes] -> split into fixed-size data shards ->
// grouped into erasure-coding "blocks" of at most MAX_SHARDS_PER_BLOCK
// (GF(256) caps a single Reed-Solomon block at 255 total shards, so large
// documents span multiple independent blocks) -> each block gets parity
// shards added -> every shard becomes exactly one QR tile, prefixed with
// a small fixed-size header so the decoder can make sense of tiles
// regardless of the order or combination it happens to read them in.

import { encodeParity, reconstructData, MAX_SHARDS_PER_BLOCK } from "./reedSolomon";
import { FORMAT_VERSION, MAGIC_BYTE, TILE_FLAG_ENCRYPTED, type TileHeader, type TilePlan } from "./types";

export const TILE_HEADER_BYTES = 29;

export function packTileHeader(h: TileHeader): Uint8Array {
  if (h.payloadHashPrefix.length !== 8) {
    throw new Error("packTileHeader: payloadHashPrefix must be exactly 8 bytes");
  }
  const buf = new ArrayBuffer(TILE_HEADER_BYTES);
  const view = new DataView(buf);
  let offset = 0;
  view.setUint8(offset, MAGIC_BYTE); offset += 1;
  view.setUint8(offset, h.formatVersion); offset += 1;
  view.setUint8(offset, h.encrypted ? TILE_FLAG_ENCRYPTED : 0); offset += 1;
  view.setUint8(offset, 0); offset += 1; // reserved
  view.setUint32(offset, h.docId, false); offset += 4;
  view.setUint32(offset, h.totalPayloadLength, false); offset += 4;
  view.setUint16(offset, h.shardPayloadSize, false); offset += 2;
  view.setUint16(offset, h.blockSize, false); offset += 2;
  view.setUint8(offset, h.blockIndex); offset += 1;
  view.setUint16(offset, h.localShardIndex, false); offset += 2;
  view.setUint16(offset, h.localParityCount, false); offset += 2;
  const bytes = new Uint8Array(buf);
  bytes.set(h.payloadHashPrefix, offset);
  return bytes;
}

export class InvalidTileError extends Error {}

export function unpackTileHeader(bytes: Uint8Array): TileHeader {
  if (bytes.length < TILE_HEADER_BYTES) {
    throw new InvalidTileError(`Tile too short: expected at least ${TILE_HEADER_BYTES} header bytes, got ${bytes.length}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const magic = view.getUint8(offset); offset += 1;
  if (magic !== MAGIC_BYTE) {
    throw new InvalidTileError("Not a recognized tile: bad magic byte (this QR code isn't part of this format)");
  }
  const formatVersion = view.getUint8(offset); offset += 1;
  if (formatVersion !== FORMAT_VERSION) {
    throw new InvalidTileError(
      `Unsupported format version ${formatVersion} (this reader supports version ${FORMAT_VERSION})`,
    );
  }
  const flags = view.getUint8(offset); offset += 1;
  offset += 1; // reserved
  const docId = view.getUint32(offset, false); offset += 4;
  const totalPayloadLength = view.getUint32(offset, false); offset += 4;
  const shardPayloadSize = view.getUint16(offset, false); offset += 2;
  const blockSize = view.getUint16(offset, false); offset += 2;
  const blockIndex = view.getUint8(offset); offset += 1;
  const localShardIndex = view.getUint16(offset, false); offset += 2;
  const localParityCount = view.getUint16(offset, false); offset += 2;
  const payloadHashPrefix = bytes.slice(offset, offset + 8);

  return {
    formatVersion,
    encrypted: (flags & TILE_FLAG_ENCRYPTED) !== 0,
    docId,
    totalPayloadLength,
    shardPayloadSize,
    blockSize,
    blockIndex,
    localShardIndex,
    localParityCount,
    payloadHashPrefix,
  };
}

export function randomDocId(): number {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return new DataView(bytes.buffer).getUint32(0, false);
}

/** Largest number of data shards a block can hold while keeping k+m <= 255. */
export function computeBlockSize(parityRatio: number): number {
  const size = Math.floor(MAX_SHARDS_PER_BLOCK / (1 + parityRatio));
  return Math.max(1, Math.min(size, 220));
}

export interface BlockSizing {
  blockIndex: number;
  k: number;
  m: number;
}

/** Splits `totalDataShards` data shards into blocks of at most `blockSize`, each with its own parity count. */
export function planBlockSizing(totalDataShards: number, blockSize: number, parityRatio: number): BlockSizing[] {
  const numBlocks = Math.max(1, Math.ceil(totalDataShards / blockSize));
  const blocks: BlockSizing[] = [];
  for (let i = 0; i < numBlocks; i++) {
    const k = i < numBlocks - 1 ? blockSize : totalDataShards - blockSize * (numBlocks - 1);
    const m = Math.max(1, Math.ceil(k * parityRatio));
    blocks.push({ blockIndex: i, k, m });
  }
  return blocks;
}

/** Given a block's header fields, derives how many DATA shards (k) belong to that block. */
export function deriveBlockDataCount(header: Pick<TileHeader, "totalPayloadLength" | "shardPayloadSize" | "blockSize" | "blockIndex">): number {
  const totalDataShards = Math.max(1, Math.ceil(header.totalPayloadLength / header.shardPayloadSize));
  const numBlocks = Math.max(1, Math.ceil(totalDataShards / header.blockSize));
  if (header.blockIndex < numBlocks - 1) return header.blockSize;
  return totalDataShards - header.blockSize * (numBlocks - 1);
}

export interface ChunkingSummary {
  shardPayloadSize: number;
  blockSize: number;
  totalDataShards: number;
  totalParityShards: number;
  totalShards: number;
  blocks: BlockSizing[];
}

export function summarizeChunking(totalPayloadLength: number, shardPayloadSize: number, parityRatio: number): ChunkingSummary {
  const totalDataShards = Math.max(1, Math.ceil(totalPayloadLength / shardPayloadSize));
  const blockSize = computeBlockSize(parityRatio);
  const blocks = planBlockSizing(totalDataShards, blockSize, parityRatio);
  const totalParityShards = blocks.reduce((sum, b) => sum + b.m, 0);
  return {
    shardPayloadSize,
    blockSize,
    totalDataShards,
    totalParityShards,
    totalShards: totalDataShards + totalParityShards,
    blocks,
  };
}

function sliceIntoShards(payload: Uint8Array, shardPayloadSize: number, count: number): Uint8Array[] {
  const shards: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const shard = new Uint8Array(shardPayloadSize);
    const start = i * shardPayloadSize;
    const chunk = payload.subarray(start, Math.min(start + shardPayloadSize, payload.length));
    shard.set(chunk);
    shards.push(shard);
  }
  return shards;
}

/**
 * Full encode-side pipeline: payload bytes -> data shards -> per-block
 * parity -> a flat, page-order list of tile plans (header + shard bytes)
 * ready to be rendered as QR codes.
 */
export function buildTilePlans(
  payload: Uint8Array,
  opts: { docId: number; shardPayloadSize: number; parityRatio: number; encrypted: boolean; payloadHash: Uint8Array },
): TilePlan[] {
  const summary = summarizeChunking(payload.length, opts.shardPayloadSize, opts.parityRatio);
  const allDataShards = sliceIntoShards(payload, opts.shardPayloadSize, summary.totalDataShards);
  const hashPrefix = opts.payloadHash.slice(0, 8);

  const tiles: TilePlan[] = [];
  for (const block of summary.blocks) {
    const start = block.blockIndex * summary.blockSize;
    const blockData = allDataShards.slice(start, start + block.k);
    const parity = encodeParity(blockData, block.m);
    const shardsInOrder = [...blockData, ...parity];

    shardsInOrder.forEach((shardData, localShardIndex) => {
      const header: TileHeader = {
        formatVersion: FORMAT_VERSION,
        encrypted: opts.encrypted,
        docId: opts.docId,
        totalPayloadLength: payload.length,
        shardPayloadSize: opts.shardPayloadSize,
        blockSize: summary.blockSize,
        blockIndex: block.blockIndex,
        localShardIndex,
        localParityCount: block.m,
        payloadHashPrefix: hashPrefix,
      };
      tiles.push({ header, shardData });
    });
  }
  return tiles;
}

export function totalDataShardsFor(totalPayloadLength: number, shardPayloadSize: number): number {
  return Math.max(1, Math.ceil(totalPayloadLength / shardPayloadSize));
}

export function numBlocksFor(totalDataShards: number, blockSize: number): number {
  return Math.max(1, Math.ceil(totalDataShards / blockSize));
}

/**
 * Reconstructs one block's data shards from whatever shards were received
 * for it. `received` maps localShardIndex -> shard bytes. `k` and `m` are
 * this block's data/parity counts (m comes from any tile's header for the
 * block, since it's constant across the block). Throws if fewer than k
 * shards are present - callers should check `received.size >= k` first.
 */
export function reconstructBlock(received: Map<number, Uint8Array>, k: number, m: number): Uint8Array[] {
  const n = k + m;
  const sparse: (Uint8Array | undefined)[] = new Array(n).fill(undefined);
  for (const [localIndex, data] of received) {
    if (localIndex < n) sparse[localIndex] = data;
  }
  return reconstructData(sparse, k);
}
