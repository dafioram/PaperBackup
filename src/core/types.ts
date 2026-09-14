export const FORMAT_VERSION = 1;
export const MAGIC_BYTE = 0xa5;

export const TILE_FLAG_ENCRYPTED = 0b0000_0001;

/** Fixed-size binary header carried in every single QR tile. */
export interface TileHeader {
  formatVersion: number;
  encrypted: boolean;
  /** Random 4-byte ID identifying this document/encode-session. */
  docId: number;
  /** Total length in bytes of the ciphertext (or raw payload, if unencrypted). */
  totalPayloadLength: number;
  /** Bytes of shard payload carried per tile (constant across the whole document). */
  shardPayloadSize: number;
  /** Max data shards per erasure-coding block (constant across the whole document). */
  blockSize: number;
  /** Which erasure-coding block this tile's shard belongs to (0-based). */
  blockIndex: number;
  /** This shard's index within its block (0..k_i-1 = data, k_i..n_i-1 = parity). */
  localShardIndex: number;
  /** Parity shard count for THIS block (data shard count k_i is derived, see protocol.ts). */
  localParityCount: number;
  /** First 8 bytes of SHA-256(ciphertext) - lets any single tile confirm the expected final hash. */
  payloadHashPrefix: Uint8Array; // length 8
}

export interface TilePlan {
  header: TileHeader;
  shardData: Uint8Array; // exactly shardPayloadSize bytes (zero-padded if this is the tail shard)
}

export interface BlockPlan {
  blockIndex: number;
  k: number; // data shards in this block
  m: number; // parity shards in this block
  dataShards: Uint8Array[]; // k shards, each shardPayloadSize bytes
  parityShards: Uint8Array[]; // m shards, each shardPayloadSize bytes
}

export interface DensityProfile {
  id: "robust" | "standard" | "archival";
  label: string;
  description: string;
  /** Output raster resolution, in dots per inch. */
  dpi: number;
  /** QR version (1-40) used for every tile. */
  qrVersion: number;
  /** QR error-correction level used for every tile's own internal RS coding. */
  qrEcc: "L" | "M" | "Q" | "H";
  /** Physical size of one tile (including its own quiet zone), in millimetres. */
  tileSizeMm: number;
  /** Fraction of extra parity shards added on top of the data shards, e.g. 0.4 = 40% overhead. */
  parityRatio: number;
}

export interface PageSizeMm {
  id: "letter" | "a4";
  label: string;
  widthMm: number;
  heightMm: number;
}

export interface EncodePlan {
  totalPayloadLength: number;
  shardPayloadSize: number;
  totalDataShards: number;
  totalParityShards: number;
  totalShards: number;
  blocks: { k: number; m: number }[];
  tilesPerPage: number;
  pageCount: number;
  gridCols: number;
  gridRows: number;
}
