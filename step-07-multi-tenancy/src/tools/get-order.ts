import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { ORDER_DETAIL_SQL, ORDER_LINES_SQL } from "../sales/orders";
import type { TenantContext } from "../tenant/context";
import { toolError, withToolErrors } from "./errors";

// One order by its number (step 7). People ask for "INV-0042", and the answer
// must be the CALLER's INV-0042 or nothing: order numbers are per company,
// the company comes from the token, and an order that exists only in another
// company gets exactly the same "not found" as one that exists nowhere, so a
// guess learns nothing.

const inputSchema = z.object({
  orderNo: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9-]{0,29}$/, "An order number is letters, digits and dashes, such as INV-0042.")
    .describe("The order number, such as INV-0042 (case doesn't matter)."),
});
type Input = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  order_no: z.string(),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer: z.object({ name: z.string(), email: z.string(), city: z.string() }),
  lines: z.array(
    z.object({
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.number().describe("The price agreed on the day of the sale, in PKR."),
      line_total: z.number(),
    }),
  ),
  total: z.number().describe("The order's total in PKR."),
});

const MONEY = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/** The one "not found", whoever the number belongs to. */
export function orderNotFound(orderNo: string): string {
  return `Not found in your company: no order numbered ${orderNo}. Check the number, or call list_orders to find the order.`;
}

export function registerGetOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_order",
    {
      title: "Show one of my company's orders",
      description:
        "Show one order of the signed-in company by its order number (for example INV-0042): date, customer and " +
        "every line with quantity, the price agreed that day and the line total, plus the order total. Use it when " +
        "the user names a specific order. It only ever finds the signed-in company's own orders; any other number " +
        "is reported as not found. To search or browse orders use list_orders. Changes nothing. Amounts are in " +
        "Pakistani rupees (PKR).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "get_order",
      "Try once more; if it fails again, tell the user the sales database is unavailable right now.",
      async ({ orderNo }: Input) => {
        const found = await forTenant(tenant, async (query) => {
          const order = (
            await query<{ order_no: string; order_date: string; customer: string; customer_email: string; city: string }>(ORDER_DETAIL_SQL, [orderNo])
          )[0];
          if (!order) return null;
          const lines = await query<{ product: string; quantity: number; unit_price: number; line_total: number }>(ORDER_LINES_SQL, [orderNo]);
          return { order, lines };
        });
        if (!found) return toolError(orderNotFound(orderNo));

        const { order, lines } = found;
        const total = Math.round(lines.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100;
        const result = {
          order_no: order.order_no,
          order_date: order.order_date,
          customer: { name: order.customer, email: order.customer_email, city: order.city },
          lines,
          total,
        };
        const text =
          `${result.order_no}, ${result.order_date}, for ${result.customer.name} (${result.customer.city}): ` +
          lines.map((l) => `${l.quantity} × ${l.product} at PKR ${MONEY.format(l.unit_price)}`).join("; ") +
          `. Total PKR ${MONEY.format(total)}.`;
        return { content: [{ type: "text" as const, text }], structuredContent: result };
      },
    ),
  );
}
