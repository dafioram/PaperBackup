import { describe, it, expect } from "vitest";
import { createCanvas } from "canvas";
import { buildTilePlans, randomDocId } from "../../src/core/protocol";
import { sha256 } from "../../src/core/crypto";
import { DENSITY_PROFILES, PAGE_SIZES, shardPayloadSizeFor, LAYOUT } from "../../src/core/density";
import { renderPage, mmToPx, type Canvas2DLike } from "../../src/core/render";
import { DecodeSession, finishDecode } from "../../src/core/decode";
import { packEnvelope, ContentType, ENVELOPE_HEADER_BYTES } from "../../src/core/envelope";
import type { TilePlan } from "../../src/core/types";

const profile = DENSITY_PROFILES.robust; // parityRatio 0.5 - easy to hit round percentages
const page = PAGE_SIZES.letter;
const dpi = profile.dpi;
const widthPx = Math.round((page.widthMm * dpi) / 25.4);
const heightPx = Math.round((page.heightMm * dpi) / 25.4);

async function renderTiles(tiles: TilePlan[]) {
  const canvas = createCanvas(widthPx, heightPx);
  const ctx = canvas.getContext("2d");
  renderPage(ctx as unknown as Canvas2DLike, tiles, profile, page, {
    title: "Diagnostics test",
    pageIndex: 0,
    pageCount: 1,
    dateIso: "2026-09-14",
    profileLabel: profile.label,
    docIdHex: "diagtest",
  });
  const imageData = ctx.getImageData(0, 0, widthPx, heightPx);
  return { data: imageData.data as unknown as Uint8ClampedArray, width: widthPx, height: heightPx };
}

async function buildSingleBlockTiles(payloadLength: number) {
  // Wrap in a real envelope (as encodeDocument would) so finishDecode's envelope-unpack
  // step succeeds - content length is chosen so the TOTAL wrapped size equals exactly
  // `payloadLength`, preserving the exact k/m shard-count arithmetic these tests rely on.
  const innerContentLength = payloadLength - ENVELOPE_HEADER_BYTES;
  const payload = packEnvelope({
    contentType: ContentType.TEXT,
    filename: null,
    content: new Uint8Array(innerContentLength).fill(0x42),
  });
  expect(payload.length).toBe(payloadLength);

  const hash = await sha256(payload);
  const docId = randomDocId();
  const tiles = buildTilePlans(payload, {
    docId,
    shardPayloadSize: shardPayloadSizeFor(profile),
    parityRatio: profile.parityRatio, // 0.5
    encrypted: false,
    payloadHash: hash,
  });
  const blockCount = new Set(tiles.map((t) => t.header.blockIndex)).size;
  expect(blockCount).toBe(1); // test relies on a single block for exact k/m control
  return tiles;
}

describe("decode diagnostics: shard-margin stats", () => {
  it("reports a perfect scan when every data tile is read directly", async () => {
    const tiles = await buildSingleBlockTiles(shardPayloadSizeFor(profile) * 10); // k=10 exactly
    const img = await renderTiles(tiles);

    const session = new DecodeSession();
    session.addImage(img.data, img.width, img.height);
    expect(session.isReadyToReconstruct()).toBe(true);

    const diag = session.getDiagnostics()!;
    expect(diag.perfectScan).toBe(true);
    expect(diag.blocks[0].status).toBe("perfect");
    expect(diag.blocks[0].dataShardsMissing).toBe(0);
    expect(diag.worstBlockMarginUsedPct).toBe(0);

    await expect(finishDecode(session, null)).resolves.toBeTruthy();
  }, 20000);

  it("reports 80% margin used when 4 of 5 parity shards are needed to cover 4 missing data tiles", async () => {
    const tiles = await buildSingleBlockTiles(shardPayloadSizeFor(profile) * 10); // k=10, m=ceil(10*0.5)=5
    const k = 10;
    const m = 5;
    expect(tiles.length).toBe(k + m);

    // Keep data shards 4..9 (drop data shards 0..3 = 4 missing) and ALL parity shards.
    const kept = tiles.filter((t) => t.header.localShardIndex >= 4);
    expect(kept.length).toBe(k + m - 4);

    const img = await renderTiles(kept);
    const session = new DecodeSession();
    session.addImage(img.data, img.width, img.height);

    const diag = session.getDiagnostics()!;
    expect(diag.blocks[0].k).toBe(k);
    expect(diag.blocks[0].m).toBe(m);
    expect(diag.blocks[0].dataShardsMissing).toBe(4);
    expect(diag.blocks[0].spareShards).toBe(1); // received (11) - k (10)
    expect(diag.blocks[0].status).toBe("recovered");
    expect(diag.worstBlockMarginUsedPct).toBeCloseTo(80, 5); // 4 of 5 parity shards "spent"
    expect(diag.perfectScan).toBe(false);

    expect(session.isReadyToReconstruct()).toBe(true);
    const result = await finishDecode(session, null);
    expect(result.content.every((b) => b === 0x42)).toBe(true);
  }, 20000);

  it("reports at-limit (100% margin, zero spare) right at the recovery boundary", async () => {
    const tiles = await buildSingleBlockTiles(shardPayloadSizeFor(profile) * 10);
    const k = 10;
    const m = 5;
    // Keep exactly k total shards: all 5 data shards 5..9, plus all 5 parity shards.
    const kept = tiles.filter((t) => t.header.localShardIndex >= 5);
    expect(kept.length).toBe(k); // exactly at the minimum

    const img = await renderTiles(kept);
    const session = new DecodeSession();
    session.addImage(img.data, img.width, img.height);

    const diag = session.getDiagnostics()!;
    expect(diag.blocks[0].dataShardsMissing).toBe(5);
    expect(diag.blocks[0].spareShards).toBe(0);
    expect(diag.blocks[0].status).toBe("at-limit");
    expect(diag.worstBlockMarginUsedPct).toBeCloseTo(100, 5);
    expect(session.isReadyToReconstruct()).toBe(true);
  }, 20000);

  it("reports incomplete (not yet decodable) one shard below the boundary", async () => {
    const tiles = await buildSingleBlockTiles(shardPayloadSizeFor(profile) * 10);
    const k = 10;
    // Keep only 4 data shards + all 5 parity = 9 total, one short of k=10.
    const kept = tiles.filter((t) => t.header.localShardIndex >= 6);
    expect(kept.length).toBe(k - 1);

    const img = await renderTiles(kept);
    const session = new DecodeSession();
    session.addImage(img.data, img.width, img.height);

    const diag = session.getDiagnostics()!;
    expect(diag.blocks[0].status).toBe("incomplete");
    expect(session.isReadyToReconstruct()).toBe(false);
  }, 20000);
});

