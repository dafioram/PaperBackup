// Rasterizes each page of an uploaded PDF into pixel data the same decode
// pipeline used for photos/scans can consume. Browser-only (relies on
// `document`), covered by the Playwright e2e suite rather than the Node
// unit tests - see test/e2e/app.spec.ts and README.md's testing section.

import * as pdfjsLib from "pdfjs-dist";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.mjs", import.meta.url).toString();

export interface RasterizedPage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * Rasterizes every page of a PDF at roughly the given target width (in
 * pixels) - 4200px (~500 DPI on US Letter / A4) preserves crisp module
 * edges even for 600 DPI Archival and calibration PDFs.
 */
export async function rasterizePdf(fileBytes: ArrayBuffer, targetWidthPx = 4200): Promise<RasterizedPage[]> {
  const loadingTask = pdfjsLib.getDocument({ data: fileBytes });
  const pdf = await loadingTask.promise;
  const pages: RasterizedPage[] = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = targetWidthPx / baseViewport.width;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not get a 2D canvas context to rasterize the PDF");

    await page.render({ canvas, viewport }).promise;
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    pages.push({ data: imageData.data, width: canvas.width, height: canvas.height });
  }

  return pages;
}
