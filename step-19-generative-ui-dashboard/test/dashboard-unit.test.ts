import { describe, expect, it } from "vitest";
import dashboardCasesJson from "../evals/dashboard-cases.json";
import { connectorCases, parseCases, score, toServerTools } from "../scripts/lib/evals";
import { MAX_PANELS, type DashboardOutput, dashboardInputSchema } from "../src/contracts/dashboard";
import { describeChangedView, describeDashboard } from "../src/contracts/dashboard-text";
import { changeOf } from "../src/dashboard/panels";
import { PeriodError, comparisonPeriod, labelFor, presetRange, resolvePeriod } from "../src/dashboard/period";
import { scaleBars } from "../widgets/shared/chart";
import { cell, change, percent } from "../widgets/shared/format";

// Step 19 unit tests (no Neon, no network):
//   - dashboardInputSchema strict layout validation & XSS/control-char rejection
//   - period.ts UTC preset resolution, whole-month comparisons, leap years & errors
//   - dashboard-text.ts summaries and describeChangedView
//   - panels.ts changeOf arithmetic
//   - widgets/shared/chart.ts & format.ts helpers (scaleBars, percent, change, cell)
//   - evals/dashboard-cases.json (20 prompts) parsed & scored offline

describe("dashboard layout schema (src/contracts/dashboard.ts)", () => {
  it("accepts valid layouts, fills defaults, and allows up to two charts or two tables", () => {
    const parsed = dashboardInputSchema.parse({
      title: "Q3 executive review",
      period: "last_quarter",
      panels: [
        { type: "kpis" },
        { type: "chart", groupBy: "month" },
        { type: "chart", groupBy: "product", metric: "units", limit: 5 },
        { type: "table", source: "orders" },
        { type: "table", source: "top_customers", limit: 5 },
        { type: "report" },
      ],
    });
    expect(parsed.compareTo).toBe("previous_period");
    expect(parsed.panels).toHaveLength(MAX_PANELS);
    expect(parsed.panels[0]).toEqual({ type: "kpis", metrics: ["revenue", "orders", "average_order_value"] });
    expect(parsed.panels[1]).toEqual({ type: "chart", groupBy: "month", metric: "revenue", limit: 12 });
    expect(parsed.panels[3]).toEqual({ type: "table", source: "orders", limit: 10 });
  });

  it("refuses unknown panel types, unknown keys (including orgId/userId), 0 or 7+ panels, and duplicate single panels", () => {
    // Unknown panel type
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "html_embed" }] }).success).toBe(false);
    // Extra keys on root or panel (including tenant/user smuggling)
    expect(dashboardInputSchema.safeParse({ orgId: "org_other", panels: [{ type: "kpis" }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "kpis", userId: "u_other" }] }).success).toBe(false);
    // 0 panels and >6 panels
    expect(dashboardInputSchema.safeParse({ panels: [] }).success).toBe(false);
    expect(
      dashboardInputSchema.safeParse({
        panels: Array.from({ length: MAX_PANELS + 1 }, () => ({ type: "chart", groupBy: "month" })),
      }).success,
    ).toBe(false);
    // Duplicate single panels (kpis, report, draft, imports, order_form)
    for (const type of ["kpis", "report", "draft", "imports", "order_form"] as const) {
      expect(dashboardInputSchema.safeParse({ panels: [{ type }, { type }] }).success, type).toBe(false);
    }
  });

  it("refuses dashboard or panel titles with angle brackets, control chars, or blank strings", () => {
    expect(dashboardInputSchema.safeParse({ title: "<script>alert(1)</script>", panels: [{ type: "kpis" }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ title: "Sales\u0007bell", panels: [{ type: "kpis" }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ title: "   ", panels: [{ type: "kpis" }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "kpis", title: "<b>KPIs</b>" }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ title: "A".repeat(81), panels: [{ type: "kpis" }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "kpis", title: "B".repeat(61) }] }).success).toBe(false);
  });

  it("enforces panel metric and row-limit bounds", () => {
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "kpis", metrics: [] }] }).success).toBe(false);
    expect(
      dashboardInputSchema.safeParse({
        panels: [{ type: "kpis", metrics: ["revenue", "orders", "units", "average_order_value", "active_customers"] }],
      }).success,
    ).toBe(false);
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "chart", groupBy: "month", limit: 0 }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "chart", groupBy: "month", limit: 25 }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "table", source: "orders", limit: 0 }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ panels: [{ type: "table", source: "orders", limit: 21 }] }).success).toBe(false);
  });
});

