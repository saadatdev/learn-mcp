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
  get_sales_summary: READ_ONLY,
  // The one write: it only ever adds an order (not destructive), and calling it
  // twice adds two (not idempotent). create-order.test.ts covers its calls.
  create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

// The smallest valid arguments for each read-only tool. create_order needs a
// company with customers and products, so create-order.test.ts calls it.
const ARGUMENTS: Record<Exclude<keyof typeof EXPECTED_ANNOTATIONS, "create_order">, Record<string, unknown>> = {
  who_am_i: {},
  list_company_members: {},
  describe_schema: {},
  answer_business_question: { question: "monthly_revenue" },
  compare_designs: { question: "orders_per_month" },
  list_orders: {},
  get_sales_summary: { groupBy: "month" },
};

describe("tools/list", () => {
  it("lists the two account tools, the five read-only sales tools and create_order", async () => {
    const names = (await listTools()).map((tool) => tool.name).sort();
    expect(names).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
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
