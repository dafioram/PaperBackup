// Encode-side orchestration: turns content (text or binary) + options
// into a list of per-page render plans, ready to hand to render.ts
// (canvas) or pdfExport.ts (multi-page PDF).

import type { DensityProfile, PageSizeMm, TilePlan } from "./types";
import { encryptWithPassphrase, sha256 } from "./crypto";
import { buildTilePlans, randomDocId } from "./protocol";
import { shardPayloadSizeFor, computeGridLayout } from "./density";
import { packEnvelope, ContentType, Compression } from "./envelope";
import { compressIfSmaller } from "./compress";
import type { PageMetadata } from "./render";

export type ContentInput =
  | { kind: "text"; text: string }
  | { kind: "binary"; bytes: Uint8Array; filename?: string };

export interface EncodeOptions {
  title: string;
  passphrase: string | null; // null/empty = no encryption
  profile: DensityProfile;
  page: PageSizeMm;
  /** Compress content with deflate when it saves space (default: true). */
  compress?: boolean;
}

export interface EncodedPage {
  tiles: TilePlan[];
  meta: PageMetadata;
}

export interface CompressionStats {
  rawBytes: number;
  storedBytes: number;
  compressed: boolean;
}

export interface EncodeResult {
  pages: EncodedPage[];
  docIdHex: string;
  totalShards: number;
  compression: CompressionStats;
}

async function buildEnvelopeBytes(
  content: ContentInput,
  compress: boolean,
): Promise<{ envelopeBytes: Uint8Array; stats: CompressionStats }> {
  const rawBytes = content.kind === "text" ? new TextEncoder().encode(content.text) : content.bytes;
  const contentType = content.kind === "text" ? ContentType.TEXT : ContentType.BINARY;
  const filename = content.kind === "binary" ? (content.filename ?? null) : null;

  const { bytes: storedContent, compressed } = compress
    ? await compressIfSmaller(rawBytes)
    : { bytes: rawBytes, compressed: false };

  const envelopeBytes = packEnvelope({
    contentType,
    compression: compressed ? Compression.DEFLATE : Compression.NONE,
    filename,
    content: storedContent,
  });

  return {
    envelopeBytes,
    stats: {
      rawBytes: rawBytes.byteLength,
      storedBytes: storedContent.byteLength,
      compressed,
    },
  };
}

export async function encodeDocument(content: ContentInput, opts: EncodeOptions): Promise<EncodeResult> {
  const { envelopeBytes, stats } = await buildEnvelopeBytes(content, opts.compress ?? true);

  const encrypted = Boolean(opts.passphrase);
  const payload = encrypted ? await encryptWithPassphrase(envelopeBytes, opts.passphrase as string) : envelopeBytes;

  const hash = await sha256(payload);
  const docId = randomDocId();
  const shardPayloadSize = shardPayloadSizeFor(opts.profile);

  const tiles = buildTilePlans(payload, {
    docId,
    shardPayloadSize,
    parityRatio: opts.profile.parityRatio,
    encrypted,
    payloadHash: hash,
  });

  const grid = computeGridLayout(opts.profile, opts.page);
  const pageCount = Math.max(1, Math.ceil(tiles.length / grid.tilesPerPage));
  const docIdHex = docId.toString(16).padStart(8, "0");
  const dateIso = new Date().toISOString().slice(0, 10);

  const pages: EncodedPage[] = [];
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
    const start = pageIndex * grid.tilesPerPage;
    const pageTiles = tiles.slice(start, start + grid.tilesPerPage);
    pages.push({
      tiles: pageTiles,
      meta: {
        title: opts.title || "Untitled document",
        pageIndex,
        pageCount,
        dateIso,
        profileLabel: opts.profile.label,
        docIdHex,
      },
    });
  }

  return { pages, docIdHex, totalShards: tiles.length, compression: stats };
}

/** Uncompressed envelope byte size (synchronous fallback). */
export function envelopeSizeFor(content: ContentInput): number {
  return packEnvelope(
    content.kind === "text"
      ? { contentType: ContentType.TEXT, filename: null, content: new TextEncoder().encode(content.text) }
      : { contentType: ContentType.BINARY, filename: content.filename ?? null, content: content.bytes },
  ).length;
}

/** Exact post-compression envelope byte size + savings stats for the UI live estimate. */
export async function estimateEnvelopeSize(
  content: ContentInput,
  compress = true,
): Promise<{ envelopeBytes: number; stats: CompressionStats }> {
  const { envelopeBytes, stats } = await buildEnvelopeBytes(content, compress);
  return { envelopeBytes: envelopeBytes.byteLength, stats };
}
