import { describe, it, expect } from "vitest";
import { createCanvas } from "canvas";
import { encodeDocument } from "../../src/core/encode";
import { renderPage, mmToPx, type Canvas2DLike } from "../../src/core/render";
import { DENSITY_PROFILES, PAGE_SIZES } from "../../src/core/density";
import { findFiducials, FIDUCIAL_INSET_MM } from "../../src/core/fiducials";
import { DecodeSession, finishDecode } from "../../src/core/decode";
import { unitSquareToQuad, type Quad } from "../../src/core/homography";

/**
 * Applies a true projective perspective warp (rotation + keystone + margin)
 * by mapping the output image [0,1]^2 onto an expanded, tilted quad in source
 * coordinates so all 4 page corners stay cleanly inside the frame.
 */
function warpImageProjective(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  outW: number,
  outH: number,
  srcQuad: Quad,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(outW * outH * 4).fill(255);
  const homography = unitSquareToQuad(srcQuad);

  for (let y = 0; y < outH; y++) {
    const v = (y + 0.5) / outH;
    for (let x = 0; x < outW; x++) {
      const u = (x + 0.5) / outW;
      const p = homography.map(u, v);
      const sx = Math.round(p.x);
      const sy = Math.round(p.y);
      if (sx < 0 || sx >= srcW || sy < 0 || sy >= srcH) continue;
      const si = (sy * srcW + sx) * 4;
      const di = (y * outW + x) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = 255;
    }
  }
  return out;
}

describe("fiducials & perspective rectification", () => {
  it("locates all 4 corner fiducials on a rendered page", async () => {
    const page = PAGE_SIZES.letter;
    const profile = DENSITY_PROFILES.robust;
    const encoded = await encodeDocument({ kind: "text", text: "Fiducial test payload" }, {
      title: "Fiducial Test",
      passphrase: null,
      profile,
      page,
    });

    const w = mmToPx(page.widthMm, profile.dpi);
    const h = mmToPx(page.heightMm, profile.dpi);
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    renderPage(ctx as unknown as Canvas2DLike, encoded.pages[0].tiles, profile, page, encoded.pages[0].meta);
    const img = ctx.getImageData(0, 0, w, h);

    const quad = findFiducials(img.data, w, h);
    expect(quad).not.toBeNull();
    const insetPx = mmToPx(FIDUCIAL_INSET_MM, profile.dpi);
    expect(Math.abs(quad!.topLeft.x - insetPx)).toBeLessThan(12);
    expect(Math.abs(quad!.topLeft.y - insetPx)).toBeLessThan(12);
    expect(Math.abs(quad!.bottomRight.x - (w - insetPx))).toBeLessThan(12);
    expect(Math.abs(quad!.bottomRight.y - (h - insetPx))).toBeLessThan(12);
  });

  it("rectifies and decodes a tilted, keystoned page", async () => {
    const page = PAGE_SIZES.letter;
    const profile = DENSITY_PROFILES.robust;
    const secret = "Tilted photo recovery check — PaperBackup fiducials!";
    const encoded = await encodeDocument({ kind: "text", text: secret }, {
      title: "Skew Test",
      passphrase: null,
      profile,
      page,
    });

    const w = mmToPx(page.widthMm, profile.dpi);
    const h = mmToPx(page.heightMm, profile.dpi);
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    renderPage(ctx as unknown as Canvas2DLike, encoded.pages[0].tiles, profile, page, encoded.pages[0].meta);
    const img = ctx.getImageData(0, 0, w, h);

    const warpedW = Math.round(w * 0.75);
    const warpedH = Math.round(h * 0.75);
    const warped = warpImageProjective(img.data, w, h, warpedW, warpedH, {
      topLeft: { x: -180, y: -260 },
      topRight: { x: w + 260, y: -140 },
      bottomRight: { x: w + 120, y: h + 220 },
      bottomLeft: { x: -280, y: h + 180 },
    });

    const quad = findFiducials(warped, warpedW, warpedH);
    expect(quad).not.toBeNull();

    const session = new DecodeSession();
    session.addImage(warped, warpedW, warpedH);
    expect(session.isReadyToReconstruct()).toBe(true);
    const decoded = await finishDecode(session, null);
    expect(new TextDecoder().decode(decoded.content)).toBe(secret);
  });
});
