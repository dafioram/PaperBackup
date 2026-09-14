// Reed-Solomon erasure coding across whole shards (as opposed to QR's own
// internal RS, which protects individual pixels within one symbol).
//
// Given k data shards, produces m additional parity shards such that ANY
// k of the resulting (k + m) shards are sufficient to reconstruct the
// original k data shards - regardless of which ones are missing. This is
// what lets the reader tolerate a torn corner, a glare spot, or an entire
// missing page, as long as enough *other* tiles were read.
//
// GF(256) caps a single erasure-coding "block" at 255 total shards (see
// gf256.ts). Documents that need more shards than that are split into
// multiple independent blocks by the caller (see protocol.ts).

import { vandermondeMatrix, invertMatrix, matMul, type Matrix } from "./gf256Matrix";
import { gfMul } from "./gf256";

export const MAX_SHARDS_PER_BLOCK = 255;

/**
 * Builds the systematic (k+m) x k generator matrix: the top k rows form
 * the identity matrix (so the first k output shards equal the input
 * shards verbatim), and the bottom m rows are the parity coefficients.
 */
function buildGenerator(k: number, n: number): Matrix {
  if (k <= 0) throw new Error("buildGenerator: k must be > 0");
  if (n <= k) throw new Error("buildGenerator: n must be > k");
  if (n > MAX_SHARDS_PER_BLOCK) {
    throw new Error(`buildGenerator: n (${n}) exceeds GF(256) limit of ${MAX_SHARDS_PER_BLOCK}`);
  }
  const vandermonde = vandermondeMatrix(n, k);
  const top = vandermonde.slice(0, k);
  const topInverse = invertMatrix(top);
  return matMul(vandermonde, topInverse); // n x k, top k rows === identity
}

export interface RsBlockPlan {
  k: number; // data shard count
  m: number; // parity shard count
  n: number; // total shard count = k + m
  shardSize: number;
}

/** Encodes `dataShards` (each exactly `shardSize` bytes) into `m` parity shards. */
export function encodeParity(dataShards: Uint8Array[], m: number): Uint8Array[] {
  const k = dataShards.length;
  const shardSize = dataShards[0]?.length ?? 0;
  for (const s of dataShards) {
    if (s.length !== shardSize) throw new Error("encodeParity: all data shards must be the same size");
  }
  const n = k + m;
  const generator = buildGenerator(k, n);
  const parityRows = generator.slice(k); // m x k

  const parity: Uint8Array[] = [];
  for (let p = 0; p < m; p++) {
    const out = new Uint8Array(shardSize);
    const coeffs = parityRows[p];
    for (let j = 0; j < k; j++) {
      const c = coeffs[j];
      if (c === 0) continue;
      const src = dataShards[j];
      for (let b = 0; b < shardSize; b++) {
        out[b] ^= gfMul(c, src[b]);
      }
    }
    parity.push(out);
  }
  return parity;
}

/**
 * Reconstructs the original k data shards given a sparse array of length
 * n (index = original shard position, 0..k-1 are data, k..n-1 are
 * parity). Missing shards must be `undefined`. Throws if fewer than k
 * shards are present.
 */
export function reconstructData(
  shards: (Uint8Array | undefined)[],
  k: number,
): Uint8Array[] {
  const n = shards.length;
  const present = shards
    .map((data, index) => ({ data, index }))
    .filter((s): s is { data: Uint8Array; index: number } => s.data !== undefined);

  if (present.length < k) {
    throw new Error(`reconstructData: need at least ${k} shards, have ${present.length}`);
  }

  // Fast path: the first k shards (all data, no erasures) are present.
  if (present.length >= k && present.slice(0, k).every((s) => s.index < k) && present.length >= k) {
    const firstK = present.slice(0, k);
    if (firstK.every((s, i) => s.index === i)) {
      return firstK.map((s) => s.data);
    }
  }

  const chosen = present.slice(0, k);
  const shardSize = chosen[0].data.length;

  const generator = buildGenerator(k, n);
  const subMatrix: Matrix = chosen.map(({ index }) => generator[index]);
  const inverse = invertMatrix(subMatrix);

  const recovered: Uint8Array[] = [];
  for (let row = 0; row < k; row++) {
    const out = new Uint8Array(shardSize);
    const coeffs = inverse[row];
    for (let j = 0; j < k; j++) {
      const c = coeffs[j];
      if (c === 0) continue;
      const src = chosen[j].data;
      for (let b = 0; b < shardSize; b++) {
        out[b] ^= gfMul(c, src[b]);
      }
    }
    recovered.push(out);
  }
  return recovered;
}
