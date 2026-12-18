import { describe, expect, it } from "vitest";
import { EXPLORE_TABLES, EXPLORE_VIEWS, ExploreError, MAX_FILTERS, MAX_ROWS, buildExploreQuery } from "../src/domain/explore";

describe("explore_data query builder (src/domain/explore.ts)", () => {
  it("never exposes student tables, unanswered_questions or org_settings", () => {
    for (const forbidden of ["class_enrolment", "program_reach", "demographic_counts", "unanswered_questions", "org_settings"]) {
      expect(EXPLORE_TABLES).not.toContain(forbidden);
      expect(() => buildExploreQuery({ table: forbidden as never, operation: "list" })).toThrow(ExploreError);
    }
  });

  it("marks only budget_lines and budget_actuals as directorOnly", () => {
    const directorOnly = EXPLORE_TABLES.filter((t) => EXPLORE_VIEWS[t].directorOnly).sort();
    expect(directorOnly).toEqual(["budget_actuals", "budget_lines"]);
  });

  it("builds parameterised SQL for list with filters, order, descending, and limit+1 truncation check", () => {
    const q = buildExploreQuery({
      table: "grants",
      operation: "list",
      columns: ["name", "funder", "amount_awarded"],
      filters: [
        { column: "status", op: "eq", value: "awarded" },
        { column: "funder", op: "contains", value: "100%_test" },
        { column: "amount_awarded", op: "gte", value: 10000 },
        { column: "decided_on", op: "is_not_empty" },
      ],
      orderBy: "amount_awarded",
      descending: true,
      limit: 10,
    });
    expect(q.sql).toContain("WHERE g.org_id = $1");
    expect(q.sql).toContain("g.status = $2::text");
    expect(q.sql).toContain("f.name ILIKE $3::text");
    expect(q.sql).toContain("g.amount_awarded >= $4::numeric");
    expect(q.sql).toContain("g.decided_on IS NOT NULL");
    expect(q.sql).toContain("ORDER BY g.amount_awarded DESC NULLS LAST LIMIT 11");
    expect(q.params).toEqual(["awarded", "%100\\%\\_test%", 10000]);
    expect(q.untrustedColumns).toEqual(["name", "funder"]);
    expect(q.limit).toBe(10);
  });

  it("clamps limit to 1..MAX_ROWS", () => {
    expect(buildExploreQuery({ table: "sites", operation: "list", limit: 999 }).limit).toBe(MAX_ROWS);
    expect(buildExploreQuery({ table: "sites", operation: "list", limit: 0 }).limit).toBe(1);
    expect(buildExploreQuery({ table: "sites", operation: "list", limit: -5 }).limit).toBe(1);
  });

  it("builds count and sum queries with and without groupBy", () => {
    const countAll = buildExploreQuery({ table: "sites", operation: "count" });
    expect(countAll.sql).toMatch(/^SELECT count\(\*\)::int AS "count" FROM sites AS s WHERE s\.org_id = \$1$/);
    expect(countAll.columns).toEqual(["count"]);

    const countGrouped = buildExploreQuery({ table: "sites", operation: "count", groupBy: "kind" });
    expect(countGrouped.sql).toContain("GROUP BY s.kind");
    expect(countGrouped.columns).toEqual(["kind", "count"]);

    const sumGrouped = buildExploreQuery({
      table: "grant_payments",
      operation: "sum",
      columns: ["amount"],
      groupBy: "funder",
    });
    expect(sumGrouped.sql).toContain('coalesce(sum(gp.amount), 0)::float8 AS "sum_amount"');
    expect(sumGrouped.untrustedColumns).toEqual(["funder"]);
  });

  it("refuses unknown columns, bad filter types, too many filters, and invalid sums", () => {
    expect(() => buildExploreQuery({ table: "sites", operation: "list", columns: ["org_id"] })).toThrow(ExploreError);
    expect(() => buildExploreQuery({ table: "sites", operation: "list", orderBy: "site_id" })).toThrow(ExploreError);
    expect(() => buildExploreQuery({ table: "grants", operation: "list", filters: [{ column: "fiscal_year", op: "eq", value: "not-a-number" }] })).toThrow(ExploreError);
    expect(() => buildExploreQuery({ table: "grants", operation: "list", filters: [{ column: "decided_on", op: "gte", value: "2026/01/01" }] })).toThrow(ExploreError);
    expect(() => buildExploreQuery({ table: "grants", operation: "list", filters: [{ column: "restricted", op: "eq", value: "yes" }] })).toThrow(ExploreError);
    expect(() => buildExploreQuery({ table: "grants", operation: "list", filters: [{ column: "fiscal_year", op: "contains", value: "2026" }] })).toThrow(ExploreError);
    expect(() => buildExploreQuery({ table: "grants", operation: "list", filters: [{ column: "status", op: "eq" }] })).toThrow(ExploreError);
    expect(() =>
      buildExploreQuery({
        table: "sites",
        operation: "list",
        filters: Array.from({ length: MAX_FILTERS + 1 }, () => ({ column: "kind", op: "eq" as const, value: "school" })),
      }),
    ).toThrow(ExploreError);
    expect(() => buildExploreQuery({ table: "grants", operation: "sum", columns: ["name"] })).toThrow(ExploreError);
    expect(() => buildExploreQuery({ table: "grants", operation: "sum", columns: ["amount_requested", "amount_awarded"] })).toThrow(ExploreError);
  });
});
