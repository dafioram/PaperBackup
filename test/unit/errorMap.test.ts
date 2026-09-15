import { describe, it, expect } from "vitest";
import { createCanvas } from "canvas";
import jsQR from "jsqr";
import { encodeQrModules } from "../../src/core/qrTile";
import { computeErrorMap } from "../../src/core/errorMap";
import type { Quad } from "../../src/core/homography";

const VERSION = 6;
const ECC = "Q" as const;
const MODULE_PX = 8;
const QUIET_MODULES = 4;

function renderTile(bytes: Uint8Array, corrupt: { row: number; col: number }[] = []) {
  const modules = encodeQrModules(bytes, VERSION, ECC);
  const quiet = QUIET_MODULES * MODULE_PX;
  const size = modules.size * MODULE_PX + 2 * quiet;
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#000000";

  const corruptSet = new Set(corrupt.map((p) => `${p.row}:${p.col}`));
  for (let r = 0; r < modules.size; r++) {
    for (let c = 0; c < modules.size; c++) {
      const shouldBeDark = modules.isDark(r, c);
      const isCorrupted = corruptSet.has(`${r}:${c}`);
      const renderDark = isCorrupted ? !shouldBeDark : shouldBeDark;
      if (renderDark) {
        ctx.fillRect(quiet + c * MODULE_PX, quiet + r * MODULE_PX, MODULE_PX, MODULE_PX);
      }
    }
  }

  const imageData = ctx.getImageData(0, 0, size, size);
  return { data: imageData.data as unknown as Uint8ClampedArray, width: size, height: size, moduleCount: modules.size };
}

describe("computeErrorMap", () => {
  it("finds zero mismatches for a perfectly clean tile", () => {
    const bytes = new Uint8Array(50).fill(65);
    const crop = renderTile(bytes);
    const result = jsQR(crop.data, crop.width, crop.height, { inversionAttempts: "dontInvert" });
    expect(result).not.toBeNull();

    const quad: Quad = {
      topLeft: result!.location.topLeftCorner,
      topRight: result!.location.topRightCorner,
      bottomRight: result!.location.bottomRightCorner,
      bottomLeft: result!.location.bottomLeftCorner,
    };
    const errorMap = computeErrorMap(crop, quad, new Uint8Array(result!.binaryData), VERSION, ECC);
    expect(errorMap.mismatchedModules.length).toBe(0);
    expect(errorMap.errorRate).toBe(0);
    expect(errorMap.totalModules).toBe(crop.moduleCount * crop.moduleCount);
  });

  it("detects exactly the deliberately corrupted modules (small, ECC-tolerable corruption)", () => {
    const bytes = new Uint8Array(50).fill(65);
    // A handful of scattered flips, well within Q-level (25%) correction budget.
    const corrupted = [
      { row: 10, col: 10 },
      { row: 15, col: 20 },
      { row: 25, col: 5 },
      { row: 30, col: 30 },
    ];
    const crop = renderTile(bytes, corrupted);
    const result = jsQR(crop.data, crop.width, crop.height, { inversionAttempts: "dontInvert" });
    expect(result).not.toBeNull(); // QR's own ECC should still recover the correct bytes
    expect([...result!.binaryData]).toEqual([...bytes]);

    const quad: Quad = {
      topLeft: result!.location.topLeftCorner,
      topRight: result!.location.topRightCorner,
      bottomRight: result!.location.bottomRightCorner,
      bottomLeft: result!.location.bottomLeftCorner,
    };
    const errorMap = computeErrorMap(crop, quad, new Uint8Array(result!.binaryData), VERSION, ECC);

    const foundSet = new Set(errorMap.mismatchedModules.map((p) => `${p.row}:${p.col}`));
    for (const c of corrupted) {
      expect(foundSet.has(`${c.row}:${c.col}`)).toBe(true);
    }
    // shouldn't wildly over-report - allow a little slack for anti-aliasing at module edges
    // introduced by canvas rendering, but it should be close to exactly the corrupted count.
    expect(errorMap.mismatchedModules.length).toBeGreaterThanOrEqual(corrupted.length);
    expect(errorMap.mismatchedModules.length).toBeLessThan(corrupted.length + 5);
  });

  it("error rate scales with corruption count", () => {
    const bytes = new Uint8Array(50).fill(65);
    // Positions well clear of finder/timing/alignment patterns (only actual data
    // modules are meaningfully "corruptible" - flipping a finder pattern module
    // breaks symbol *detection*, which is a different failure mode entirely).
    const heavier = Array.from({ length: 8 }, (_, i) => ({ row: 14 + i, col: 14 + ((i * 3) % 16) }));
    const crop = renderTile(bytes, heavier);
    const result = jsQR(crop.data, crop.width, crop.height, { inversionAttempts: "dontInvert" });
    expect(result).not.toBeNull();

    const quad: Quad = {
      topLeft: result!.location.topLeftCorner,
      topRight: result!.location.topRightCorner,
      bottomRight: result!.location.bottomRightCorner,
      bottomLeft: result!.location.bottomLeftCorner,
    };
    const errorMap = computeErrorMap(crop, quad, new Uint8Array(result!.binaryData), VERSION, ECC);
    expect(errorMap.mismatchedModules.length).toBeGreaterThanOrEqual(6);
    expect(errorMap.errorRate).toBeGreaterThan(0.003);
  });
});
