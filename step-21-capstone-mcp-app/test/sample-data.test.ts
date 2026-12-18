import { describe, expect, it } from "vitest";
import { SAMPLE_ORGS, TABLE_ORDER, sampleData } from "../scripts/lib/sample-data";

const FIXED_TODAY = "2026-12-18";

describe("sampleData invariants (scripts/lib/sample-data.ts)", () => {
  it("is pure and deterministic for the same org and date", () => {
    expect(sampleData("harbor", "org_1", FIXED_TODAY)).toEqual(sampleData("harbor", "org_1", FIXED_TODAY));
    expect(sampleData("riverside", "org_2", FIXED_TODAY)).toEqual(sampleData("riverside", "org_2", FIXED_TODAY));
  });

  it.each(SAMPLE_ORGS)("%s: every row carries org_id, satisfies schema checks, and has no child or funder-contact fields", (org) => {
    const orgId = `org_${org}`;
    const data = sampleData(org, orgId, FIXED_TODAY);

    const forbiddenKeys = /child_(name|id)|student_(name|id)|first_name|last_name|birth|dob|address|email|phone|contact|officer/i;
    for (const table of TABLE_ORDER) {
      expect(data[table].length, table).toBeGreaterThan(0);
      for (const row of data[table]) {
        expect(row.org_id, table).toBe(orgId);
        for (const key of Object.keys(row)) {
          expect(forbiddenKeys.test(key), `${table}.${key}`).toBe(false);
        }
      }
    }

    // org_settings: min_group_size >= 5
    expect(Number(data.org_settings[0]!.min_group_size)).toBeGreaterThanOrEqual(5);

    // classes: sessions_held <= sessions_planned, capacity >= 1
    for (const c of data.classes) {
      expect(Number(c.sessions_held)).toBeLessThanOrEqual(Number(c.sessions_planned));
      expect(Number(c.capacity)).toBeGreaterThanOrEqual(1);
    }

    // terms: ends_on >= starts_on
    for (const t of data.terms) {
      expect(String(t.ends_on) >= String(t.starts_on)).toBe(true);
    }

    // program_reach: participants >= children_served
    for (const r of data.program_reach) {
      expect(Number(r.participants)).toBeGreaterThanOrEqual(Number(r.children_served));
    }

    // grants: amount_awarded matches status CHECK
    for (const g of data.grants) {
      if (g.status === "awarded" || g.status === "closed") expect(Number(g.amount_awarded)).toBeGreaterThan(0);
      else if (g.status === "declined") expect(Number(g.amount_awarded ?? 0)).toBe(0);
      else expect(g.amount_awarded).toBeNull();
    }

    // Org-wide grade_band sum <= sum of per-program children_served for each fiscal year
    const years = [...new Set(data.program_reach.map((r) => Number(r.fiscal_year)))];
    for (const fy of years) {
      const orgWide = data.demographic_counts
        .filter((d) => Number(d.fiscal_year) === fy && d.program_id === null && d.dimension === "grade_band")
        .reduce((sum, d) => sum + Number(d.children), 0);
      const sumPrograms = data.program_reach
        .filter((r) => Number(r.fiscal_year) === fy)
        .reduce((sum, r) => sum + Number(r.children_served), 0);
      expect(orgWide).toBeGreaterThan(0);
      expect(orgWide).toBeLessThanOrEqual(sumPrograms);
    }

    // Small counts exist on purpose so suppression shows up in the demo
    const tinyEnrolment = data.class_enrolment.filter((e) => Number(e.enrolled) >= 1 && Number(e.enrolled) < 5);
    expect(tinyEnrolment.length).toBeGreaterThan(0);
    const tinyDemos = data.demographic_counts.filter((d) => Number(d.children) >= 1 && Number(d.children) < 5);
    expect(tinyDemos.length).toBeGreaterThan(0);

    // At least one current-year budget line has no actuals ("Can't tell yet")
    const actualLineIds = new Set(data.budget_actuals.map((a) => Number(a.line_id)));
    const linesWithoutActuals = data.budget_lines.filter((l) => !actualLineIds.has(Number(l.line_id)));
    expect(linesWithoutActuals.length).toBeGreaterThan(0);
  });
});
