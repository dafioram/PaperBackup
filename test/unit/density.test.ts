import { describe, it, expect } from "vitest";
import {
  DENSITY_PROFILES,
  PAGE_SIZES,
  computeGridLayout,
  shardPayloadSizeFor,
  estimateEncodePlan,
} from "../../src/core/density";

describe("density profiles", () => {
  it("every profile has enough QR capacity to fit the tile header plus some payload", () => {
    for (const profile of Object.values(DENSITY_PROFILES)) {
      const payload = shardPayloadSizeFor(profile);
      expect(payload).toBeGreaterThan(10);
    }
  });

  it("computes a sane grid for Letter and A4", () => {
    for (const profile of Object.values(DENSITY_PROFILES)) {
      for (const page of Object.values(PAGE_SIZES)) {
        const grid = computeGridLayout(profile, page);
        expect(grid.cols).toBeGreaterThan(0);
        expect(grid.rows).toBeGreaterThan(0);
        expect(grid.tilesPerPage).toBe(grid.cols * grid.rows);
      }
    }
  });

  it("robust profile fits more tiles' worth of safety margin (bigger tiles = fewer per page than archival)", () => {
    const letter = PAGE_SIZES.letter;
    const robustGrid = computeGridLayout(DENSITY_PROFILES.robust, letter);
    const archivalGrid = computeGridLayout(DENSITY_PROFILES.archival, letter);
    expect(robustGrid.tilesPerPage).toBeLessThan(archivalGrid.tilesPerPage);
  });
});

describe("estimateEncodePlan", () => {
  it("estimates a single page for a short message", () => {
    const plan = estimateEncodePlan(200, DENSITY_PROFILES.standard, PAGE_SIZES.letter);
    expect(plan.pageCount).toBe(1);
    expect(plan.totalShards).toBeGreaterThan(0);
  });

  it("scales page count roughly linearly with payload size", () => {
    const small = estimateEncodePlan(1_000, DENSITY_PROFILES.standard, PAGE_SIZES.letter);
    const large = estimateEncodePlan(50_000, DENSITY_PROFILES.standard, PAGE_SIZES.letter);
    expect(large.pageCount).toBeGreaterThan(small.pageCount);
  });

  it("archival profile needs fewer pages than robust for the same payload", () => {
    const payloadLength = 20_000;
    const robust = estimateEncodePlan(payloadLength, DENSITY_PROFILES.robust, PAGE_SIZES.letter);
    const archival = estimateEncodePlan(payloadLength, DENSITY_PROFILES.archival, PAGE_SIZES.letter);
    expect(archival.pageCount).toBeLessThan(robust.pageCount);
  });

  it("handles an empty payload without dividing by zero", () => {
    const plan = estimateEncodePlan(0, DENSITY_PROFILES.standard, PAGE_SIZES.letter);
    expect(plan.pageCount).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(plan.totalShards)).toBe(true);
  });
});