describe("dashboard periods and comparisons (src/dashboard/period.ts)", () => {
  it("resolves all 9 presets in UTC with expected labels", () => {
    const today = "2026-12-12";
    expect(resolvePeriod({ period: "this_month" }, today)).toEqual({
      preset: "this_month",
      from: "2026-12-01",
      to: "2026-12-12",
      label: "December 2026 so far",
    });
    expect(resolvePeriod({ period: "last_month" }, today)).toEqual({
      preset: "last_month",
      from: "2026-11-01",
      to: "2026-11-30",
      label: "November 2026",
    });
    expect(resolvePeriod({ period: "this_quarter" }, today)).toEqual({
      preset: "this_quarter",
      from: "2026-10-01",
      to: "2026-12-12",
      label: "Q4 2026 so far",
    });
    expect(resolvePeriod({ period: "last_quarter" }, today)).toEqual({
      preset: "last_quarter",
      from: "2026-07-01",
      to: "2026-09-30",
      label: "Q3 2026",
    });
    expect(resolvePeriod({ period: "this_year" }, today)).toEqual({
      preset: "this_year",
      from: "2026-01-01",
      to: "2026-12-12",
      label: "2026 so far",
    });
    expect(resolvePeriod({ period: "last_year" }, today)).toEqual({
      preset: "last_year",
      from: "2025-01-01",
      to: "2025-12-31",
      label: "2025",
    });
    expect(resolvePeriod({ period: "last_30_days" }, today)).toEqual({
      preset: "last_30_days",
      from: "2026-11-13",
      to: "2026-12-12",
      label: "Last 30 days",
    });
    expect(resolvePeriod({ period: "last_90_days" }, today)).toEqual({
      preset: "last_90_days",
      from: "2026-09-14",
      to: "2026-12-12",
      label: "Last 90 days",
    });
    expect(resolvePeriod({ period: "all_time" }, today)).toEqual({
      preset: "all_time",
      from: null,
      to: null,
      label: "All time",
    });
    expect(presetRange("last_month", "2026-01-15")).toEqual({ from: "2025-12-01", to: "2025-12-31" });
  });

  it("compares whole months cleanly (Q1 2025 vs Q4 2024), clamps month-ends/leap days, and drops pre-2000 comparisons", () => {
    const q1 = resolvePeriod({ from: "2025-01-01", to: "2025-03-31" }, "2026-12-12");
    expect(q1.label).toBe("Q1 2025");
    expect(comparisonPeriod(q1, "previous_period")).toEqual({
      preset: null,
      from: "2024-10-01",
      to: "2024-12-31",
      label: "Q4 2024",
    });

    // 31 March "this_month" compares with full February (28 days in 2026).
    const mar31 = resolvePeriod({ period: "this_month" }, "2026-03-31");
    expect(comparisonPeriod(mar31, "previous_period")).toEqual({
      preset: null,
      from: "2026-02-01",
      to: "2026-02-28",
      label: "February 2026",
    });

    // Leap day 2024-02-29 same_period_last_year -> 2023-02-28.
    const leap = resolvePeriod({ from: "2024-02-01", to: "2024-02-29" }, "2026-12-12");
    expect(comparisonPeriod(leap, "same_period_last_year")).toEqual({
      preset: null,
      from: "2023-02-01",
      to: "2023-02-28",
      label: "February 2023",
    });

    // Custom non-month range compares with equal-length days before.
    const tenDays = resolvePeriod({ from: "2026-06-10", to: "2026-06-19" }, "2026-12-12");
    expect(comparisonPeriod(tenDays, "previous_period")).toEqual({
      preset: null,
      from: "2026-05-31",
      to: "2026-06-09",
      label: "2026-05-31 to 2026-06-09",
    });

    // all_time or none -> null; comparison before 2000-01-01 -> null.
    expect(comparisonPeriod(resolvePeriod({ period: "all_time" }, "2026-12-12"), "previous_period")).toBeNull();
    expect(comparisonPeriod(resolvePeriod({ period: "this_year" }, "2026-12-12"), "none")).toBeNull();
    expect(comparisonPeriod(resolvePeriod({ from: "2000-01-01", to: "2000-01-10" }, "2026-12-12"), "previous_period")).toBeNull();
  });

  it("throws PeriodError for incomplete, inverted, pre-2000, or future custom ranges", () => {
    expect(() => resolvePeriod({ from: "2026-01-01" }, "2026-12-12")).toThrow(PeriodError);
    expect(() => resolvePeriod({ from: "2026-05-01", to: "2026-04-01" }, "2026-12-12")).toThrow(PeriodError);
    expect(() => resolvePeriod({ from: "1999-12-31", to: "2000-01-10" }, "2026-12-12")).toThrow(PeriodError);
    expect(() => resolvePeriod({ from: "2027-01-01", to: "2027-01-10" }, "2026-12-12")).toThrow(PeriodError);
    expect(labelFor("2026-05-05", "2026-05-05")).toBe("2026-05-05");
  });
});

