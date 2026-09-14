import { describe, it, expect } from "vitest";
import { createCanvas } from "canvas";
import { PDFDocument } from "pdf-lib";
import { buildPdf } from "../../src/core/pdfExport";
import { PAGE_SIZES } from "../../src/core/density";

function makeSolidPagePng(widthPx: number, heightPx: number, color: string): Buffer {
  const canvas = createCanvas(widthPx, heightPx);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, widthPx, heightPx);
  return canvas.toBuffer("image/png");
}

describe("pdfExport", () => {
  it("builds a PDF with one page per input PNG", async () => {
    const pngs = [makeSolidPagePng(200, 260, "#ffffff"), makeSolidPagePng(200, 260, "#eeeeee"), makeSolidPagePng(200, 260, "#dddddd")];
    const pdfBytes = await buildPdf(pngs, PAGE_SIZES.letter);
    const loaded = await PDFDocument.load(pdfBytes);
    expect(loaded.getPageCount()).toBe(3);
  });

  it("sizes every page to the exact physical page size in points (72pt/inch)", async () => {
    const pngs = [makeSolidPagePng(300, 300, "#ffffff")];
    const pdfBytes = await buildPdf(pngs, PAGE_SIZES.a4);
    const loaded = await PDFDocument.load(pdfBytes);
    const page = loaded.getPage(0);
    const { width, height } = page.getSize();

    const expectedWidthPt = (210 * 72) / 25.4;
    const expectedHeightPt = (297 * 72) / 25.4;
    expect(width).toBeCloseTo(expectedWidthPt, 1);
    expect(height).toBeCloseTo(expectedHeightPt, 1);
  });

  it("produces a valid, non-empty PDF byte stream starting with the PDF magic header", async () => {
    const pngs = [makeSolidPagePng(100, 100, "#000000")];
    const pdfBytes = await buildPdf(pngs, PAGE_SIZES.letter);
    const header = new TextDecoder().decode(pdfBytes.slice(0, 5));
    expect(header).toBe("%PDF-");
    expect(pdfBytes.length).toBeGreaterThan(100);
  });
});
