import { describe, it, expect } from "vitest";
import {
  packTileHeader,
  unpackTileHeader,
  InvalidTileError,
  TILE_HEADER_BYTES,
  randomDocId,
  computeBlockSize,
  planBlockSizing,
  summarizeChunking,
  buildTilePlans,
  deriveBlockDataCount,
  reconstructBlock,
} from "../../src/core/protocol";
import { FORMAT_VERSION, type TileHeader } from "../../src/core/types";
import { sha256 } from "../../src/core/crypto";

function sampleHeader(overrides: Partial<TileHeader> = {}): TileHeader {
  return {
    formatVersion: FORMAT_VERSION,
    encrypted: true,
    docId: 0xdeadbeef,
    totalPayloadLength: 12345,
    shardPayloadSize: 100,
    blockSize: 170,
    blockIndex: 2,
    localShardIndex: 7,
    localParityCount: 40,
    payloadHashPrefix: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    ...overrides,
  };
}

describe("tile header pack/unpack", () => {
  it("round-trips all fields exactly", () => {
    const header = sampleHeader();
    const packed = packTileHeader(header);
    expect(packed.length).toBe(TILE_HEADER_BYTES);
    const unpacked = unpackTileHeader(packed);
    expect(unpacked).toEqual(header);
  });

  it("round-trips the unencrypted flag correctly", () => {
    const header = sampleHeader({ encrypted: false });
    const unpacked = unpackTileHeader(packTileHeader(header));
    expect(unpacked.encrypted).toBe(false);
  });

  it("rejects tiles with a bad magic byte", () => {
    const packed = packTileHeader(sampleHeader());
    packed[0] = 0x00;
    expect(() => unpackTileHeader(packed)).toThrow(InvalidTileError);
  });

  it("rejects tiles from an unsupported format version", () => {
    const packed = packTileHeader(sampleHeader());
    packed[1] = 99;
    expect(() => unpackTileHeader(packed)).toThrow(/format version/i);
  });

  it("rejects truncated tiles", () => {
    const packed = packTileHeader(sampleHeader()).slice(0, 10);
    expect(() => unpackTileHeader(packed)).toThrow(InvalidTileError);
  });

  it("survives a docId at the top of the uint32 range", () => {
    const header = sampleHeader({ docId: 0xffffffff });
    const unpacked = unpackTileHeader(packTileHeader(header));
    expect(unpacked.docId).toBe(0xffffffff);
  });
});

describe("randomDocId", () => {
  it("produces different ids across calls", () => {
    const ids = new Set(Array.from({ length: 20 }, () => randomDocId()));
    expect(ids.size).toBeGreaterThan(15); // allow for astronomically unlikely collision
  });
});

describe("block sizing", () => {
  it("keeps k+m within the GF(256) 255-shard cap for any parity ratio", () => {
    for (const ratio of [0, 0.1, 0.25, 0.4, 0.5, 1.0]) {
      const blockSize = computeBlockSize(ratio);
      const m = Math.ceil(blockSize * ratio);
      expect(blockSize + m).toBeLessThanOrEqual(255);
    }
  });

  it("splits a large document into multiple blocks", () => {
    const blockSize = computeBlockSize(0.3); // ~196
    const totalDataShards = blockSize * 3 + 10; // spans 4 blocks
    const blocks = planBlockSizing(totalDataShards, blockSize, 0.3);
    expect(blocks.length).toBe(4);
    expect(blocks.reduce((sum, b) => sum + b.k, 0)).toBe(totalDataShards);
    expect(blocks[blocks.length - 1].k).toBe(10);
  });

  it("a single small document fits in one block", () => {
    const summary = summarizeChunking(500, 100, 0.4);
    expect(summary.blocks.length).toBe(1);
    expect(summary.totalDataShards).toBe(5);
  });
});

describe("buildTilePlans + reconstructBlock integration", () => {
  it("produces tiles that reconstruct the exact original payload", async () => {
    const payload = new TextEncoder().encode(
      "A".repeat(50) + "The paper backup format survives torn corners.".repeat(20),
    );
    const hash = await sha256(payload);
    const docId = randomDocId();

    const tiles = buildTilePlans(payload, {
      docId,
      shardPayloadSize: 80,
      parityRatio: 0.4,
      encrypted: false,
      payloadHash: hash,
    });

    expect(tiles.length).toBeGreaterThan(0);
    for (const t of tiles) {
      expect(t.shardData.length).toBe(80);
      expect(t.header.docId).toBe(docId);
    }

    // Simulate scanning: drop a random ~30% of tiles (within each block's parity budget) and reconstruct.
    const byBlock = new Map<number, { k: number; m: number; shards: Map<number, Uint8Array> }>();
    for (const t of tiles) {
      if (!byBlock.has(t.header.blockIndex)) {
        byBlock.set(t.header.blockIndex, {
          k: deriveBlockDataCount(t.header),
          m: t.header.localParityCount,
          shards: new Map(),
        });
      }
      byBlock.get(t.header.blockIndex)!.shards.set(t.header.localShardIndex, t.shardData);
    }

    const reconstructedChunks: Uint8Array[] = [];
    for (const [, block] of [...byBlock.entries()].sort((a, b) => a[0] - b[0])) {
      // drop every 3rd shard, but never more than m of them
      const toDrop = Math.min(block.m, Math.floor(block.shards.size / 3));
      let dropped = 0;
      for (const key of [...block.shards.keys()]) {
        if (dropped >= toDrop) break;
        block.shards.delete(key);
        dropped++;
      }
      const recovered = reconstructBlock(block.shards, block.k, block.m);
      reconstructedChunks.push(...recovered);
    }

    const full = new Uint8Array(reconstructedChunks.length * 80);
    reconstructedChunks.forEach((c, i) => full.set(c, i * 80));
    const recoveredPayload = full.slice(0, payload.length);

    expect(new TextDecoder().decode(recoveredPayload)).toBe(new TextDecoder().decode(payload));
  });

  it("spans multiple erasure-coding blocks for a document larger than 255 shards", async () => {
    const shardPayloadSize = 20;
    const blockSize = computeBlockSize(0.3);
    const payload = new Uint8Array(shardPayloadSize * (blockSize * 2 + 5)).fill(0x42);
    const hash = await sha256(payload);
    const tiles = buildTilePlans(payload, {
      docId: randomDocId(),
      shardPayloadSize,
      parityRatio: 0.3,
      encrypted: false,
      payloadHash: hash,
    });
    const blockIndices = new Set(tiles.map((t) => t.header.blockIndex));
    expect(blockIndices.size).toBe(3);
  });
});
