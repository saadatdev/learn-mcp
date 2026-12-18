import { describe, expect, it } from "vitest";
import { actualsBehind } from "../src/domain/brief";
import { paceLabel, paceOf } from "../src/domain/budget";

describe("budget pace (src/domain/budget.ts)", () => {
  it("never says over or under when actuals are missing (returns cant_tell_yet)", () => {
    expect(paceOf({ budgeted: 10_000, actual: null, months: 0 }, "2026-10", 2027)).toBe("cant_tell_yet");
    expect(paceOf({ budgeted: 10_000, actual: 0, months: 0 }, "2026-10", 2027)).toBe("cant_tell_yet");
    expect(paceOf({ budgeted: 10_000, actual: null, months: 0 }, null, 2027)).toBe("cant_tell_yet");
    expect(paceLabel("cant_tell_yet", "expense")).toMatch(/^Can't tell yet/);
    expect(paceLabel("cant_tell_yet", "income")).toMatch(/^Can't tell yet/);
    expect(paceLabel("cant_tell_yet", "expense")).not.toMatch(/over|under/i);
  });

  it("marks a line over only when actuals exceed the full-year budget", () => {
    expect(paceOf({ budgeted: 10_000, actual: 10_001, months: 4 }, "2026-10", 2027)).toBe("over");
    expect(paceOf({ budgeted: 10_000, actual: 10_000, months: 12 }, "2027-06", 2027)).toBe("on_track");
    expect(paceLabel("over", "expense")).toMatch(/^Over budget/);
    expect(paceLabel("over", "income")).toMatch(/^Above budget/);
  });

  it("judges pace against the share of the fiscal year covered by closed books", () => {
    // FY2027 starts July 2026. Closed through 2026-12 = 6 of 12 months (50%).
    expect(paceOf({ budgeted: 100_000, actual: 50_000, months: 6 }, "2026-12", 2027)).toBe("on_track");
    // 62% > 50% + 10% => high (ahead of pace)
    expect(paceOf({ budgeted: 100_000, actual: 62_000, months: 6 }, "2026-12", 2027)).toBe("high");
    // 30% < 50% - 15% => low (behind pace)
    expect(paceOf({ budgeted: 100_000, actual: 30_000, months: 6 }, "2026-12", 2027)).toBe("low");
    // Boundary: 58% is within +10%, 40% is within -15%
    expect(paceOf({ budgeted: 100_000, actual: 58_000, months: 6 }, "2026-12", 2027)).toBe("on_track");
    expect(paceOf({ budgeted: 100_000, actual: 40_000, months: 6 }, "2026-12", 2027)).toBe("on_track");
  });

  it("handles zero-budget lines safely without NaN", () => {
    expect(paceOf({ budgeted: 0, actual: 0, months: 3 }, "2026-09", 2027)).toBe("on_track");
    expect(paceOf({ budgeted: 0, actual: 50, months: 3 }, "2026-09", 2027)).toBe("over");
  });
});

describe("actualsBehind (src/domain/brief.ts)", () => {
  it("flags books more than one full month behind, but not early in the fiscal year", () => {
    // On 2026-12-18, expected closed month is 2026-10.
    expect(actualsBehind("2026-10", "2026-12-18", "2026-07-01")).toBe(false);
    expect(actualsBehind("2026-11", "2026-12-18", "2026-07-01")).toBe(false);
    expect(actualsBehind("2026-09", "2026-12-18", "2026-07-01")).toBe(true);
    expect(actualsBehind(null, "2026-12-18", "2026-07-01")).toBe(true);
    // In July or August of FY2027 (starts 2026-07-01), month-before-last is May/June (before FY start), so not behind yet.
    expect(actualsBehind(null, "2026-07-15", "2026-07-01")).toBe(false);
    expect(actualsBehind(null, "2026-08-20", "2026-07-01")).toBe(false);
    // By September, July should be closed.
    expect(actualsBehind(null, "2026-09-10", "2026-07-01")).toBe(true);
    expect(actualsBehind("2026-07", "2026-09-10", "2026-07-01")).toBe(false);
  });
});
