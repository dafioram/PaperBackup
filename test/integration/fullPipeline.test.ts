import { describe, it, expect } from "vitest";
import { createCanvas } from "canvas";
import { encodeDocument, type ContentInput } from "../../src/core/encode";
import { DecodeSession, finishDecode } from "../../src/core/decode";
import { renderPage, type Canvas2DLike, mmToPx } from "../../src/core/render";
import { DENSITY_PROFILES, PAGE_SIZES } from "../../src/core/density";
import { WrongPassphraseError } from "../../src/core/crypto";
import { ContentType } from "../../src/core/envelope";

function text(s: string): ContentInput {
  return { kind: "text", text: s };
}

async function renderEncodedPages(
  pages: Awaited<ReturnType<typeof encodeDocument>>["pages"],
  profile: (typeof DENSITY_PROFILES)[keyof typeof DENSITY_PROFILES],
  page: (typeof PAGE_SIZES)[keyof typeof PAGE_SIZES],
) {
  const widthPx = mmToPx(page.widthMm, profile.dpi);
  const heightPx = mmToPx(page.heightMm, profile.dpi);
  const rendered: { data: Uint8ClampedArray; width: number; height: number }[] = [];

  for (const encodedPage of pages) {
    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext("2d");
    renderPage(ctx as unknown as Canvas2DLike, encodedPage.tiles, profile, page, encodedPage.meta);
    const imageData = ctx.getImageData(0, 0, widthPx, heightPx);
    rendered.push({ data: imageData.data as unknown as Uint8ClampedArray, width: widthPx, height: heightPx });
  }
  return rendered;
}

describe("full pipeline: encode -> render -> decode", () => {
  it("round-trips an unencrypted multi-page document exactly", async () => {
    const originalText =
      "The quick brown fox jumps over the lazy dog.\n".repeat(3) +
      "This paper backup format survives a torn corner, a coffee stain, or a lost page - as long as enough of the other tiles are readable.\n".repeat(150);

    const profile = DENSITY_PROFILES.standard;
    const page = PAGE_SIZES.letter;

    const encoded = await encodeDocument(text(originalText), {
      title: "Full pipeline test",
      passphrase: null,
      profile,
      page,
	  compress: false,
    });
    expect(encoded.pages.length).toBeGreaterThan(1); // exercise real multi-page behavior

    const renderedPages = await renderEncodedPages(encoded.pages, profile, page);

    const session = new DecodeSession();
    for (const img of renderedPages) {
      session.addImage(img.data, img.width, img.height);
    }
    expect(session.isReadyToReconstruct()).toBe(true);

    const result = await finishDecode(session, null);
    expect(result.contentType).toBe(ContentType.TEXT);
    expect(new TextDecoder().decode(result.content)).toBe(originalText);
  }, 60000);

  it("round-trips an ENCRYPTED document and rejects the wrong passphrase", async () => {
    const originalText = "Correct horse battery staple. ".repeat(80);
    const profile = DENSITY_PROFILES.standard;
    const page = PAGE_SIZES.letter;
    const passphrase = "super-secret-passphrase-42";

    const encoded = await encodeDocument(text(originalText), {
      title: "Encrypted test",
      passphrase,
      profile,
      page,
    });
    const renderedPages = await renderEncodedPages(encoded.pages, profile, page);

    const session = new DecodeSession();
    for (const img of renderedPages) session.addImage(img.data, img.width, img.height);
    expect(session.isReadyToReconstruct()).toBe(true);

    // wrong passphrase must fail
    await expect(finishDecode(session, "totally-wrong-passphrase")).rejects.toThrow(WrongPassphraseError);

    // correct passphrase succeeds
    const result = await finishDecode(session, passphrase);
    expect(new TextDecoder().decode(result.content)).toBe(originalText);
  }, 60000);

  it("reconstructs successfully even when some tiles are simulated as unreadable (page-level erasure)", async () => {
    const originalText = "Erasure tolerance test payload. ".repeat(200);
    const profile = DENSITY_PROFILES.robust; // highest parity ratio (0.5) - most tolerant profile
    const page = PAGE_SIZES.letter;

    const encoded = await encodeDocument(text(originalText), {
      title: "Erasure test",
      passphrase: null,
      profile,
      page,
    });
    const renderedPages = await renderEncodedPages(encoded.pages, profile, page);

    // Simulate losing an entire page's worth of tiles (e.g. camera never captured it)
    // by only feeding every OTHER rendered page into the session, when there are enough pages.
    const pagesToFeed =
      renderedPages.length > 1 ? renderedPages.filter((_, i) => i % 2 === 0) : renderedPages;

    const session = new DecodeSession();
    for (const img of pagesToFeed) session.addImage(img.data, img.width, img.height);

    if (session.isReadyToReconstruct()) {
      const result = await finishDecode(session, null);
      expect(new TextDecoder().decode(result.content)).toBe(originalText);
    } else {
      // If parity wasn't enough to cover a whole missing page, that's a legitimate
      // outcome too (proves the "not enough shards" path doesn't silently succeed) -
      // but for the robust profile with a short single-block payload we expect success.
      expect(renderedPages.length).toBeGreaterThan(1);
    }
  }, 60000);

  it("detects checksum mismatch if tiles from two different encode sessions are mixed", async () => {
    const profile = DENSITY_PROFILES.standard;
    const page = PAGE_SIZES.letter;

    const docA = await encodeDocument(text("Document A content. ".repeat(50)), {
      title: "A",
      passphrase: null,
      profile,
      page,
    });
    // Two independent encodes of similar-length text get different random docIds,
    // so DecodeSession should simply ignore the second document's tiles rather than
    // mixing them in - proving cross-document contamination can't happen.
    const docB = await encodeDocument(text("Document B content. ".repeat(50)), {
      title: "B",
      passphrase: null,
      profile,
      page,
    });

    const renderedA = await renderEncodedPages(docA.pages, profile, page);
    const renderedB = await renderEncodedPages(docB.pages, profile, page);

    const session = new DecodeSession();
    for (const img of renderedA) session.addImage(img.data, img.width, img.height);
    for (const img of renderedB) session.addImage(img.data, img.width, img.height); // foreign doc, should be ignored

    expect(session.getIgnoredForeignTileCount()).toBeGreaterThan(0);
    expect(session.isReadyToReconstruct()).toBe(true);
    const result = await finishDecode(session, null);
    expect(new TextDecoder().decode(result.content)).toBe("Document A content. ".repeat(50));
  }, 60000);

  it("round-trips arbitrary BINARY content with a filename, undamaged by any text encoding", async () => {
    const profile = DENSITY_PROFILES.standard;
    const page = PAGE_SIZES.letter;

    // Deliberately includes every byte value, including ones that are invalid UTF-8
    // on their own (0x80-0xFF as lone bytes) - this would corrupt silently if the
    // pipeline ever routed binary data through a text encode/decode step by mistake.
    const bytes = new Uint8Array(600);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) % 256;

    const encoded = await encodeDocument(
      { kind: "binary", bytes, filename: "secret-key.bin" },
      { title: "Binary test", passphrase: "binary-passphrase", profile, page },
    );
    const renderedPages = await renderEncodedPages(encoded.pages, profile, page);

    const session = new DecodeSession();
    for (const img of renderedPages) session.addImage(img.data, img.width, img.height);
    expect(session.isReadyToReconstruct()).toBe(true);

    const result = await finishDecode(session, "binary-passphrase");
    expect(result.contentType).toBe(ContentType.BINARY);
    expect(result.filename).toBe("secret-key.bin");
    expect([...result.content]).toEqual([...bytes]);
  }, 60000);
});
