import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { EARLIEST_ORDER_DATE, MAX_LINES, MAX_QUANTITY } from "../contracts/order-form";
import { type OrderDetail, orderDetailSchema } from "../contracts/orders";
import { type Role, type TenantContext, currentRole } from "../tenant/context";
import { type TenantRoute, forTenant } from "../db/client";
import { emitOrderEvents } from "../events/outbox";
import { nudgeEventHub } from "../events/publish";
import { ORDER_DETAIL_SQL, ORDER_LINES_SQL } from "../sales/orders";
import {
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_LINES_SQL,
  INSERT_ORDER_SQL,
  LOCK_ORDER_NUMBERS_SQL,
  NEXT_ORDER_NO_SQL,
  ORDER_FOR_DRAFT_SQL,
} from "../sales/create-order";
import { toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";
import { dateSchema } from "./list-orders";

// The server's first write. It records one order for an existing customer, at
// the catalog's current prices, all in one transaction. Who may write is
// checked against D1 right before writing, not trusted from earlier.

/**
 * Who may create orders: anyone who is still a member of the company. Staff
 * record orders, so members may too. To make it admin-only, remove "member".
 */
export const ORDER_WRITERS: readonly Role[] = ["admin", "member"];

// The limits are shared with the OrderForm widget (src/contracts/order-form.ts),
// so the form refuses exactly what this tool refuses.
export { MAX_LINES, MAX_QUANTITY };
const EARLIEST_DATE = EARLIEST_ORDER_DATE;

const inputSchema = z.object({
  customerEmail: z
    .email()
    .max(254)
    .describe(
      "The customer's email address, as the company has it: the \"key\" of a get_sales_summary row with groupBy " +
        "\"customer\". The customer must already exist: this tool doesn't add customers.",
    ),
  orderDate: dateSchema
    .optional()
    .describe(
      "The order date (YYYY-MM-DD). Defaults to today (UTC). It may be at most one day ahead of today's UTC date, " +
        "to allow for time zones, and not before 2000-01-01.",
    ),
  lines: z
    .array(
      z.object({
        product: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe(
            "The product's exact catalog name, e.g. \"Copper wire 2.5mm (90m coil)\": the \"key\" of a get_sales_summary " +
              "row with groupBy \"product\" (its \"label\" adds the category in brackets, which isn't part of the name).",
          ),
        quantity: z.number().int().min(1).max(MAX_QUANTITY).describe(`How many units (1 to ${MAX_QUANTITY}).`),
      }),
    )
    .min(1)
    .max(MAX_LINES)
    .describe(`The products and quantities, 1 to ${MAX_LINES} lines, each product at most once. Prices come from the catalog.`),
});
export type CreateOrderInput = z.infer<typeof inputSchema>;
type Input = CreateOrderInput;

// A new order has the same shape as get_order's result (src/contracts/orders.ts),
// which the OrderForm widget shows once the order is saved.
const outputSchema = orderDetailSchema;
type Output = OrderDetail;

const MONEY = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/** Today and tomorrow in UTC, as YYYY-MM-DD. */
export function utcDates(now = new Date()): { today: string; tomorrow: string } {
  const today = now.toISOString().slice(0, 10);
  const tomorrow = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);
  return { today, tomorrow };
}

/**
 * The caller's role right now, from D1, if it may create orders; otherwise
 * null. protectMcp already checked membership when the request arrived; this
 * checks again just before writing, so a removal or demotion made a moment
 * ago is honoured (and so the rule lives next to the write it guards).
 */
export async function orderWriterRole(tenant: Pick<TenantContext, "orgId" | "userId">): Promise<Role | null> {
  const role = await currentRole(tenant.orgId, tenant.userId);
  return role !== null && ORDER_WRITERS.includes(role) ? role : null;
}

