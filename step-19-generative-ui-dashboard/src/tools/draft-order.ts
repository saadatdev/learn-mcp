import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MAX_LINES, MAX_QUANTITY } from "../contracts/order-form";
import { type OrderDetail, orderDetailSchema } from "../contracts/orders";
import { forTenant } from "../db/client";
import { FIND_CUSTOMER_SQL } from "../sales/create-order";
import { DRAFT_PRODUCTS_SQL } from "../sales/draft";
import { DRAFT_TTL_MS, type Draft } from "../state/user-state";
import { confirmDestructive, confirmationTokenField } from "../security/confirm";
import { userState } from "../state/user-state-client";
import type { TenantContext } from "../tenant/context";
import { createOrder, inputProblems, orderWriterRole } from "./create-order";
import { type ToolError, toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";
import { dateSchema } from "./list-orders";

// Draft orders (step 11): the user builds an order over several messages
// ("add 10 boxes of hex nuts", "and 5 tins of white paint", "for Bilal
// Hardware"), looks at it, and submits it when it's right. The draft lives in
// the user's own UserState Durable Object (org:<orgId>:user:<userId>, from the
// verified token: see src/state/user-state-client.ts), so it survives between
// messages, chats and clients, and no other user can see it. The order is
// written by create_order's own logic, and the draft is cleared only after
// the order is saved.

const MONEY = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

const productName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("The product's exact catalog name, e.g. \"Copper wire 2.5mm (90m coil)\" (the \"key\" of a get_sales_summary row grouped by product).");

const customerEmail = z
  .email()
  .max(254)
  .describe("The customer's email address, as the company has it. The customer must already exist.");

// ---- What the tools return ----

const draftLineSchema = z.object({
  product: z.string(),
  quantity: z.number().int(),
  unitPrice: z.number().nullable().describe("Today's catalog price in PKR (the order is priced when it is submitted), or null if the product is gone from the catalog."),
  lineTotal: z.number().nullable(),
});

const draftViewSchema = z.object({
  empty: z.boolean().describe("True when the user has no draft."),
  customerEmail: z.string().nullable(),
  orderDate: z.string().nullable().describe("YYYY-MM-DD, or null for today (UTC) at submission."),
  lines: z.array(draftLineSchema),
  estimatedTotal: z.number().describe("At today's prices, in PKR."),
  updatedAt: z.string().nullable(),
  expiresAt: z.string().nullable().describe("When the draft is cleared if nobody touches it (24 hours after the last change)."),
});
type DraftView = z.infer<typeof draftViewSchema>;

/** The draft with today's catalog prices, for the caller's company. */
export async function viewOf(tenant: TenantContext, draft: Draft | null): Promise<DraftView> {
  if (!draft || draft.lines.length === 0 && !draft.customerEmail) {
    return { empty: true, customerEmail: draft?.customerEmail ?? null, orderDate: draft?.orderDate ?? null, lines: [], estimatedTotal: 0, updatedAt: null, expiresAt: null };
  }
  const names = draft.lines.map((line) => line.product);
  const prices = names.length
    ? new Map((await forTenant(tenant, (query) => query<{ name: string; list_price: number }>(DRAFT_PRODUCTS_SQL, [names]))).map((p) => [p.name, p.list_price]))
    : new Map<string, number>();
  const lines = draft.lines.map((line) => {
    const unitPrice = prices.get(line.product) ?? null;
    return { ...line, unitPrice, lineTotal: unitPrice === null ? null : Math.round(unitPrice * line.quantity * 100) / 100 };
  });
  return {
    empty: lines.length === 0,
    customerEmail: draft.customerEmail,
    orderDate: draft.orderDate,
    lines,
    estimatedTotal: Math.round(lines.reduce((sum, line) => sum + (line.lineTotal ?? 0), 0) * 100) / 100,
    updatedAt: new Date(draft.updatedAt).toISOString(),
    expiresAt: new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString(),
  };
}

function describeDraft(view: DraftView): string {
  if (view.empty && !view.customerEmail) return "The draft is empty.";
  const lines = view.lines.length
    ? view.lines.map((l) => `${l.quantity} × ${l.product}${l.unitPrice === null ? " (no longer in the catalog)" : ` at PKR ${MONEY.format(l.unitPrice)}`}`).join("; ")
    : "no lines yet";
  const customer = view.customerEmail ? `for ${view.customerEmail}` : "no customer yet";
  const date = view.orderDate ? `dated ${view.orderDate}` : "dated today when submitted";
  return `Draft (${customer}, ${date}): ${lines}. Estimated total PKR ${MONEY.format(view.estimatedTotal)} at today's prices.`;
}

/** The object answered "not yours": impossible by construction, so treat it as a fault, not as the user's mistake. */
function notYours(): ToolError {
  return toolError("Your draft couldn't be opened. Nothing was changed. Reconnect this server and try again.");
}

// ---- add_to_draft ----

const addInput = z.object({
  product: productName,
  quantity: z
    .number()
    .int()
    .min(0)
    .max(MAX_QUANTITY)
    .describe(`How many units to add (1 to ${MAX_QUANTITY}). With replace: true, the line's new quantity; 0 removes the line.`),
  replace: z.boolean().default(false).describe("false (default): add to the quantity already in the draft. true: set the quantity instead."),
  customerEmail: customerEmail.optional().describe("Set (or change) the draft's customer. The customer must already exist."),
  orderDate: dateSchema.optional().describe("Set (or change) the order date, YYYY-MM-DD. Leave it out for today (UTC) at submission."),
});
type AddInput = z.infer<typeof addInput>;

export function registerAddToDraft(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add a product to my draft order",
      description:
        "Add one product line to the signed-in user's draft order, which is kept between messages until it is submitted " +
        "(submit_draft) or cleared (clear_draft), and cleared automatically after 24 hours untouched. One product per call: " +
        "for several products, call it once for each. By default the quantity is added to what the draft already has; " +
        "with replace: true it is set (0 removes the line). Optionally sets the customer (customerEmail) and order date. " +
        "The product and customer are checked against the company's catalog right away. Saves no order: nothing reaches " +
        `the sales records until submit_draft. At most ${MAX_LINES} lines and ${MAX_QUANTITY} units per line.`,
      inputSchema: addInput,
      outputSchema: draftViewSchema,
      // Changes only the user's own draft (not destructive); adding twice adds twice (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withToolErrors("add_to_draft", "The draft may not have changed: call view_draft to check before trying again.", limitWrites(tenant, "add_to_draft", async (input: AddInput) => {
      if (input.quantity === 0 && !input.replace) return toolError("quantity 0 adds nothing. To remove the line, call add_to_draft with replace: true and quantity 0.");

      // Check against the caller's company before touching the draft, so a
      // misspelt product is caught now rather than at submission.
      const { product, customer } = await forTenant(tenant, async (query) => ({
        product: (await query<{ name: string; list_price: number }>(DRAFT_PRODUCTS_SQL, [[input.product]]))[0],
        customer: input.customerEmail ? (await query<{ name: string }>(FIND_CUSTOMER_SQL, [input.customerEmail.toLowerCase()]))[0] : undefined,
      }));
      const missing: string[] = [];
      if (!product && !(input.replace && input.quantity === 0)) missing.push(`no product named "${input.product}"`);
      if (input.customerEmail && !customer) missing.push(`no customer with the email ${input.customerEmail.toLowerCase()}`);
      if (missing.length) {
        return toolError(
          `Not found in your company: ${missing.join("; ")}. The draft wasn't changed. Check the exact names with find_products ` +
            "or get_sales_summary (a row's \"key\"), or ask the user.",
        );
      }

      const { stub, owner } = userState(tenant);
      const result = await stub.addToDraft(owner, {
        product: product?.name ?? input.product,
        quantity: input.quantity,
        replace: input.replace,
        customerEmail: input.customerEmail?.toLowerCase(),
        orderDate: input.orderDate,
      });
      if (!result.ok) return result.reason === "not-yours" ? notYours() : toolError(`${result.message} The draft wasn't changed.`);
      const view = await viewOf(tenant, result.draft);
      return { content: [{ type: "text" as const, text: `Updated. ${describeDraft(view)}` }], structuredContent: view };
    })),
  );
}

