import { describe, expect, it } from "vitest";
import { HIDDEN, isExact, suppress, suppressGroup, suppressedTotal, suppressionNote } from "../src/domain/privacy";

// Small-group suppression (src/domain/privacy.ts):
// 0 stays 0; 1 to N-1 becomes "<N" (N is never below 5); N+ stays exact;
// complementary suppression hides a second cell ("hidden") whenever exactly
// one cell in a group is suppressed so the total can't reveal it.

describe("suppress", () => {
  it("keeps 0 as 0, suppresses 1..4 as <5, and keeps 5+ exact by default", () => {
    expect(suppress(0)).toBe(0);
    for (const n of [1, 2, 3, 4]) expect(suppress(n)).toBe("<5");
    for (const n of [5, 6, 10, 100]) expect(suppress(n)).toBe(n);
  });

  it("supports a higher minGroupSize such as 10", () => {
    expect(suppress(0, 10)).toBe(0);
    expect(suppress(4, 10)).toBe("<10");
    expect(suppress(9, 10)).toBe("<10");
    expect(suppress(10, 10)).toBe(10);
  });

  it("never lets min_group_size drop below 5", () => {
    expect(suppress(1, 2)).toBe("<5");
    expect(suppress(3, 3)).toBe("<5");
    expect(suppress(4, 1)).toBe("<5");
    expect(suppress(4, 0)).toBe("<5");
    expect(suppress(5, 2)).toBe(5);
    expect(suppressionNote(2)).toContain('"<5"');
  });

  it("rejects negative or non-integer counts", () => {
    expect(() => suppress(-1)).toThrow(RangeError);
    expect(() => suppress(2.5)).toThrow(RangeError);
    expect(() => suppress(Number.NaN)).toThrow(RangeError);
  });

  it("isExact distinguishes exact numbers from suppressed strings", () => {
    expect(isExact(0)).toBe(true);
    expect(isExact(5)).toBe(true);
    expect(isExact("<5")).toBe(false);
    expect(isExact(HIDDEN)).toBe(false);
  });
});

describe("suppressGroup (complementary suppression)", () => {
  it("leaves all cells exact when none are small", () => {
    expect(suppressGroup([0, 5, 12, 30])).toEqual([0, 5, 12, 30]);
  });

  it("hides the smallest positive remaining cell when exactly one cell is small", () => {
    // 3 is "<5", so the next smallest positive cell (7, not 0) becomes "hidden".
    expect(suppressGroup([0, 3, 25, 7, 14])).toEqual([0, "<5", 25, HIDDEN, 14]);
  });

  it("breaks ties for the complementary cell by hiding the first smallest", () => {
    expect(suppressGroup([2, 8, 8, 20])).toEqual(["<5", HIDDEN, 8, 20]);
  });

  it("does not add an extra hidden cell when two or more cells are already suppressed", () => {
    expect(suppressGroup([1, 4, 10, 20])).toEqual(["<5", "<5", 10, 20]);
  });

  it("handles a single small cell with no other positive cells", () => {
    expect(suppressGroup([0, 2, 0])).toEqual([0, "<5", 0]);
  });

  it("enforces the floor of 5 even if a lower minGroupSize is passed", () => {
    expect(suppressGroup([3, 10, 20], 2)).toEqual(["<5", HIDDEN, 20]);
  });
});

describe("suppressedTotal and suppressionNote", () => {
  it("suppresses small totals and keeps 0 and 5+ exact", () => {
    expect(suppressedTotal([])).toBe(0);
    expect(suppressedTotal([0, 0])).toBe(0);
    expect(suppressedTotal([1, 2])).toBe("<5");
    expect(suppressedTotal([2, 2], 3)).toBe("<5");
    expect(suppressedTotal([2, 3])).toBe(5);
    expect(suppressedTotal([10, 20])).toBe(30);
  });

  it("suppressionNote explains <N and hidden and forbids subtracting", () => {
    const note = suppressionNote(5);
    expect(note).toContain('"<5"');
    expect(note).toContain('"hidden"');
    expect(note).toMatch(/never estimate|subtract/i);
  });
});