describe("decode diagnostics: bit-level error map", () => {
  it("reports zero bit errors for a clean digital render", async () => {
    const tiles = await buildSingleBlockTiles(shardPayloadSizeFor(profile) * 5);
    const img = await renderTiles(tiles);

    const session = new DecodeSession();
    session.addImage(img.data, img.width, img.height);
    const diag = session.getDiagnostics()!;

    expect(diag.tilesWithBitErrorStats).toBeGreaterThan(0);
    expect(diag.tilesWithBitErrors).toBe(0);
    expect(diag.averageBitErrorRate).toBe(0);
    expect(session.getWorstTiles().length).toBe(0);
  }, 20000);

  it("detects deliberately corrupted pixels and surfaces them via getWorstTiles()", async () => {
    const tiles = await buildSingleBlockTiles(shardPayloadSizeFor(profile) * 5);
    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext("2d");
    renderPage(ctx as unknown as Canvas2DLike, tiles, profile, page, {
      title: "Corruption test",
      pageIndex: 0,
      pageCount: 1,
      dateIso: "2026-09-14",
      profileLabel: profile.label,
      docIdHex: "corrupttest",
    });

    // Solid black patch centered in the first tile (well clear of its finder
    // patterns) - forces every module underneath to read as "dark", which
    // flips roughly half of them (whichever were originally light), simulating
    // a smudge, glare spot, or print defect landing on real data modules.
    const marginPx = mmToPx(LAYOUT.marginMm, dpi);
    const headerPx = mmToPx(LAYOUT.headerStripMm, dpi);
    const cellPx = mmToPx(profile.tileSizeMm, dpi);
    const tileCenterX = marginPx + cellPx / 2;
    const tileCenterY = marginPx + headerPx + cellPx / 2;
    ctx.fillStyle = "#000000";
    ctx.fillRect(tileCenterX - 12, tileCenterY - 12, 24, 24);

    const imageData = ctx.getImageData(0, 0, widthPx, heightPx);
    const img = { data: imageData.data as unknown as Uint8ClampedArray, width: widthPx, height: heightPx };

    const session = new DecodeSession();
    session.addImage(img.data, img.width, img.height);
    const diag = session.getDiagnostics()!;

    expect(diag.tilesWithBitErrors).toBeGreaterThan(0);
    expect(diag.averageBitErrorRate).toBeGreaterThan(0);
    expect(diag.worstTileBitErrorRate).toBeGreaterThan(0);
    const worst = session.getWorstTiles(1);
    expect(worst.length).toBe(1);
    expect(worst[0].mismatchPositions.length).toBeGreaterThan(0);
    expect(worst[0].errorRate).toBeCloseTo(diag.worstTileBitErrorRate, 10);

    // Erasure coding + QR's own ECC should still recover the exact original bytes.
    expect(session.isReadyToReconstruct()).toBe(true);
    const result = await finishDecode(session, null);
    expect(result.content.every((b) => b === 0x42)).toBe(true);
  }, 20000);
});
