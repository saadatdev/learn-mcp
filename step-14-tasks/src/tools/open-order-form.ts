import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { EARLIEST_ORDER_DATE, FORM_LIST_LIMIT, MAX_LINES, MAX_QUANTITY, type OrderFormOutput, orderFormOutputSchema } from "../contracts/order-form";
import { forTenant } from "../db/client";
import { FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL } from "../sales/order-form";
import type { TenantContext } from "../tenant/context";
import { widgetMeta } from "../ui/widgets";
import { orderWriterRole, utcDates } from "./create-order";
import { withToolErrors } from "./errors";
import { dateSchema } from "./list-orders";

// open_order_form: shows the OrderForm widget (widgets/order-form.tsx) with
// the signed-in company's customers and products, filled in with whatever the
// user already said. It writes nothing. The form saves the order itself by
// calling create_order through the host, which checks the caller's company
// and role again on that call.

const inputSchema = z.object({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(254)
    .optional()
    .describe("The customer the user mentioned, by name or email (a close match is enough), to preselect it."),
  orderDate: dateSchema.optional().describe("The order date the user mentioned (YYYY-MM-DD). Defaults to today (UTC)."),
  lines: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(200).describe("A product the user mentioned, by name (a close match is enough)."),
        quantity: z.number().int().min(1).max(MAX_QUANTITY).default(1).describe("How many, if the user said."),
      }),
    )
    .max(MAX_LINES)
    .optional()
    .describe("Products and quantities the user mentioned, to prefill the form. Leave out what they didn't say."),
});
type Input = z.infer<typeof inputSchema>;

type Customer = OrderFormOutput["customers"][number];
type Product = OrderFormOutput["products"][number];

/**
 * The one item whose name (or, for customers, email) equals the text, ignoring
 * case; otherwise the only one containing it. Ambiguous or no match: null.
 */
export function matchOne<T>(items: T[], text: string, keys: (item: T) => string[]): T | null {
  const wanted = text.trim().toLowerCase();
  const exact = items.filter((item) => keys(item).some((key) => key.toLowerCase() === wanted));
  if (exact.length === 1) return exact[0]!;
  const partial = items.filter((item) => keys(item).some((key) => key.toLowerCase().includes(wanted)));
  return partial.length === 1 ? partial[0]! : null;
}

/** Fit what the model suggested to the company's real customers and products; report the rest. */
export function prefillFrom(input: Input, customers: Customer[], products: Product[], latest: string): OrderFormOutput["prefill"] {
  const unmatched: string[] = [];
  let customerEmail: string | null = null;
  if (input.customer) {
    const found = matchOne(customers, input.customer, (c) => [c.name, c.email]);
    if (found) customerEmail = found.email;
    else unmatched.push(`customer “${input.customer}”`);
  }
  const lines: OrderFormOutput["prefill"]["lines"] = [];
  for (const line of input.lines ?? []) {
    const found = matchOne(products, line.product, (p) => [p.name]);
    if (!found) unmatched.push(`product “${line.product}”`);
    else if (lines.some((l) => l.product === found.name)) unmatched.push(`product “${line.product}” (listed twice)`);
    else lines.push({ product: found.name, quantity: line.quantity });
  }
  const dateOk = input.orderDate !== undefined && input.orderDate >= EARLIEST_ORDER_DATE && input.orderDate <= latest;
  if (input.orderDate !== undefined && !dateOk) unmatched.push(`date ${input.orderDate} (must be from ${EARLIEST_ORDER_DATE} to ${latest})`);
  return { customerEmail, orderDate: dateOk ? input.orderDate! : null, lines, unmatched };
}

function summarize(output: OrderFormOutput): string {
  if (!output.canCreate) {
    return "The order form is shown, but this user's role can't create orders in this company. Tell them to ask a company admin.";
  }
  const filled = [
    output.prefill.customerEmail ? `customer ${output.prefill.customerEmail}` : null,
    output.prefill.lines.length ? `${output.prefill.lines.length} product line(s)` : null,
  ].filter(Boolean);
  const unmatched = output.prefill.unmatched.length ? ` Not found in the company, so left out: ${output.prefill.unmatched.join("; ")}.` : "";
  return (
    `Showing the order form with ${output.customers.length} customers and ${output.products.length} products` +
    `${filled.length ? `, prefilled with ${filled.join(" and ")}` : ""}.${unmatched} ` +
    "The user completes and submits it; the form saves the order itself, so don't call create_order for it. " +
    "If no form appears in this app, ask the user for the customer, products and quantities, confirm them, then call create_order."
  );
}

export function registerOpenOrderForm(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Show an interactive order-entry form in the chat, where the user picks one of their company's customers, " +
        "products and quantities and saves a new order with a button. Use it when the user wants to enter, record, " +
        "place or create an order and hasn't given every detail (customer, each product and quantity), or asks for a " +
        "form, for example \"I need to enter an order for Ayesha Traders\" or \"open the order form\". Prefill whatever " +
        "they did say: customer, products, quantities, date. The form saves the order itself through create_order when " +
        "the user clicks Create order, so never call create_order for the same order afterwards. Use create_order " +
        "directly only when the user has given every detail in the chat and confirmed it. Lists only the signed-in " +
        "company's customers and products, and changes nothing by itself. Don't use it to look at existing orders " +
        "(list_orders) or sales totals (get_sales_summary). After it returns, tell the user the form is ready and " +
        "point out anything listed in prefill.unmatched; the form reports the new order number once it is saved.",
      inputSchema,
      outputSchema: orderFormOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("order-form"),
    },
    withToolErrors(
      "open_order_form",
      "Try once more; if it fails again, ask the user for the order details in the chat and use create_order.",
      async (input: Input) => {
        const dates = utcDates();
        // Whether this user may save an order, from their role in D1 right now.
        // create_order checks again when the form submits.
        const canCreate = (await orderWriterRole(tenant)) !== null;
        const { customers, products } = await forTenant(tenant, async (query) => ({
          customers: await query<Customer>(FORM_CUSTOMERS_SQL, [FORM_LIST_LIMIT + 1]),
          products: await query<Product>(FORM_PRODUCTS_SQL, [FORM_LIST_LIMIT + 1]),
        }));
        const shownCustomers = customers.slice(0, FORM_LIST_LIMIT);
        const shownProducts = products.slice(0, FORM_LIST_LIMIT);
        const output: OrderFormOutput = {
          canCreate,
          customers: shownCustomers,
          products: shownProducts,
          moreCustomers: customers.length > FORM_LIST_LIMIT,
          moreProducts: products.length > FORM_LIST_LIMIT,
          prefill: prefillFrom(input, shownCustomers, shownProducts, dates.tomorrow),
          dates: { earliest: EARLIEST_ORDER_DATE, latest: dates.tomorrow, today: dates.today },
        };
        return { content: [{ type: "text" as const, text: summarize(output) }], structuredContent: output };
      },
    ),
  );
}
