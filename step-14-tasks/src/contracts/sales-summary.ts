import { z } from "zod";

// What get_sales_summary returns in structuredContent, shared by the tool and
// the SalesChart widget (widgets/sales-chart.tsx). Pure Zod, see orders.ts.

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

export const summaryRowSchema = z.object({
  key: z.string().describe("Month (YYYY-MM), product name or customer email."),
  label: z.string().describe("For people: \"November 2026\", \"Product (Category)\" or \"Customer, City\"."),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number().describe("PKR, at the prices of the day of each sale."),
});
export type SummaryRowOutput = z.infer<typeof summaryRowSchema>;

export const salesSummaryOutputSchema = z.object({
  groupBy: z.enum(SUMMARY_GROUPS),
  from: z.string().nullable(),
  to: z.string().nullable(),
  companyHasSalesData: z.boolean().describe("False when the company has no orders at all yet."),
  rows: z.array(summaryRowSchema).describe("One row per group, in the order described by groupBy."),
  totals: z
    .object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() })
    .describe("All sales in the date range together, including groups beyond the limit."),
  groups: z.number().int().describe("How many months, products or customers had sales in the range."),
  moreGroups: z.boolean().describe("True when there are more groups than rows returned; raise limit to see them."),
});
export type SalesSummaryOutput = z.infer<typeof salesSummaryOutputSchema>;
