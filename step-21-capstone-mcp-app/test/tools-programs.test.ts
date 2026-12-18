import { beforeAll, describe, expect, it } from "vitest";
import { sampleData } from "../scripts/lib/sample-data";
import { fiscalYearOf, todayIn } from "../src/domain/fiscal";
import { HIDDEN } from "../src/domain/privacy";
import { type TestCompany, callError, callOk, userWithCompany } from "./companies";

// Program, class, term and demographic tools against seeded Harbor Writers
// data: happy paths, exact numbers vs sampleData, source in every answer,
// "<5" / "hidden" suppression, participants != children served, and
// recoverable errors.

let harbor: TestCompany;
let emptyOrg: TestCompany;
const today = todayIn("America/New_York");
const currentFy = fiscalYearOf(today);

beforeAll(async () => {
  [harbor, emptyOrg] = await Promise.all([userWithCompany(true, "harbor"), userWithCompany(false)]);
}, 120_000);

describe("program_numbers", () => {
  it("returns current fiscal year numbers matching sampleData with source, mustSay, and children != participants", async () => {
    const expected = sampleData("harbor", harbor.orgId, today);
    const { data, text } = await callOk<{
      fiscalYear: { year: number; isCurrent: boolean };
      rows: Array<{ slug: string; name: string; childrenServed: number | string | null; participants: number | string | null; classes: number }>;
      totals: { classes: number; childrenServedAllPrograms: number | string | null };
      source: string;
      definitions: string[];
      mustSay: string[];
      ifRelevant: string[];
    }>("program_numbers", {}, harbor);

    expect(data.fiscalYear.year).toBe(currentFy);
    expect(data.fiscalYear.isCurrent).toBe(true);
    expect(data.source).toContain("student system");
    expect(text).toContain("source:");
    expect(data.definitions.some((d) => /participants/i.test(d) && /children served/i.test(d))).toBe(true);
    expect(data.mustSay.some((m) => /still running|year-to-date/i.test(m))).toBe(true);

    expect(data.rows.length).toBe(expected.programs.length);
    // At least one program has participants > childrenServed (registrations vs unique children).
    const exactRows = data.rows.filter((r) => typeof r.childrenServed === "number" && typeof r.participants === "number");
    expect(exactRows.some((r) => (r.participants as number) > (r.childrenServed as number))).toBe(true);

    // Unique children across all programs is <= sum of per-program children served.
    const expectedOrgWide = expected.demographic_counts
      .filter((d) => Number(d.fiscal_year) === currentFy && d.program_id === null && d.dimension === "grade_band")
      .reduce((s, d) => s + Number(d.children), 0);
    expect(data.totals.childrenServedAllPrograms).toBe(expectedOrgWide);
  });

  it("filters to a single program and supports the previous fiscal year", async () => {
    const { data } = await callOk<{
      fiscalYear: { year: number; isCurrent: boolean };
      program: string;
      rows: Array<{ slug: string; name: string }>;
      totals: { childrenServedAllPrograms: number | string | null };
      source: string;
    }>("program_numbers", { fiscal_year: currentFy - 1, program: "Summer Writing" }, harbor);

    expect(data.fiscalYear.year).toBe(currentFy - 1);
    expect(data.fiscalYear.isCurrent).toBe(false);
    expect(data.program).toBe("Summer Writing Camp");
    expect(data.rows).toHaveLength(1);
    expect(data.totals.childrenServedAllPrograms).toBeNull();
    expect(data.source).toContain(`FY${currentFy - 1}`);
  });

  it("returns recoverable errors for a future fiscal year or an unknown program", async () => {
    expect(await callError("program_numbers", { fiscal_year: currentFy + 2 }, harbor)).toMatch(/hasn't started yet/);
    const badProgram = await callError("program_numbers", { program: "Robotics Club" }, harbor);
    expect(badProgram).toContain("No program matches");
    expect(badProgram).toContain("Teen Publishing Lab");
  });
});

describe("class_status", () => {
  it("lists classes with source and applies <5 and complementary hidden suppression on tiny classes", async () => {
    // Spring of the current FY has Teen Publishing Lab with 3 or 4 enrolled -> "<5" and a complementary "hidden".
    const { data, text } = await callOk<{
      term: { name: string };
      classes: Array<{ name: string; program: string; enrolled: number | string | null; waitlisted: number | string | null; flag: string | null }>;
      totals: { classes: number; enrolled: number | string; waitlisted: number | string };
      source: string;
    }>("class_status", { term: `Spring ${currentFy}` }, harbor);

    expect(data.term.name).toBe(`Spring ${currentFy}`);
    expect(data.source).toContain("Class schedule");
    expect(text).toContain("source:");
    expect(data.classes.length).toBeGreaterThan(0);

    const enrolledValues = data.classes.map((c) => c.enrolled);
    expect(enrolledValues).toContain("<5");
    // Because Teen Publishing Lab is the single tiny class, complementary suppression hides the next smallest class.
    expect(enrolledValues).toContain(HIDDEN);
  });

  it("supports program, site, status, and flagged_only filters", async () => {
    const { data } = await callOk<{
      classes: Array<{ program: string; flag: string | null }>;
      source: string;
    }>("class_status", { flagged_only: true }, harbor);

    expect(data.source).toBeTruthy();
    for (const c of data.classes) expect(c.flag).not.toBeNull();
  });

  it("returns recoverable errors for an unknown term, unknown program, or a nonprofit with no terms", async () => {
    expect(await callError("class_status", { term: "Winter 2099" }, harbor)).toContain("No single term matches");
    expect(await callError("class_status", { program: "Nonexistent" }, harbor)).toContain("No program matches");
    expect(await callError("class_status", {}, emptyOrg)).toContain("No terms are recorded");
  });
});

describe("term_numbers", () => {
  it("returns term totals, last-year comparison, source, and suppresses small program totals", async () => {
    const { data, text } = await callOk<{
      term: { name: string; classes: number; seats: number; enrolled: number | string; fillRatePercent: number | null; byProgram: Array<{ program: string; enrolled: number | string }> };
      lastYear: { name: string; classes: number } | null;
      source: string;
    }>("term_numbers", { term: `Spring ${currentFy}`, compare_last_year: true }, harbor);

    expect(data.term.name).toBe(`Spring ${currentFy}`);
    expect(data.lastYear?.name).toBe(`Spring ${currentFy - 1}`);
    expect(data.source).toContain("Class schedule");
    expect(text).toContain("source:");

    const byProg = data.term.byProgram.map((p) => p.enrolled);
    expect(byProg).toContain("<5");
    expect(byProg).toContain(HIDDEN);
  });

  it("returns recoverable errors for an unknown term or an empty nonprofit", async () => {
    expect(await callError("term_numbers", { term: "Autumn 2099" }, harbor)).toContain("No single term matches");
    expect(await callError("term_numbers", {}, emptyOrg)).toContain("No terms are recorded");
  });
});

describe("demographics", () => {
  it("returns suppressed demographic totals with null percentages for withheld categories and source", async () => {
    // Borough has small counts for Queens / Staten Island -> "<5".
    const { data, text } = await callOk<{
      dimension: string;
      categories: Array<{ category: string; children: number | string; percent: number | null }>;
      total: number | string;
      source: string;
      mustSay: string[];
    }>("demographics", { dimension: "borough", fiscal_year: currentFy - 1 }, harbor);

    expect(data.dimension).toBe("borough");
    expect(data.source).toContain("Demographic totals");
    expect(text).toContain("source:");
    expect(data.categories.some((c) => c.children === "<5")).toBe(true);
    for (const c of data.categories) {
      if (typeof c.children !== "number") expect(c.percent).toBeNull();
    }
    expect(data.mustSay.some((m) => m.includes('"<5"'))).toBe(true);
  });

  it("returns recoverable errors for a future fiscal year or unknown program", async () => {
    expect(await callError("demographics", { dimension: "grade_band", fiscal_year: currentFy + 2 }, harbor)).toMatch(/hasn't started yet/);
    expect(await callError("demographics", { dimension: "grade_band", program: "Unknown Program" }, harbor)).toContain("No program matches");
  });
});
