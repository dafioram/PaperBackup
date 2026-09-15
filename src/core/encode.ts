// Encode-side orchestration: turns content (text or binary) + options
// into a list of per-page render plans, ready to hand to render.ts
// (canvas) or pdfExport.ts (multi-page PDF).

import type { DensityProfile, PageSizeMm, TilePlan } from "./types";
import { encryptWithPassphrase, sha256 } from "./crypto";
import { buildTilePlans, randomDocId } from "./protocol";
import { shardPayloadSizeFor, computeGridLayout } from "./density";
import { packEnvelope, ContentType } from "./envelope";
import type { PageMetadata } from "./render";

/**
 * "text" is UTF-8 encoded automatically. "binary" is used as-is - this is
 * how the Hex/Base64/File input modes all feed the same pipeline: they
 * just parse their respective input format down to raw bytes first (see
 * binaryEncodings.ts), then hand those bytes over as ContentInput.
 */
export type ContentInput =
  | { kind: "text"; text: string }
  | { kind: "binary"; bytes: Uint8Array; filename?: string };

export interface EncodeOptions {
  title: string;
  passphrase: string | null; // null/empty = no encryption
  profile: DensityProfile;
  page: PageSizeMm;
}

export interface EncodedPage {
  tiles: TilePlan[];
  meta: PageMetadata;
}

export interface EncodeResult {
  pages: EncodedPage[];
  docIdHex: string;
  totalShards: number;
}

export async function encodeDocument(content: ContentInput, opts: EncodeOptions): Promise<EncodeResult> {
  const envelopeBytes = packEnvelope(
    content.kind === "text"
      ? { contentType: ContentType.TEXT, filename: null, content: new TextEncoder().encode(content.text) }
      : { contentType: ContentType.BINARY, filename: content.filename ?? null, content: content.bytes },
  );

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

  return { pages, docIdHex, totalShards: tiles.length };
}

/** The envelope's exact byte size for a given content input - used by the UI to compute a live page-count estimate without re-running the whole encode pipeline. */
export function envelopeSizeFor(content: ContentInput): number {
  return packEnvelope(
    content.kind === "text"
      ? { contentType: ContentType.TEXT, filename: null, content: new TextEncoder().encode(content.text) }
      : { contentType: ContentType.BINARY, filename: content.filename ?? null, content: content.bytes },
  ).length;
}
