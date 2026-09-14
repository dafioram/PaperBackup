import { describe, it, expect } from "vitest";
import { encodeParity, reconstructData, MAX_SHARDS_PER_BLOCK } from "../../src/core/reedSolomon";

function randomShards(count: number, size: number, seed = 1): Uint8Array[] {
  let s = seed;
  const rand = () => {
    // deterministic LCG so failing tests are reproducible
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s % 256;
  };
  const shards: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const shard = new Uint8Array(size);
    for (let b = 0; b < size; b++) shard[b] = rand();
    shards.push(shard);
  }
  return shards;
}

function drop(
  full: Uint8Array[],
  missingIndices: Set<number>,
): (Uint8Array | undefined)[] {
  return full.map((s, i) => (missingIndices.has(i) ? undefined : s));
}

describe("reedSolomon", () => {
  it("no erasures: reconstruction returns the original data shards", () => {
    const k = 10;
    const data = randomShards(k, 32);
    const parity = encodeParity(data, 4);
    const all = [...data, ...parity];
    const recovered = reconstructData(all, k);
    expect(recovered).toEqual(data);
  });

  it("recovers when exactly m shards are missing (worst-case erasure count)", () => {
    const k = 12;
    const m = 5;
    const data = randomShards(k, 64, 42);
    const parity = encodeParity(data, m);
    const all = [...data, ...parity];

    // drop m shards, a mix of data and parity
    const missing = new Set([0, 3, k, k + 1, k + 2]);
    const sparse = drop(all, missing);
    const recovered = reconstructData(sparse, k);
    expect(recovered).toEqual(data);
  });

  it("recovers when ALL parity is missing but all data is present", () => {
    const k = 8;
    const data = randomShards(k, 16, 7);
    const parity = encodeParity(data, 6);
    const all = [...data, ...parity];
    const missing = new Set([k, k + 1, k + 2, k + 3, k + 4, k + 5]);
    const recovered = reconstructData(drop(all, missing), k);
    expect(recovered).toEqual(data);
  });

  it("recovers when ALL original data shards are missing (pure parity reconstruction)", () => {
    const k = 6;
    const m = 6;
    const data = randomShards(k, 20, 99);
    const parity = encodeParity(data, m);
    const all = [...data, ...parity];
    const missing = new Set([0, 1, 2, 3, 4, 5]); // every data shard gone
    const recovered = reconstructData(drop(all, missing), k);
    expect(recovered).toEqual(data);
  });

  it("throws when fewer than k shards are present", () => {
    const k = 10;
    const data = randomShards(k, 8, 3);
    const parity = encodeParity(data, 3);
    const all = [...data, ...parity];
    const missing = new Set([0, 1, 2, 3]); // only 9 of 13 present, need 10
    expect(() => reconstructData(drop(all, missing), k)).toThrow();
  });

  it("random erasure fuzzing across many trials recovers correctly", () => {
    for (let trial = 0; trial < 25; trial++) {
      const k = 5 + (trial % 20);
      const m = 2 + (trial % 6);
      const data = randomShards(k, 8 + trial, 1000 + trial);
      const parity = encodeParity(data, m);
      const all = [...data, ...parity];
      const n = k + m;

      // drop exactly m random shards
      const indices = [...Array(n).keys()];
      for (let i = indices.length - 1; i > 0; i--) {
        const j = (i * 2654435761 + trial) % (i + 1);
        [indices[i], indices[j]] = [indices[j], indices[i]];
      }
      const missing = new Set(indices.slice(0, m));

      const recovered = reconstructData(drop(all, missing), k);
      expect(recovered).toEqual(data);
    }
  });

  it("respects the GF(256) shard cap", () => {
    expect(MAX_SHARDS_PER_BLOCK).toBe(255);
    const k = 250;
    const data = randomShards(k, 4, 5);
    expect(() => encodeParity(data, 10)).toThrow(); // 250+10 > 255
  });
});
