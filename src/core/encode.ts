// Encode-side orchestration: turns plaintext + options into a list of
// per-page render plans, ready to hand to render.ts (canvas) or
// pdfExport.ts (multi-page PDF).

import type { DensityProfile, PageSizeMm, TilePlan } from "./types";
import { encryptWithPassphrase, sha256 } from "./crypto";
import { buildTilePlans, randomDocId } from "./protocol";
import { shardPayloadSizeFor, computeGridLayout } from "./density";
import type { PageMetadata } from "./render";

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

export async function encodeDocument(plaintext: string, opts: EncodeOptions): Promise<EncodeResult> {
  const plaintextBytes = new TextEncoder().encode(plaintext);
  const encrypted = Boolean(opts.passphrase);
  const payload = encrypted
    ? await encryptWithPassphrase(plaintextBytes, opts.passphrase as string)
    : plaintextBytes;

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
