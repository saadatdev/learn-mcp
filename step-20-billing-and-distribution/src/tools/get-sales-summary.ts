import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { type SalesSummaryOutput, salesSummaryOutputSchema } from "../contracts/sales-summary";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { HAS_SALES_SQL } from "../sales/questions";
import {
  GROUP_COUNT,
  SUMMARY_GROUPS,
  SUMMARY_SQL,
  SUMMARY_TOTALS_SQL,
  type SummaryGroup,
  type SummaryRow,
  type SummaryTotals,
} from "../sales/summary";
import { widgetMeta } from "../ui/widgets";
import { toolError, withToolErrors } from "./errors";
import { dateSchema } from "./list-orders";

// Sales totals grouped by month, product or customer, for any date range: a
// handful of rows instead of hundreds of orders, so the answer fits easily in
// the model's context.

export const DEFAULT_GROUPS = 12;
export const MAX_GROUPS = 50;

const inputSchema = z.object({
  groupBy: z
    .enum(SUMMARY_GROUPS)
    .describe(
      "How to group the totals:\n" +
        "- month: one row per month, latest month first\n" +
        "- product: one row per product, highest revenue first\n" +
        "- customer: one row per customer, highest revenue first",
    ),
  from: dateSchema.optional().describe("Only sales on or after this date (YYYY-MM-DD)."),
  to: dateSchema.optional().describe("Only sales on or before this date (YYYY-MM-DD)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_GROUPS)
    .default(DEFAULT_GROUPS)
    .describe(`How many rows (months, products or customers) to return (default ${DEFAULT_GROUPS}, at most ${MAX_GROUPS}).`),
});
type Input = z.infer<typeof inputSchema>;

// The result's shape lives in src/contracts/sales-summary.ts, shared with the
// SalesChart widget that draws it: one schema for the tool and the screen.
const outputSchema = salesSummaryOutputSchema;
type Output = SalesSummaryOutput;

const MONEY = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const NOUN: Record<SummaryGroup, [string, string]> = { month: ["month", "months"], product: ["product", "products"], customer: ["customer", "customers"] };

function summarize(output: Output): string {
  if (!output.companyHasSalesData) {
    return "This company has no sales data yet, so there is nothing to summarize. Tell the user their sales tables are empty.";
  }
  const range = output.from || output.to ? ` from ${output.from ?? "the start"} to ${output.to ?? "today"}` : "";
  const [one, many] = NOUN[output.groupBy];
  if (output.totals.orders === 0) return `No sales${range}.`;
  const head =
    `Sales${range}: ${output.totals.orders} orders, ${output.totals.units} units, PKR ${MONEY.format(output.totals.revenue)}, ` +
    `across ${output.groups} ${output.groups === 1 ? one : many}.`;
  const shown = output.rows.slice(0, 5).map((r) => `${r.label} PKR ${MONEY.format(r.revenue)}`).join("; ");
  const more = output.moreGroups ? ` Showing ${output.rows.length} of ${output.groups}.` : "";
  return `${head} By ${one}: ${shown}${output.rows.length > 5 ? "; …" : ""}.${more}`;
}

/**
 * Step 9: registered with registerAppTool, so a host with MCP Apps draws the
 * result in the SalesChart widget (bars, with buttons to regroup by month,
 * product or customer, which call get_sales_summary again through the host).
 */
export function registerGetSalesSummary(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize my company's sales",
      description:
        "Show the signed-in company's sales totals as a bar chart, by month, by product or by customer, for an " +
        "optional date range: orders, units and revenue per group, plus the grand totals. In the chart the user can " +
        "switch between revenue, orders and units and regroup it; apps without MCP Apps show the same data as text. " +
        "Use it when the user wants totals, a trend, a comparison or a ranking, or asks for a chart or graph, such as " +
        "\"chart my revenue by month this year\", \"how are sales trending\", \"my best products in Q3\" or \"how much " +
        "did each customer spend since July\". Prefer it to answer_business_question for any total by month, product " +
        "or customer. Don't use it to see individual orders (list_orders shows a table) or to enter an order " +
        "(open_order_form shows a form). The user already sees the chart, so give the headline (the highest, the " +
        "lowest, the trend) instead of repeating every number. For a whole monthly review, follow this server's " +
        "monthly-sales-review skill (or read_skill), which says which calls to make. For an overview that combines " +
        "headline numbers, a chart and a table on one screen (\"how did we do last quarter?\"), use show_dashboard " +
        "instead. Reads only the signed-in company's " +
        "data and changes nothing. Amounts are in Pakistani rupees (PKR).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("sales-chart"),
    },
    withToolErrors(
      "get_sales_summary",
      "Try once more; if it fails again, tell the user the sales database is unavailable right now.",
      async ({ groupBy, from, to, limit }: Input) => {
        if (from && to && from > to) {
          return toolError(`"from" (${from}) is after "to" (${to}). Swap them, or leave one out, and call get_sales_summary again.`);
        }
        const range = [from ?? null, to ?? null];

        const result = await forTenant(tenant, async (query) => {
          const hasSales = (await query<{ has_sales: boolean }>(HAS_SALES_SQL))[0]?.has_sales ?? false;
          const totals = (await query<SummaryTotals>(SUMMARY_TOTALS_SQL, range))[0]!;
          const rows = await query<SummaryRow>(SUMMARY_SQL[groupBy], [...range, limit]);
          return { hasSales, totals, rows };
        });

        const groups = result.totals[GROUP_COUNT[groupBy]];
        const output: Output = {
          groupBy,
          from: from ?? null,
          to: to ?? null,
          companyHasSalesData: result.hasSales,
          rows: result.rows,
          totals: { orders: result.totals.orders, units: result.totals.units, revenue: result.totals.revenue },
          groups,
          moreGroups: groups > result.rows.length,
        };
        return { content: [{ type: "text" as const, text: summarize(output) }], structuredContent: output };
      },
    ),
  );
}
