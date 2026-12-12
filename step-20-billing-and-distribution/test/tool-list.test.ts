import { describe, expect, it } from "vitest";
import { callTool, listTools, textOf } from "./mcp";

// What clients see before calling anything: hosts decide whether to ask the
// user first from these annotations, so a missing hint is a real regression.

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const EXPECTED_ANNOTATIONS = {
  who_am_i: READ_ONLY,
  list_company_members: READ_ONLY,
  describe_schema: READ_ONLY,
  answer_business_question: READ_ONLY,
  compare_designs: READ_ONLY,
  list_orders: READ_ONLY,
  // Step 15: the Events fallback.
  list_recent_events: READ_ONLY,
  get_sales_summary: READ_ONLY,
  // Step 7: one order by number. It needs an order to find, so the tenancy suite calls it.
  get_order: READ_ONLY,
  // Step 9: opens the OrderForm widget; it only reads (the form's Save calls create_order).
  open_order_form: READ_ONLY,
  // The one write: it only ever adds an order (not destructive), and calling it
  // twice adds two (not idempotent). create-order.test.ts covers its calls.
  create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // Step 7's company tools. company-tools.test.ts covers the admin-only ones.
  list_my_companies: READ_ONLY,
  get_company_settings: READ_ONLY,
  // Overwrites the old values (destructive); the same change twice gives the same result.
  update_company_settings: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // Only adds or renews one invitation; sends no email (not open world).
  invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Takes someone's access away; removing them twice leaves the same result.
  remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // Step 8: search by meaning, read-only.
  search_sales_policy: READ_ONLY,
  find_products: READ_ONLY,
  // Admin-only; replaces an earlier version (destructive); the same document twice leaves the same rules.
  add_policy_document: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // Step 10: the skills as a tool (read-only), and the admin-only playbook, which
  // overwrites the old values (destructive) and gives the same result twice (idempotent).
  read_skill: READ_ONLY,
  update_company_playbook: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // Step 11: the draft order in the user's Durable Object. Adding changes only the
  // draft (not destructive) and adds twice if called twice (not idempotent);
  // clearing throws it away (destructive); submitting the same draft twice gives
  // the same order (idempotent). draft-order.test.ts covers their calls.
  add_to_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  view_draft: READ_ONLY,
  clear_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  submit_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Step 12: starting an import only adds orders (not destructive), and the same
  // CSV twice imports them twice (not idempotent). import-tool.test.ts covers both.
  bulk_import_orders: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  get_import_status: READ_ONLY,
  // Step 13: starting a report adds one (not destructive, not idempotent); approving
  // twice publishes once (idempotent); cancelling ends the run for good (destructive)
  // and twice leaves the same state. sales-reports.test.ts covers their calls.
  start_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  get_report_status: READ_ONLY,
  approve_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  cancel_sales_report: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // Step 19: the dashboard only reads (its order form's Save calls create_order).
  show_dashboard: READ_ONLY,
};

/** Tools whose calls change something, tested in their own files. */
type Writes = "create_order" | "update_company_settings" | "invite_member" | "remove_member" | "get_order" | "add_policy_document" | "update_company_playbook" | "add_to_draft" | "clear_draft" | "submit_draft" | "bulk_import_orders" | "get_import_status" | "start_sales_report" | "get_report_status" | "approve_report" | "cancel_sales_report";

// The smallest valid arguments for each read-only tool. create_order needs a
// company with customers and products, so create-order.test.ts calls it.
const ARGUMENTS: Record<Exclude<keyof typeof EXPECTED_ANNOTATIONS, Writes>, Record<string, unknown>> = {
  who_am_i: {},
  list_company_members: {},
  describe_schema: {},
  answer_business_question: { question: "monthly_revenue" },
  compare_designs: { question: "orders_per_month" },
  list_orders: {},
  get_sales_summary: { groupBy: "month" },
  list_my_companies: {},
  get_company_settings: {},
  search_sales_policy: { question: "What is the biggest discount I can give?" },
  find_products: { description: "something to seal a leaking pipe joint" },
  open_order_form: {},
  read_skill: { skill: "monthly-sales-review" },
  view_draft: {},
  list_recent_events: {},
  show_dashboard: { panels: [{ type: "kpis" }] },
};

describe("tools/list", () => {
  it("lists the account tools, the sales tools, create_order, the company tools and the search tools", async () => {
    const names = (await listTools()).map((tool) => tool.name).sort();
    expect(names).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "cancel_sales_report",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      // Step 14: no output schema on purpose (it may return a task handle), so it isn't in EXPECTED_ANNOTATIONS.
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_my_plan", // step 20
      "get_order",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "read_skill",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan", // step 20
      "view_draft",
      "who_am_i",
    ]);
  });

  it.each(Object.entries(EXPECTED_ANNOTATIONS))("%s has a title, an output schema and the right hints", async (name, hints) => {
    const tool = (await listTools()).find((t) => t.name === name);
    expect(tool?.title).toBeTruthy();
    expect(tool?.outputSchema).toBeDefined();
    expect(tool?.annotations).toEqual(hints);
  });
});

describe("every successful call returns structured content and a text summary", () => {
  it.each(Object.entries(ARGUMENTS))("%s", async (name, args) => {
    const reply = await callTool(name, args);
    expect(reply.result?.isError).toBeFalsy();
    expect(reply.result?.structuredContent).toBeTypeOf("object");
    // A short sentence for people and the model, not a dump of the JSON.
    const text = textOf(reply);
    expect(text.length).toBeGreaterThan(0);
    expect(text.trimStart().startsWith("{")).toBe(false);
  });
});
