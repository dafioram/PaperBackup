import { describe, it, expect } from "vitest";
import { createCanvas } from "canvas";
import { PAGE_SIZES } from "../../src/core/density";
import { mmToPx, type Canvas2DLike } from "../../src/core/render";
import {
  renderCalibrationPage,
  analyzeCalibrationImage,
  CALIBRATION_DPI,
  CALIBRATION_ROWS,
  CALIBRATION_COLS,
} from "../../src/core/calibration";

describe("eye-chart calibration sheet", () => {
  it("renders and cleanly grades all 18 tiles across all 6 density rows", () => {
    const page = PAGE_SIZES.letter;
    const w = mmToPx(page.widthMm, CALIBRATION_DPI);
    const h = mmToPx(page.heightMm, CALIBRATION_DPI);
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");

    renderCalibrationPage(ctx as unknown as Canvas2DLike, page);
    const img = ctx.getImageData(0, 0, w, h);

    const report = analyzeCalibrationImage(img.data, w, h);
    expect(report).not.toBeNull();
    expect(report!.totalDecoded).toBe(CALIBRATION_ROWS.length * CALIBRATION_COLS);
    expect(report!.recommendedProfile).toBe("archival");
    expect(report!.rows.every((r) => r.status === "pass")).toBe(true);
  });
});