/** Problems a person can fix, all at once, before touching the database. */
export function inputProblems({ orderDate, lines }: Input, now = new Date()): string[] {
  const problems: string[] = [];
  const { tomorrow } = utcDates(now);
  if (orderDate !== undefined && orderDate > tomorrow) {
    problems.push(`orderDate ${orderDate} is in the future: it can be at most ${tomorrow} (today in UTC plus one day).`);
  }
  if (orderDate !== undefined && orderDate < EARLIEST_DATE) problems.push(`orderDate ${orderDate} is before ${EARLIEST_DATE}.`);
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { product } of lines) (seen.has(product) ? repeated : seen).add(product);
  if (repeated.size) {
    problems.push(`Each product may appear once; combine the quantities for: ${[...repeated].map((p) => `"${p}"`).join(", ")}.`);
  }
  return problems;
}

/**
 * What happened, for the model to act on. alreadySaved (step 11) means this
 * draft was saved by an earlier submit, and the order returned is that one.
 */
export type Outcome = { ok: true; order: Output; alreadySaved: boolean } | { ok: false; message: string };

/**
 * Record one order, in one transaction. With a draftId (step 11, submit_draft)
 * the order records the draft it came from, and if that draft was already
 * saved, the saved order is returned and nothing new is written.
 */
