import { describe, it, expect } from "vitest";
import { createCanvas } from "canvas";
import { buildTilePlans, packTileHeader, randomDocId } from "../../src/core/protocol";
import { sha256 } from "../../src/core/crypto";
import { DENSITY_PROFILES, PAGE_SIZES, computeGridLayout, shardPayloadSizeFor } from "../../src/core/density";
import { renderPage, type Canvas2DLike } from "../../src/core/render";
import { locateAllTiles } from "../../src/core/decode";

describe("render -> scan round trip (node-canvas + jsQR, no browser needed)", () => {
  it("every tile drawn on a page is found and decodes back to its exact original bytes", async () => {
    const profile = DENSITY_PROFILES.standard;
    const page = PAGE_SIZES.letter;
    const grid = computeGridLayout(profile, page);

    const payload = new TextEncoder().encode("Round-trip test payload. ".repeat(400));
    const hash = await sha256(payload);
    const docId = randomDocId();

    const allTiles = buildTilePlans(payload, {
      docId,
      shardPayloadSize: shardPayloadSizeFor(profile),
      parityRatio: profile.parityRatio,
      encrypted: false,
      payloadHash: hash,
    });

    // Only render as many tiles as fit on one page for this test.
    const pageTiles = allTiles.slice(0, Math.min(grid.tilesPerPage, allTiles.length));
    expect(pageTiles.length).toBeGreaterThan(10); // sanity: test is actually exercising many tiles

    const dpi = profile.dpi;
    const widthPx = Math.round((page.widthMm * dpi) / 25.4);
    const heightPx = Math.round((page.heightMm * dpi) / 25.4);
    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext("2d");

    renderPage(ctx as unknown as Canvas2DLike, pageTiles, profile, page, {
      title: "Round-trip test",
      pageIndex: 0,
      pageCount: 1,
      dateIso: new Date().toISOString().slice(0, 10),
      profileLabel: profile.label,
      docIdHex: docId.toString(16).padStart(8, "0"),
    });

    const imageData = ctx.getImageData(0, 0, widthPx, heightPx);
    const found = locateAllTiles(imageData.data as unknown as Uint8ClampedArray, widthPx, heightPx);

    expect(found.length).toBe(pageTiles.length);

    const originalByKey = new Map(
      pageTiles.map((t) => [`${t.header.blockIndex}:${t.header.localShardIndex}`, t]),
    );
    const foundKeys = new Set<string>();

    for (const scanned of found) {
      const key = `${scanned.header.blockIndex}:${scanned.header.localShardIndex}`;
      foundKeys.add(key);

      const original = originalByKey.get(key);
      expect(original).toBeDefined();
      expect(scanned.header).toEqual(original!.header);
      expect([...scanned.shardData]).toEqual([...original!.shardData]);
      // and the header itself packs back to the identical bytes
      expect([...packTileHeader(scanned.header)]).toEqual([...packTileHeader(original!.header)]);
    }

    expect(foundKeys.size).toBe(pageTiles.length);
  }, 30000);
});
