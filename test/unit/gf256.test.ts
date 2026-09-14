import { describe, it, expect } from "vitest";
import { gfAdd, gfMul, gfDiv, gfInverse, gfPow } from "../../src/core/gf256";

describe("gf256", () => {
  it("add/sub is its own inverse (XOR)", () => {
    for (let a = 0; a < 256; a++) {
      for (let b = 0; b < 256; b += 17) {
        expect(gfAdd(gfAdd(a, b), b)).toBe(a);
      }
    }
  });

  it("multiplying by 0 is always 0", () => {
    for (let a = 0; a < 256; a++) {
      expect(gfMul(a, 0)).toBe(0);
      expect(gfMul(0, a)).toBe(0);
    }
  });

  it("multiplying by 1 is identity", () => {
    for (let a = 0; a < 256; a++) {
      expect(gfMul(a, 1)).toBe(a);
    }
  });

  it("multiplication is commutative", () => {
    for (let a = 1; a < 256; a += 3) {
      for (let b = 1; b < 256; b += 5) {
        expect(gfMul(a, b)).toBe(gfMul(b, a));
      }
    }
  });

  it("division undoes multiplication", () => {
    for (let a = 1; a < 256; a += 3) {
      for (let b = 1; b < 256; b += 7) {
        expect(gfDiv(gfMul(a, b), b)).toBe(a);
      }
    }
  });

  it("a * inverse(a) === 1 for all nonzero a", () => {
    for (let a = 1; a < 256; a++) {
      expect(gfMul(a, gfInverse(a))).toBe(1);
    }
  });

  it("gfPow matches repeated multiplication", () => {
    for (let a = 1; a < 256; a += 11) {
      let expected = 1;
      for (let n = 0; n < 6; n++) {
        expect(gfPow(a, n)).toBe(expected);
        expected = gfMul(expected, a);
      }
    }
  });

  it("gfPow(a, 0) === 1 including for a === 0 by convention", () => {
    expect(gfPow(0, 0)).toBe(1);
    expect(gfPow(5, 0)).toBe(1);
  });
});