export async function createOrder(
  tenant: TenantRoute & Partial<Pick<TenantContext, "userId">>,
  input: Input,
  now = new Date(),
  { draftId }: { draftId?: string } = {},
): Promise<Outcome> {
  const email = input.customerEmail.toLowerCase();
  const orderDate = input.orderDate ?? utcDates(now).today;

  // How many events this order wrote to the outbox (step 15).
  let emitted = 0;
  const outcome = await forTenant<Outcome>(
    tenant,
    async (query) => {
      const [customer] = await query<{ customer_id: number; name: string; city: string }>(FIND_CUSTOMER_SQL, [email]);
      const names = input.lines.map((l) => l.product);
      const products = await query<{ product_id: number; name: string }>(FIND_PRODUCTS_SQL, [names]);

      // The same words whether a customer or product doesn't exist at all or
      // belongs to another company: the lookups only ever see the caller's
      // company, so the answer can't reveal anyone else's records.
      const missing: string[] = [];
      if (!customer) missing.push(`no customer with the email ${email}`);
      const known = new Map(products.map((p) => [p.name, p.product_id]));
      const unknown = names.filter((name) => !known.has(name));
      if (unknown.length) missing.push(`no product named ${unknown.map((n) => `"${n}"`).join(", ")}`);
      if (missing.length || !customer) {
        return {
          ok: false,
          message:
            `Not found in your company: ${missing.join("; ")}. Nothing was saved. Check the spelling against ` +
            "get_sales_summary: a row's \"key\" with groupBy customer is the email, and with groupBy product the exact " +
            "product name (the \"label\" adds the category). Or ask the user.",
        };
      }

      await query(LOCK_ORDER_NUMBERS_SQL);
      if (draftId) {
        const [saved] = await query<{ order_no: string }>(ORDER_FOR_DRAFT_SQL, [draftId]);
        if (saved) {
          const [order] = await query<{ order_no: string; order_date: string; customer: string; customer_email: string; city: string }>(
            ORDER_DETAIL_SQL,
            [saved.order_no],
          );
          const savedLines = await query<{ product: string; quantity: number; unit_price: number; line_total: number }>(ORDER_LINES_SQL, [
            saved.order_no,
          ]);
          const savedTotal = Math.round(savedLines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
          return {
            ok: true,
            alreadySaved: true,
            order: {
              order_no: order!.order_no,
              order_date: order!.order_date,
              customer: { name: order!.customer, email: order!.customer_email, city: order!.city },
              lines: savedLines,
              total: savedTotal,
            },
          };
        }
      }
      const [{ order_no }] = (await query<{ order_no: string }>(NEXT_ORDER_NO_SQL)) as [{ order_no: string }];
      const [{ order_id }] = (await query<{ order_id: number }>(INSERT_ORDER_SQL, [order_no, customer.customer_id, orderDate, draftId ?? null])) as [
        { order_id: number },
      ];
      const ids = input.lines.map((l) => known.get(l.product)!);
      const inserted = await query<{ product_id: number; quantity: number; unit_price: number }>(INSERT_LINES_SQL, [
        order_id,
        ids,
        input.lines.map((l) => l.quantity),
      ]);
      // Every line must have been written; if not, throwing rolls back the order too.
      if (inserted.length !== input.lines.length) throw new Error("create_order wrote fewer lines than it was given");

      const price = new Map(inserted.map((row) => [row.product_id, row.unit_price]));
      const lines = input.lines.map((l, index) => {
        const unit_price = price.get(ids[index]!)!;
        return { product: l.product, quantity: l.quantity, unit_price, line_total: Math.round(unit_price * l.quantity * 100) / 100 };
      });
      const total = Math.round(lines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
      // Step 15: the order's events, in THIS transaction (the outbox): if
      // anything below throws, the order and its events roll back together.
      emitted = await emitOrderEvents(
        query,
        { orderNo: order_no, orderDate, customerName: customer.name, total, lines: lines.length },
        { userId: tenant.userId, requestId: tenant.requestId },
      );
      return {
        ok: true,
        alreadySaved: false,
        order: { order_no, order_date: orderDate, customer: { name: customer.name, email, city: customer.city }, lines, total },
      };
    },
    { write: true },
  );
  // After COMMIT: wake the company's event hub to publish to webhook
  // subscribers. Never blocks or fails the order: if this is lost, the hub's
  // next periodic check finds the events in the outbox anyway.
  if (outcome.ok && !outcome.alreadySaved && emitted > 0) await nudgeEventHub(tenant);
  return outcome;
}

/**
 * The tool's handler for one caller. Exported so a test can call it directly
 * with a caller who was removed after /mcp let the request in: the window the
 * D1 re-check below exists for.
 */
export function createOrderHandler(tenant: TenantRoute & Pick<TenantContext, "userId">) {
  return withToolErrors(
    "create_order",
    "Nothing was saved. Try once more; if it fails again, tell the user orders can't be recorded right now.",
    // Step 11: every call counts against the caller's write rate limit, first.
    limitWrites(tenant, "create_order", async (input: Input) => {
      const problems = inputProblems(input);
      if (problems.length) return toolError(`The order wasn't saved: ${problems.join(" ")} Fix these and call create_order again.`);

      // Re-check the caller's right to write against D1, right before writing.
      if (!(await orderWriterRole(tenant))) {
        return toolError(
          "You no longer have permission to create orders in this company: your membership or role changed since you " +
            "connected. Nothing was saved. Ask a company admin, then reconnect.",
        );
      }

      const outcome = await createOrder(tenant, input);
      if (!outcome.ok) return toolError(outcome.message);
      const { order } = outcome;
      const text =
        `Created ${order.order_no} for ${order.customer.name} (${order.customer.city}) dated ${order.order_date}: ` +
        order.lines.map((l) => `${l.quantity} × ${l.product} at PKR ${MONEY.format(l.unit_price)}`).join("; ") +
        `. Total PKR ${MONEY.format(order.total)}.`;
      return { content: [{ type: "text" as const, text }], structuredContent: order };
    }),
  );
}

export function registerCreateOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for an existing customer of the signed-in company: the customer's email, the order date " +
        "and one line per product with its quantity. Prices are never passed in: each line is priced at the product's " +
        "current catalog price, which the order keeps even if the catalog price changes later. The order gets the next " +
        "INV number. orderDate defaults to today (UTC); it may be at most one day ahead of today's UTC date, to allow " +
        "for time zones. Use it only when the user clearly asks to create or record an order, and confirm the customer, " +
        "products and quantities with them first, because each call adds a new order (calling twice makes two). Admins " +
        "and members of the company may create orders. It can't add customers or products, and it can't change or " +
        "delete orders. Amounts are in Pakistani rupees (PKR). If the user wants to fill in the order themselves, or " +
        "hasn't given the customer, every product and every quantity, call open_order_form instead: it shows a form " +
        "and the form calls create_order itself when the user presses Save.",
      inputSchema,
      outputSchema,
      // A write, but only ever an addition: it never changes or removes existing
      // data (not destructive), and repeating it makes another order (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    createOrderHandler(tenant),
  );
}
