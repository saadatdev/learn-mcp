import { z } from "zod";

// What open_order_form returns in structuredContent, and what the OrderForm
// widget (widgets/order-form.tsx) sends to create_order. Pure Zod, see orders.ts.
//
// The form only ever offers the signed-in company's own customers and products:
// open_order_form reads them inside forTenant(). The widget never sends a
// company or user; create_order works that out again from the token.

/** At most this many customers and products go to the form, to keep the result small. */
export const FORM_LIST_LIMIT = 200;

export const MAX_LINES = 50;
export const MAX_QUANTITY = 10_000;
export const EARLIEST_ORDER_DATE = "2000-01-01";

export const formCustomerSchema = z.object({
  email: z.string(),
  name: z.string(),
  city: z.string(),
});

export const formProductSchema = z.object({
  name: z.string().describe("The exact catalog name, which create_order expects."),
  category: z.string(),
  list_price: z.number().describe("Today's catalog price in PKR; create_order uses the price at the moment it saves."),
});

export const formLineSchema = z.object({
  product: z.string(),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
});

export const orderFormOutputSchema = z.object({
  canCreate: z
    .boolean()
    .describe("Whether the caller may create orders right now (checked against their current role)."),
  customers: z.array(formCustomerSchema).describe("The company's customers, by name."),
  products: z.array(formProductSchema).describe("The company's products, by name."),
  moreCustomers: z.boolean().describe(`True when the company has more than ${FORM_LIST_LIMIT} customers.`),
  moreProducts: z.boolean().describe(`True when the company has more than ${FORM_LIST_LIMIT} products.`),
  prefill: z.object({
    customerEmail: z.string().nullable().describe("A customer the model filled in, if it matched one of the company's."),
    orderDate: z.string().nullable(),
    lines: z.array(formLineSchema).describe("Lines the model filled in whose product matched one of the company's."),
    unmatched: z.array(z.string()).describe("What the model suggested that matched nothing in the company, so the user can fix it."),
  }),
  dates: z.object({
    earliest: z.string().describe("YYYY-MM-DD"),
    latest: z.string().describe("YYYY-MM-DD: today in UTC plus one day."),
    today: z.string().describe("YYYY-MM-DD, in UTC: the default."),
  }),
});
export type OrderFormOutput = z.infer<typeof orderFormOutputSchema>;
