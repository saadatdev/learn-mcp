import { z } from "zod";

// What list_orders and get_order return in structuredContent: one schema each,
// used three ways (AGENTS.md, "one schema for every tool output"):
//  - the tools declare it as their outputSchema, so clients see its JSON Schema;
//  - the SDK checks every result against it before sending;
//  - the OrdersTable widget (widgets/orders-table.tsx) parses what it receives
//    with it, so a malformed payload shows a clear message, not a broken table.
//
// Everything in src/contracts/ is pure Zod: no database, no Worker APIs. The
// widget build bundles these files into browser code, so they must stay that way.

export const orderSummarySchema = z.object({
  order_no: z.string(),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int().describe("How many products are on the order."),
  total: z.number().describe("The order's total in PKR, at the prices of the day."),
});
export type OrderSummary = z.infer<typeof orderSummarySchema>;

export const orderFiltersSchema = z.object({
  from: z.string().nullable(),
  to: z.string().nullable(),
  customer: z.string().nullable(),
  product: z.string().nullable(),
});
export type OrderFiltersOutput = z.infer<typeof orderFiltersSchema>;

export const listOrdersOutputSchema = z.object({
  companyHasSalesData: z.boolean().describe("False when the company has no orders at all yet."),
  filters: orderFiltersSchema,
  matching: z.object({
    orders: z.number().int().describe("Orders matching the filters, on all pages together."),
    revenue: z.number().describe("Their combined total in PKR."),
  }),
  orders: z.array(orderSummarySchema).describe("This page, newest first."),
  nextCursor: z.string().nullable().describe("Pass as cursor, with the same filters, for the next page. Null on the last page."),
});
export type ListOrdersOutput = z.infer<typeof listOrdersOutputSchema>;

export const orderLineSchema = z.object({
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.number().describe("The price agreed on the day of the sale, in PKR."),
  line_total: z.number(),
});

/** One order in full: get_order's result, and create_order's (a new order is shown the same way). */
export const orderDetailSchema = z.object({
  order_no: z.string(),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer: z.object({ name: z.string(), email: z.string(), city: z.string() }),
  lines: z.array(orderLineSchema),
  total: z.number().describe("The order's total in PKR."),
});
export type OrderDetail = z.infer<typeof orderDetailSchema>;
