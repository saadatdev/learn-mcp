import { describe, expect, it } from "vitest";
import { addDays, dateOf, daysBetween, fiscalYearLabel, fiscalYearOf, fiscalYearRange, isoOf, monthsIntoFiscalYear, todayIn } from "../src/domain/fiscal";

describe("fiscal year arithmetic (src/domain/fiscal.ts)", () => {
  it("names July-to-June fiscal years by the calendar year they end in", () => {
    expect(fiscalYearOf("2026-06-30", 7)).toBe(2026);
    expect(fiscalYearOf("2026-07-01", 7)).toBe(2027);
    expect(fiscalYearOf("2026-12-18", 7)).toBe(2027);
    expect(fiscalYearOf("2027-06-30", 7)).toBe(2027);
  });

  it("handles calendar fiscal years (January start) and other start months", () => {
    expect(fiscalYearOf("2026-01-01", 1)).toBe(2026);
    expect(fiscalYearOf("2026-12-31", 1)).toBe(2026);
    expect(fiscalYearOf("2026-09-30", 10)).toBe(2026);
    expect(fiscalYearOf("2026-10-01", 10)).toBe(2027);
  });

  it("computes fiscal year ranges and labels", () => {
    expect(fiscalYearRange(2027, 7)).toEqual({ from: "2026-07-01", to: "2027-06-30" });
    expect(fiscalYearRange(2026, 1)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(fiscalYearLabel(2027, 7)).toBe("FY2027 (Jul 2026 to Jun 2027)");
    expect(fiscalYearLabel(2026, 1)).toBe("FY2026 (Jan 2026 to Dec 2026)");
  });

  it("counts months into a fiscal year from closed books", () => {
    expect(monthsIntoFiscalYear(null, 2027, 7)).toBeNull();
    expect(monthsIntoFiscalYear("2026-07-01", 2027, 7)).toBe(1);
    expect(monthsIntoFiscalYear("2026-10-01", 2027, 7)).toBe(4);
    expect(monthsIntoFiscalYear("2027-06-01", 2027, 7)).toBe(12);
    // Clamped to 0..12
    expect(monthsIntoFiscalYear("2026-06-01", 2027, 7)).toBe(0);
    expect(monthsIntoFiscalYear("2027-08-01", 2027, 7)).toBe(12);
  });

  it("formats todayIn for a specific time zone and falls back to UTC on an invalid zone", () => {
    // 2026-07-01T02:30:00Z is still 2026-06-30 in America/New_York (UTC-4), already 2026-07-01 in Asia/Tokyo (UTC+9).
    const instant = new Date("2026-07-01T02:30:00Z");
    expect(todayIn("America/New_York", instant)).toBe("2026-06-30");
    expect(todayIn("Asia/Tokyo", instant)).toBe("2026-07-01");
    expect(todayIn("Not/A_Real_Zone", instant)).toBe(isoOf(instant));
  });

  it("adds and subtracts days cleanly across leap years and rejects malformed ISO dates", () => {
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2028-02-28", 2)).toBe("2028-03-01");
    expect(daysBetween("2026-12-10", "2026-12-18")).toBe(8);
    expect(daysBetween("2026-12-18", "2026-12-10")).toBe(-8);
    expect(() => dateOf("12/18/2026")).toThrow(RangeError);
  });
});