describe("dashboard text summaries and changeOf (dashboard-text.ts, panels.ts)", () => {
  it("computes changeOf safely and formats describeDashboard & describeChangedView", () => {
    expect(changeOf(120, 100)).toBe(0.2);
    expect(changeOf(75, 100)).toBe(-0.25);
    expect(changeOf(50, 0)).toBeNull();
    expect(changeOf(50, null)).toBeNull();

    const output: DashboardOutput = {
      title: "Q4 check",
      period: { preset: "this_quarter", from: "2026-10-01", to: "2026-12-12", label: "Q4 2026 so far" },
      comparison: { preset: null, from: "2026-07-01", to: "2026-09-12", label: "2026-07-01 to 2026-09-12" },
      compareTo: "previous_period",
      companyHasSalesData: true,
      layout: [{ type: "kpis", metrics: ["revenue", "orders"] }, { type: "imports" }],
      panels: [
        {
          type: "kpis",
          index: 0,
          title: "Headline numbers",
          status: "ok",
          message: null,
          data: {
            metrics: [
              { metric: "revenue", label: "Revenue", format: "money", value: 50000, previous: 40000, change: 0.25 },
              { metric: "orders", label: "Orders", format: "count", value: 12, previous: 12, change: 0 },
            ],
          },
        },
        {
          type: "imports",
          index: 1,
          title: "Your latest import",
          status: "not_allowed",
          message: "Only company admins run bulk imports.",
          data: null,
        },
      ],
    };

    const summary = describeDashboard(output);
    expect(summary).toContain("Q4 check, Q4 2026 so far.");
    expect(summary).toContain("Changes are against 2026-07-01 to 2026-09-12.");
    expect(summary).toContain("Revenue PKR 50,000 (+25%)");
    expect(summary).toContain("Your latest import: Only company admins run bulk imports.");

    const changed = describeChangedView(output);
    expect(changed).toContain("The user changed the dashboard on screen to Q4 2026 so far (2026-10-01 to 2026-12-12).");
    expect(changed).toContain("Answer follow-up questions about this period unless the user names another.");
  });
});

describe("widget library pure helpers (widgets/shared/chart.ts, format.ts)", () => {
  const plain = (s: string) => s.replace(/\u00a0/g, " ");

  it("scaleBars sizes rows proportionally without mutating order and handles all-zero/empty rows", () => {
    expect(
      scaleBars([
        { key: "a", label: "Alpha", value: 50 },
        { key: "b", label: "Beta", value: 200 },
      ]),
    ).toEqual([
      { key: "a", label: "Alpha", value: 50, percent: 25 },
      { key: "b", label: "Beta", value: 200, percent: 100 },
    ]);
    expect(scaleBars([{ key: "z", label: "Zero", value: 0 }])).toEqual([{ key: "z", label: "Zero", value: 0, percent: 0 }]);
    expect(scaleBars([])).toEqual([]);
  });

  it("percent, change, and cell format numbers cleanly and keep text cells as plain text", () => {
    expect(percent(0.237, "en-US")).toBe("23.7%");
    expect(change(0.12, "en-US")).toBe("+12%");
    expect(change(-0.05, "en-US")).toBe("-5%");
    expect(change(null, "en-US")).toBe("–");

    expect(cell(null, "money", "en-US")).toBe("–");
    expect(cell("", "text", "en-US")).toBe("–");
    expect(cell("<script>x</script>", "text", "en-US")).toBe("<script>x</script>");
    expect(plain(cell(12500, "money", "en-US"))).toBe("PKR 12,500");
    expect(cell(42, "count", "en-US")).toBe("42");
    expect(cell(0.5, "percent", "en-US")).toBe("50%");
    expect(cell("2026-12-01", "date", "en-US")).toBe("2026-12-01");
  });
});

describe("20-prompt dashboard eval dataset (evals/dashboard-cases.json)", () => {
  it("parses all 20 cases, covers managers and staff, and scores dashboard & single-tool cases cleanly", () => {
    const cases = parseCases(dashboardCasesJson);
    expect(cases).toHaveLength(20);
    expect(cases.some((c) => c.persona === "manager")).toBe(true);
    expect(cases.some((c) => c.persona === "staff")).toBe(true);
    expect(cases.filter((c) => c.expect.tool === "show_dashboard")).toHaveLength(16);

    const mockTools = toServerTools([
      { name: "show_dashboard", annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: "ui://stockroom/dashboard.html" } } },
      { name: "get_sales_summary", annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: "ui://stockroom/sales-chart.html" } } },
      { name: "list_orders", annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: "ui://stockroom/orders-table.html" } } },
      { name: "open_order_form", annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: "ui://stockroom/order-form.html" } } },
    ]);

    const { run, refused } = connectorCases(cases, mockTools);
    expect(refused).toEqual([]);
    expect(run).toHaveLength(19);

    for (const c of cases) {
      const tool = Array.isArray(c.expect.tool) ? c.expect.tool[0]! : c.expect.tool;
      const result = score(c, { tool, args: c.expect.args ?? {}, stopReason: tool ? "tool_use" : "end_turn" }, mockTools);
      expect(result.pass, `${c.id}: ${result.note}`).toBe(true);
    }
  });
});
