import { describe, it, expect } from "vitest";
import { qrByteCapacity, qrModuleCount } from "../../src/core/qrCapacity";

describe("qrCapacity", () => {
  it("matches the published ISO/IEC 18004 byte-mode capacity table", () => {
    // Known reference values (e.g. https://www.qrcode.com/en/about/version.html
    // and the QR code Wikipedia article's maximum-capacity table).
    expect(qrByteCapacity(40, "L")).toBe(2953);
    expect(qrByteCapacity(1, "L")).toBe(17);
    expect(qrByteCapacity(1, "H")).toBe(7);
    expect(qrByteCapacity(10, "M")).toBe(213);
  });

  it("module count follows the 4*version+17 rule", () => {
    expect(qrModuleCount(1)).toBe(21);
    expect(qrModuleCount(40)).toBe(177);
    expect(qrModuleCount(10)).toBe(57);
  });

  it("higher error correction levels always cost capacity", () => {
    for (const v of [1, 10, 20, 40]) {
      const l = qrByteCapacity(v, "L");
      const m = qrByteCapacity(v, "M");
      const q = qrByteCapacity(v, "Q");
      const h = qrByteCapacity(v, "H");
      expect(l).toBeGreaterThan(m);
      expect(m).toBeGreaterThan(q);
      expect(q).toBeGreaterThan(h);
    }
  });
});
