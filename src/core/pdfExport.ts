// Assembles per-page PNG bytes into a single multi-page PDF, embedding
// each page image at its EXACT physical size (in PDF points, 72/inch).
// This matters: if a PDF viewer or print dialog ever auto-scales the
// image to "fit page" instead of using this exact sizing, module size on
// paper drifts away from what the density profile assumed. Most PDF
// viewers respect the page's own MediaBox/image placement faithfully
// when printing at "Actual Size" - which is exactly what people should
// select in the print dialog (documented in the app and the README).

import { PDFDocument } from "pdf-lib";
import type { PageSizeMm } from "./types";

const POINTS_PER_MM = 72 / 25.4;

export async function buildPdf(pagePngs: Uint8Array[], page: PageSizeMm): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const widthPt = page.widthMm * POINTS_PER_MM;
  const heightPt = page.heightMm * POINTS_PER_MM;

  for (const png of pagePngs) {
    const image = await pdf.embedPng(png);
    const pdfPage = pdf.addPage([widthPt, heightPt]);
    pdfPage.drawImage(image, { x: 0, y: 0, width: widthPt, height: heightPt });
  }

  return pdf.save();
}
