import { describe, it, expect } from "vitest";
import { unitSquareToQuad, type Quad } from "../../src/core/homography";

function expectPointClose(actual: { x: number; y: number }, expected: { x: number; y: number }, eps = 1e-6) {
  expect(actual.x).toBeCloseTo(expected.x, 5);
  expect(actual.y).toBeCloseTo(expected.y, 5);
  void eps;
}

describe("unitSquareToQuad", () => {
  it("maps to itself for an identity (unit square -> unit square)", () => {
    const quad: Quad = {
      topLeft: { x: 0, y: 0 },
      topRight: { x: 1, y: 0 },
      bottomRight: { x: 1, y: 1 },
      bottomLeft: { x: 0, y: 1 },
    };
    const h = unitSquareToQuad(quad);
    expectPointClose(h.map(0, 0), { x: 0, y: 0 });
    expectPointClose(h.map(1, 0), { x: 1, y: 0 });
    expectPointClose(h.map(1, 1), { x: 1, y: 1 });
    expectPointClose(h.map(0, 1), { x: 0, y: 1 });
    expectPointClose(h.map(0.5, 0.5), { x: 0.5, y: 0.5 });
  });

  it("handles a simple axis-aligned scale+translate (no perspective)", () => {
    const quad: Quad = {
      topLeft: { x: 100, y: 200 },
      topRight: { x: 300, y: 200 },
      bottomRight: { x: 300, y: 400 },
      bottomLeft: { x: 100, y: 400 },
    };
    const h = unitSquareToQuad(quad);
    expectPointClose(h.map(0, 0), { x: 100, y: 200 });
    expectPointClose(h.map(1, 1), { x: 300, y: 400 });
    expectPointClose(h.map(0.5, 0.5), { x: 200, y: 300 });
    expectPointClose(h.map(0.25, 0.75), { x: 150, y: 350 });
  });

  it("correctly maps corners for a genuinely perspective-skewed quad", () => {
    // A trapezoid: top edge narrower than bottom edge (like a photo taken from below).
    const quad: Quad = {
      topLeft: { x: 40, y: 10 },
      topRight: { x: 60, y: 10 },
      bottomRight: { x: 90, y: 90 },
      bottomLeft: { x: 10, y: 90 },
    };
    const h = unitSquareToQuad(quad);
    expectPointClose(h.map(0, 0), quad.topLeft);
    expectPointClose(h.map(1, 0), quad.topRight);
    expectPointClose(h.map(1, 1), quad.bottomRight);
    expectPointClose(h.map(0, 1), quad.bottomLeft);
    // center of the unit square should land inside the trapezoid, not exactly
    // at the (naive) average of all 4 corners - that's the whole point of using
    // a real projective map instead of bilinear interpolation.
    const center = h.map(0.5, 0.5);
    expect(center.x).toBeGreaterThan(10);
    expect(center.x).toBeLessThan(90);
    expect(center.y).toBeGreaterThan(10);
    expect(center.y).toBeLessThan(90);
  });

  it("interpolates a grid of points that stay monotonically ordered inside the quad", () => {
    const quad: Quad = {
      topLeft: { x: 0, y: 0 },
      topRight: { x: 50, y: 5 },
      bottomRight: { x: 45, y: 55 },
      bottomLeft: { x: -5, y: 50 },
    };
    const h = unitSquareToQuad(quad);
    const p1 = h.map(0.2, 0.2);
    const p2 = h.map(0.8, 0.2);
    const p3 = h.map(0.2, 0.8);
    // moving right (u increases) should move x rightward; moving down (v increases) should move y downward
    expect(p2.x).toBeGreaterThan(p1.x);
    expect(p3.y).toBeGreaterThan(p1.y);
  });
});
