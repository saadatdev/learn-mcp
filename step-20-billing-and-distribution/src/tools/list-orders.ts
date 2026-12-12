import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { type ListOrdersOutput, listOrdersOutputSchema } from "../contracts/orders";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { widgetMeta } from "../ui/widgets";
import {
  ORDER_PAGE_SQL,
  ORDER_TOTALS_SQL,
  type OrderFilters,
  type OrderRow,
  decodeCursor,
  encodeCursor,
  filterParams,
  filtersFingerprint,
} from "../sales/orders";
import { HAS_SALES_SQL } from "../sales/questions";
import { toolError, withToolErrors } from "./errors";

// Page through the signed-in company's orders, newest first, a small page at a
// time. Each page carries the totals for everything that matches, so the model
// can answer "how many" without fetching every page, and a cursor for the next.

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 50;
const MAX_CURSOR_LENGTH = 200;

/** A date the model may send: YYYY-MM-DD. Shared with get_sales_summary. */
export const dateSchema = z.iso.date();

/** Part of a name to search for. Bound as a parameter, never pasted into SQL. */
const nameSearch = z.string().trim().min(1).max(100);

const inputSchema = z.object({
  from: dateSchema.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
  to: dateSchema.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
  customer: nameSearch
    .optional()
    .describe("Only orders from customers whose name contains this text (case doesn't matter), e.g. \"ayesha\"."),
  product: nameSearch
    .optional()
    .describe("Only orders with at least one line for a product whose name contains this text, e.g. \"hex bolt\"."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE)
    .describe(`How many orders per page (default ${DEFAULT_PAGE_SIZE}, at most ${MAX_PAGE_SIZE}).`),
  cursor: z
    .string()
    .max(MAX_CURSOR_LENGTH)
    .optional()
    .describe("To get the next page: nextCursor from the previous call, with the same filters. Leave out for the first page."),
});
type Input = z.infer<typeof inputSchema>;

// The result's shape lives in src/contracts/orders.ts, shared with the
// OrdersTable widget that renders it: one schema for the tool and the screen.
const outputSchema = listOrdersOutputSchema;
type Output = ListOrdersOutput;

const MONEY = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function describeFilters({ from, to, customer, product }: OrderFilters): string {
  const parts = [
    from && to ? `from ${from} to ${to}` : from ? `from ${from}` : to ? `up to ${to}` : "",
    customer ? `customer name contains "${customer}"` : "",
    product ? `product name contains "${product}"` : "",
  ].filter(Boolean);
  return parts.length ? ` (${parts.join("; ")})` : "";
}

/** A short text version: the count, the first few orders, and how to go on. */
function summarize(output: Output, filters: OrderFilters, firstPage: boolean): string {
  if (!output.companyHasSalesData) {
    return "This company has no orders yet, so there is nothing to list. Tell the user their sales tables are empty.";
  }
  const scope = `${output.matching.orders} matching order${output.matching.orders === 1 ? "" : "s"}${describeFilters(filters)}, ` +
    `worth PKR ${MONEY.format(output.matching.revenue)} in total`;
  if (output.orders.length === 0) return `${scope}. ${firstPage ? "None to show." : "No more orders after the previous page."}`;
  const shown = output.orders
    .slice(0, 5)
    .map((o) => `${o.order_no} ${o.order_date} ${o.customer} PKR ${MONEY.format(o.total)}`)
    .join("; ");
  const more = output.nextCursor ? " More orders follow: call again with nextCursor." : " This is the last page.";
  return `${scope}. This page has ${output.orders.length}: ${shown}${output.orders.length > 5 ? "; …" : ""}.${more}`;
}

/**
 * Step 9: registered with ext-apps' registerAppTool, which is server.registerTool
 * plus _meta.ui.resourceUri: the OrdersTable widget's ui:// page. A host with
 * MCP Apps shows the result in that table (with "Show more orders", which
 * calls list_orders again with nextCursor, and a row's lines, which calls
 * get_order); any other host shows the text answer below.
 */
export function registerListOrders(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List my company's orders",
      description:
        "Show the signed-in company's orders as an interactive table (newest first, one page at a time), where the " +
        "user can open an order's lines and load more orders; apps without MCP Apps show the same data as text. Each " +
        "row has the order's number, date, customer, city, number of lines and total. Use it when the user wants to " +
        "see, list, find, browse or check individual orders, for example \"show my orders from Ayesha Traders in " +
        "November\" or \"which orders included hex bolts\". Filter by date range, part of a customer's name or part " +
        "of a product's name. Every page also gives the number and total value of all matching orders, so you rarely " +
        "need more than the first page; to see more, call again with nextCursor and the same filters. Don't use it " +
        "for totals, trends or rankings (get_sales_summary shows those as a chart), to enter a new order " +
        "(open_order_form shows a form) or for one order whose number the user gives (get_order). The user already " +
        "sees the table, so answer in a sentence or two instead of repeating every row. For a whole monthly review, " +
        "follow this server's monthly-sales-review skill (or read_skill). To show orders next to headline numbers or " +
        "a chart, use show_dashboard instead. Reads only the signed-in company's data and " +
        "changes nothing. Amounts are in Pakistani rupees (PKR).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("orders-table"),
    },
    withToolErrors(
      "list_orders",
      "Try once more; if it fails again, tell the user the sales database is unavailable right now.",
      async ({ from, to, customer, product, limit, cursor }: Input) => {
        const filters: OrderFilters = { from, to, customer, product };
        if (from && to && from > to) {
          return toolError(`"from" (${from}) is after "to" (${to}). Swap them, or leave one out, and call list_orders again.`);
        }

        const fingerprint = filtersFingerprint(filters);
        let after: { d: string; id: number } | null = null;
        if (cursor !== undefined) {
          const decoded = decodeCursor(cursor);
          if (!decoded) {
            return toolError(
              "That cursor isn't valid: it may have been shortened or changed. Call list_orders again without a cursor to " +
                "start from the newest order.",
            );
          }
          if (decoded.f !== fingerprint) {
            return toolError(
              "That cursor was made for different filters. Use it with exactly the same from, to, customer and product " +
                "as the call that returned it, or call list_orders without a cursor to start a new search.",
            );
          }
          after = decoded;
        }

        const shared = filterParams(filters);
        const result = await forTenant(tenant, async (query) => {
          const hasSales = (await query<{ has_sales: boolean }>(HAS_SALES_SQL))[0]?.has_sales ?? false;
          const matching = (await query<{ orders: number; revenue: number }>(ORDER_TOTALS_SQL, shared))[0]!;
          // One extra row tells us whether another page follows.
          const rows = await query<OrderRow>(ORDER_PAGE_SQL, [...shared, after?.d ?? null, after?.id ?? null, limit + 1]);
          return { hasSales, matching, rows };
        });

        const page = result.rows.slice(0, limit);
        const last = page.at(-1);
        const nextCursor =
          result.rows.length > limit && last ? encodeCursor({ d: last.order_date, id: last.order_id, f: fingerprint }) : null;

        const output: Output = {
          companyHasSalesData: result.hasSales,
          filters: { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null },
          matching: result.matching,
          // The internal order_id stays inside the cursor; people know orders by their number.
          orders: page.map(({ order_id: _id, ...order }) => order),
          nextCursor,
        };
        return {
          content: [{ type: "text" as const, text: summarize(output, filters, cursor === undefined) }],
          structuredContent: output,
        };
      },
    ),
  );
}