// ---- view_draft ----

export function registerViewDraft(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "view_draft",
    {
      title: "Show my draft order",
      description:
        "Show the signed-in user's draft order: its customer, order date and lines with today's catalog prices and an " +
        "estimated total, and when it will be cleared if left untouched. Use it before submit_draft, so the user can check " +
        "the order, and whenever they ask what is in their draft. Takes no input and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: draftViewSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors("view_draft", "Try once more; if it fails again, tell the user the draft can't be read right now.", async () => {
      const { stub, owner } = userState(tenant);
      const result = await stub.getDraft(owner);
      if (!result.ok) return notYours();
      const view = await viewOf(tenant, result.draft);
      return { content: [{ type: "text" as const, text: describeDraft(view) }], structuredContent: view };
    }),
  );
}

// ---- clear_draft ----

const clearOutput = z.object({ cleared: z.boolean().describe("False if there was no draft to clear.") });
// Step 16: the only input is the two-call confirmation, for clients without elicitation.
const clearInput = z.object({ confirmationToken: confirmationTokenField });

export function registerClearDraft(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "clear_draft",
    {
      title: "Throw away my draft order",
      description:
        "Delete the signed-in user's whole draft order without saving it. It can't be undone, so check with the user " +
        "first; the server also asks the user to type CLEAR. To remove one product, use add_to_draft with replace: true and " +
        "quantity 0 instead. Saved orders are never affected.",
      inputSchema: clearInput,
      outputSchema: clearOutput,
      // Deletes the draft (destructive); clearing twice leaves the same result (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors("clear_draft", "Call view_draft to see whether the draft is still there.", limitWrites(tenant, "clear_draft", async (input: z.infer<typeof clearInput>, ctx: ServerContext) => {
      const { stub, owner } = userState(tenant);
      // Step 16: nothing to confirm when there is no draft; otherwise the user types CLEAR.
      const current = await stub.getDraft(owner);
      if (!current.ok) return notYours();
      if (current.draft === null) {
        return { content: [{ type: "text" as const, text: "There was no draft to clear." }], structuredContent: { cleared: false } };
      }
      const lines = current.draft.lines.length;
      const confirmed = await confirmDestructive(ctx, tenant, {
        tool: "clear_draft",
        args: input,
        action: `Throw away your whole draft order (${lines} line${lines === 1 ? "" : "s"}) without saving it. This can't be undone.`,
        word: "CLEAR",
      });
      if (!confirmed.ok) return confirmed.result;
      const result = await stub.clearDraft(owner);
      if (!result.ok) return notYours();
      const text = result.cleared ? "The draft was thrown away. No order was saved." : "There was no draft to clear.";
      return { content: [{ type: "text" as const, text }], structuredContent: { cleared: result.cleared } };
    })),
  );
}

