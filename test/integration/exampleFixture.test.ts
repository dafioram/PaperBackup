import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadImage, createCanvas } from "canvas";
import { DecodeSession, finishDecode } from "../../src/core/decode";
import { EXAMPLE_TEXT, EXAMPLE_PASSPHRASE } from "../../scripts/exampleFixtureData";

const FIXTURE_DIR = path.join(__dirname, "..", "..", "examples", "sample-encoded");

describe("committed example fixture (examples/sample-encoded/)", () => {
  it("decodes every page-N.png in the fixture directory back to the exact original text", async () => {
    const files = fs
      .readdirSync(FIXTURE_DIR)
      .filter((f) => /^page-\d+\.png$/.test(f))
      .sort();
    expect(files.length).toBeGreaterThan(0); // fixture must exist - run `npx vite-node scripts/generate-example.ts` if this fails

    const session = new DecodeSession();
    for (const file of files) {
      const image = await loadImage(path.join(FIXTURE_DIR, file));
      const canvas = createCanvas(image.width, image.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const imageData = ctx.getImageData(0, 0, image.width, image.height);
      session.addImage(imageData.data as unknown as Uint8ClampedArray, image.width, image.height);
    }

    expect(session.isReadyToReconstruct()).toBe(true);
    const result = await finishDecode(session, EXAMPLE_PASSPHRASE);
    expect(new TextDecoder().decode(result.plaintext)).toBe(EXAMPLE_TEXT);
  }, 30000);

  it("the committed document.pdf exists and starts with a valid PDF header", () => {
    const pdfPath = path.join(FIXTURE_DIR, "document.pdf");
    expect(fs.existsSync(pdfPath)).toBe(true);
    const bytes = fs.readFileSync(pdfPath);
    expect(bytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
  });

  it("rejects the wrong passphrase against the real committed fixture", async () => {
    const files = fs.readdirSync(FIXTURE_DIR).filter((f) => /^page-\d+\.png$/.test(f));
    const session = new DecodeSession();
    for (const file of files) {
      const image = await loadImage(path.join(FIXTURE_DIR, file));
      const canvas = createCanvas(image.width, image.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const imageData = ctx.getImageData(0, 0, image.width, image.height);
      session.addImage(imageData.data as unknown as Uint8ClampedArray, image.width, image.height);
    }
    await expect(finishDecode(session, "definitely-the-wrong-passphrase")).rejects.toThrow();
  }, 30000);
});
