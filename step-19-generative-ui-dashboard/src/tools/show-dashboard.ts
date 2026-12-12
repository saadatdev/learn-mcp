import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { type DashboardInput, type DashboardOutput, dashboardInputSchema, dashboardOutputSchema } from "../contracts/dashboard";
import { describeDashboard } from "../contracts/dashboard-text";
import { forTenant } from "../db/client";
import { buildPanel } from "../dashboard/panels";
import { PeriodError, comparisonPeriod, resolvePeriod } from "../dashboard/period";
import { HAS_SALES_SQL } from "../sales/questions";
import type { TenantContext } from "../tenant/context";
import { widgetMeta } from "../ui/widgets";
import { utcDates } from "./create-order";
import { toolError, withToolErrors } from "./errors";

// Step 19: show_dashboard, the bootcamp's north star in one tool. The user
// asks in plain language ("how did we do last quarter?"); the model composes a
// screen from the approved widget library (src/contracts/dashboard.ts) by
// choosing panels and a period; this tool fills every panel from the caller's
// own company and the Dashboard widget (widgets/dashboard.tsx) draws them.
//
// The model chooses WHAT to show, never the data and never the markup:
//  - the layout is checked against a strict schema (only the library's panel
//    types and settings; anything else is refused before this code runs);
//  - every number is fetched here, inside forTenant, for the company in the
//    verified token: no input names a company or user;
//  - panels the caller may not see come back "not_allowed" with no data;
//  - totals are computed here, so the result carries what the screen draws,
//    not the orders behind it.
// The widget calls this same tool again (through the host, with the user's own
// token) when the user picks another period, so that call is checked exactly
// like the model's.

/** The dashboard heading when the model gives none. */
const DEFAULT_TITLE = "Sales dashboard";

/** The handler for one caller. Exported so tests can call it directly with a fixed "today". */
export function showDashboardHandler(tenant: TenantContext, today: () => string = () => utcDates().today) {
  return withToolErrors(
    "show_dashboard",
    "Try once more; if it fails again, answer from get_sales_summary and list_orders, and tell the user the dashboard is unavailable.",
    async (input: DashboardInput, ctx: Pick<ServerContext, "http">) => {
      let period;
      try {
        period = resolvePeriod(input, today());
      } catch (error) {
        if (error instanceof PeriodError) return toolError(`${error.message} Then call show_dashboard again.`);
        throw error;
      }
      const comparison = comparisonPeriod(period, input.compareTo);
      const context = { tenant, ctx, period, comparison };

      const hasSales = await forTenant(tenant, async (query) => (await query<{ has_sales: boolean }>(HAS_SALES_SQL))[0]?.has_sales ?? false);
      // One panel at a time: each opens its own transaction (or Durable Object
      // call), and a few in a row keep the database connections few.
      const panels = [];
      for (const [index, spec] of input.panels.entries()) panels.push(await buildPanel(spec, index, context));

      const output: DashboardOutput = {
        title: input.title ?? DEFAULT_TITLE,
        period,
        comparison,
        compareTo: input.compareTo,
        companyHasSalesData: hasSales,
        layout: input.panels,
        panels,
      };
      return { content: [{ type: "text" as const, text: describeDashboard(output) }], structuredContent: output };
    },
  );
}

export function registerShowDashboard(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Compose an interactive dashboard for the signed-in company from a library of approved panels, filled with live " +
        "data: kpis (headline numbers with their change), chart (trend by month, or ranking by product or customer), table " +
        "(orders, top products or top customers), report (the newest sales report), draft (the user's draft order), " +
        "imports (an admin's newest bulk import) and order_form (enter an order). You choose the panels and the period; the " +
        "server fetches every number and decides what this user may see. Use it when the user wants an overview or a " +
        "screen that combines views, or asks an open question about performance, for example \"how did we do last " +
        "quarter?\" (period last_quarter: kpis, chart by month, table top_products), \"give me a dashboard for this " +
        "month\", \"show my pending imports and my draft order\" (imports, draft) or \"where are we against last year?\" " +
        "(compareTo same_period_last_year). Pick the fewest panels that answer the question. For one chart or one table " +
        "on its own, get_sales_summary or list_orders are simpler; for a whole monthly review, follow the " +
        "monthly-sales-review skill (or read_skill). The user can change the period on the dashboard, and the widget tells " +
        "you when they do. The user already sees the dashboard, so give the headline and what stands out instead of " +
        "repeating its numbers. If the user asks for something the library can't show, say so and answer in text. Reads " +
        "only the signed-in company's data and changes nothing. Amounts are in Pakistani rupees (PKR).",
      inputSchema: dashboardInputSchema,
      outputSchema: dashboardOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("dashboard"),
    },
    showDashboardHandler(tenant),
  );
}