// ---- submit_draft ----

const submitInput = z.object({
  customerEmail: customerEmail.optional().describe("The customer, if the draft doesn't have one yet (or to change it now)."),
  orderDate: dateSchema.optional().describe("The order date, YYYY-MM-DD, if not set in the draft. Defaults to today (UTC)."),
});
type SubmitInput = z.infer<typeof submitInput>;

const submitOutput = orderDetailSchema.extend({
  alreadySaved: z.boolean().describe("True if this draft had already been saved by an earlier submit: this is that order, and no second order was made."),
});

export function registerSubmitDraft(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "submit_draft",
    {
      title: "Save my draft as an order",
      description:
        "Save the signed-in user's draft order as a real order, exactly as create_order would: the next INV number, each " +
        "line priced at today's catalog price, in one transaction. The draft is cleared only after the order is saved. " +
        "Show the user the draft (view_draft) and get their OK before calling it. Give customerEmail or orderDate only " +
        "if the draft lacks them or the user wants them changed. Submitting the same draft again never makes a second " +
        "order: it returns the order already saved (alreadySaved: true). Admins and members may submit.",
      inputSchema: submitInput,
      outputSchema: submitOutput,
      // Adds an order (not destructive); the same draft twice gives the same order (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "submit_draft",
      "The order may or may not have been saved: call submit_draft again (it never saves the same draft twice), or check with list_orders.",
      limitWrites(tenant, "submit_draft", async (input: SubmitInput) => {
        const { stub, owner } = userState(tenant);
        const current = await stub.getDraft(owner);
        if (!current.ok) return notYours();
        const draft = current.draft;
        if (!draft || draft.lines.length === 0) return toolError("The draft has no lines yet: add products with add_to_draft first.");

        const email = input.customerEmail?.toLowerCase() ?? draft.customerEmail;
        if (!email) return toolError("The draft has no customer: call submit_draft with customerEmail, or ask the user who the order is for.");
        const order = { customerEmail: email, orderDate: input.orderDate ?? draft.orderDate ?? undefined, lines: draft.lines };

        const problems = inputProblems(order);
        if (problems.length) return toolError(`The order wasn't saved: ${problems.join(" ")} The draft is unchanged.`);
        // The same D1 re-check as create_order, right before writing.
        if (!(await orderWriterRole(tenant))) {
          return toolError(
            "You no longer have permission to create orders in this company: your membership or role changed since you " +
              "connected. Nothing was saved, and the draft is unchanged. Ask a company admin, then reconnect.",
          );
        }

        const outcome = await createOrder(tenant, order, new Date(), { draftId: draft.draftId });
        if (!outcome.ok) return toolError(`${outcome.message} The draft is unchanged.`);
        // Only now that the order is saved: clear the draft (if it is still this one).
        await stub.finishSubmit(owner, draft.draftId);

        const saved: OrderDetail = outcome.order;
        const text =
          `${outcome.alreadySaved ? "This draft was already saved as" : "Saved as"} ${saved.order_no} for ${saved.customer.name} ` +
          `(${saved.customer.city}) dated ${saved.order_date}: ` +
          saved.lines.map((l) => `${l.quantity} × ${l.product} at PKR ${MONEY.format(l.unit_price)}`).join("; ") +
          `. Total PKR ${MONEY.format(saved.total)}. The draft is now empty.`;
        return { content: [{ type: "text" as const, text }], structuredContent: { ...saved, alreadySaved: outcome.alreadySaved } };
      }),
    ),
  );
}
