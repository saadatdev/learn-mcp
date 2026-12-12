import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { orderFormOutputSchema } from "../src/contracts/order-form";
import { listOrdersOutputSchema, orderDetailSchema } from "../src/contracts/orders";
import { salesSummaryOutputSchema } from "../src/contracts/sales-summary";
import { WIDGET_PAGES, type WidgetName } from "../src/ui/widgets.generated";
import { type TestCompany, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { callTool, listTools } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { sharedTenant } from "./tenants";

// Step 9: the MCP Apps widgets, as a client sees them over /mcp.
//  (The ui:// pages themselves are tested in widget-pages.test.ts.)
//  - exactly list_orders, get_sales_summary and open_order_form point to them
//    (and, from step 14, generate_sales_report);
//  - every result a widget renders, or fetches when it calls back, passes the
//    widget's own schema, for a shared and an enterprise company;
//  - the order form only offers the caller's own customers and products, and
//    its create_order call back is checked like any other call: a removed user
//    is refused.

const NAMES = Object.keys(WIDGET_PAGES) as WidgetName[];
const TOOL_FOR: Record<WidgetName, string> = {
  "orders-table": "list_orders",
  "sales-chart": "get_sales_summary",
  "order-form": "open_order_form",
  // Step 14: the report's progress screen.
  "task-status": "generate_sales_report",
  // Step 19: the intent-driven dashboard.
  dashboard: "show_dashboard",
  // Step 20: the plan and this month's usage.
  "plan-usage": "get_my_plan",
};
const MARKER_EMAIL = "widget-marker@example.com";
const MARKER_PRODUCT = "Widget marker valve (shared company only)";

type FormData = ReturnType<typeof orderFormOutputSchema.parse>;

let shared: TestCompany;
let enterprise: TestCompany;

beforeAll(async () => {
  [shared, enterprise] = await Promise.all([userWithCompany(true), userWithEnterpriseCompany(true)]);
  // One customer and one product that only the shared-tier company has.
  await inOwnerTransaction(async (client) => {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [shared.orgId]);
    await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Widget Marker Co', $2, 'Multan')", [shared.orgId, MARKER_EMAIL]);
    const { rows } = await client.query<{ category_id: number }>("SELECT category_id FROM categories WHERE org_id = $1 LIMIT 1", [shared.orgId]);
    await client.query("INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 4321)", [shared.orgId, rows[0]!.category_id, MARKER_PRODUCT]);
  });
}, 180_000);

describe("which tools open a widget", () => {
  it("the widget tools (and step 14's generate_sales_report) point to their widget; no other tool does", async () => {
    const tools = (await listTools(undefined, shared.token)) as Array<{ name: string; _meta?: Record<string, unknown> }>;
    const pointers = Object.fromEntries(
      tools.filter((tool) => tool._meta?.ui !== undefined).map((tool) => [tool.name, (tool._meta!.ui as { resourceUri?: string }).resourceUri]),
    );
    expect(pointers).toEqual(Object.fromEntries(NAMES.map((name) => [TOOL_FOR[name], WIDGET_PAGES[name].uri])));
    // registerAppTool also sets the older flat key, for hosts that still read it.
    for (const name of NAMES) {
      const tool = tools.find((t) => t.name === TOOL_FOR[name])!;
      expect(tool._meta?.["ui/resourceUri"]).toBe(WIDGET_PAGES[name].uri);
    }
  });

  it("their descriptions say which screen they show, so the model can choose", async () => {
    const tools = await listTools(undefined, shared.token);
    const description = (name: string) => tools.find((tool) => tool.name === name)?.description ?? "";
    expect(description("list_orders")).toMatch(/interactive table/i);
    expect(description("get_sales_summary")).toMatch(/chart/i);
    expect(description("open_order_form")).toMatch(/form/i);
    expect(description("create_order")).toMatch(/open_order_form/);
  });

  // Prompt 6: each widget tool says when to use one of the other two instead,
  // so "show me", "chart" and "enter" requests each land on a different screen.
  it("each widget tool points away to the other two, and the overlapping tools point to the chart", async () => {
    const tools = await listTools(undefined, shared.token);
    const description = (name: string) => tools.find((tool) => tool.name === name)?.description ?? "";
    // The three step 9 screens overlap ("show", "chart", "enter"); step 14's
    // progress screen answers a different request, so it isn't in this rule.
    const widgetTools = ["list_orders", "get_sales_summary", "open_order_form"];
    for (const tool of widgetTools) {
      for (const other of widgetTools.filter((name) => name !== tool)) expect(description(tool), `${tool} → ${other}`).toContain(other);
    }
    // The user already sees the screen, so the model shouldn't repeat it row by row.
    expect(description("list_orders")).toMatch(/already sees the table/);
    expect(description("get_sales_summary")).toMatch(/already sees the chart/);
    // answer_business_question also has "revenue by month"; it hands those to the chart.
    expect(description("answer_business_question")).toMatch(/use get_sales_summary instead/);
    expect(description("get_order")).toMatch(/list_orders \(an interactive table\)/);
  });
});

describe("the OrdersTable's data and its calls back", () => {
  it("list_orders, the 'Show more orders' call and a row's get_order all pass the widget's schemas, for both tiers", async () => {
    for (const company of [shared, enterprise]) {
      const orders = listOrdersOutputSchema.parse((await callOk("list_orders", { limit: 5 }, company)).data);
      expect(orders.orders.length).toBe(5);
      expect(orders.nextCursor).not.toBeNull();
      // "Show more orders": the same filters, the cursor, the same page size.
      const next = listOrdersOutputSchema.parse((await callOk("list_orders", { limit: 5, cursor: orders.nextCursor }, company)).data);
      expect(next.orders.map((o) => o.order_no)).not.toContain(orders.orders[0]!.order_no);
      // A row's lines: get_order with its number.
      const detail = orderDetailSchema.parse((await callOk("get_order", { orderNo: orders.orders[0]!.order_no }, company)).data);
      expect(detail.lines.length).toBe(orders.orders[0]!.lines);
    }
  }, 120_000);

  it("filters the model used come back in the result, so 'Show more' can repeat them", async () => {
    const filtered = listOrdersOutputSchema.parse((await callOk("list_orders", { from: "2000-01-01", product: "a", limit: 2 }, shared)).data);
    expect(filtered.filters).toEqual({ from: "2000-01-01", to: null, customer: null, product: "a" });
    if (filtered.nextCursor) {
      const next = listOrdersOutputSchema.parse(
        (await callOk("list_orders", { from: "2000-01-01", product: "a", limit: 2, cursor: filtered.nextCursor }, shared)).data,
      );
      expect(next.filters).toEqual(filtered.filters);
    }
  });
});

describe("the SalesChart's and the OrderForm's data", () => {
  it("get_sales_summary (each Group by button) and open_order_form pass the widgets' schemas, for both tiers", async () => {
    for (const company of [shared, enterprise]) {
      for (const groupBy of ["month", "product", "customer"]) {
        const summary = salesSummaryOutputSchema.parse((await callOk("get_sales_summary", { groupBy, limit: 12 }, company)).data);
        expect(summary.rows.length).toBeGreaterThan(0);
      }
      orderFormOutputSchema.parse((await callOk("open_order_form", {}, company)).data);
    }
  }, 120_000);
});

describe("open_order_form", () => {
  it("offers the caller's own customers and products, and says they may create orders", async () => {
    const form = (await callOk<FormData>("open_order_form", {}, shared)).data;
    expect(form.canCreate).toBe(true);
    expect(form.customers.map((c) => c.email)).toContain(MARKER_EMAIL);
    expect(form.products.map((p) => p.name)).toContain(MARKER_PRODUCT);
    expect(form.products.find((p) => p.name === MARKER_PRODUCT)!.list_price).toBe(4321);
    expect(form.moreCustomers).toBe(false);
    expect(form.dates.today <= form.dates.latest).toBe(true);
  });

  it("never offers another company's customers or products: not to the enterprise company, not to a new empty one", async () => {
    const asEnterprise = (await callOk<FormData>("open_order_form", {}, enterprise)).data;
    expect(asEnterprise.customers.map((c) => c.email)).not.toContain(MARKER_EMAIL);
    expect(asEnterprise.products.map((p) => p.name)).not.toContain(MARKER_PRODUCT);
    expect(asEnterprise.customers.length).toBeGreaterThan(0);

    const empty = await userWithCompany(false);
    const asEmpty = (await callOk<FormData>("open_order_form", { customer: "Widget Marker Co", lines: [{ product: MARKER_PRODUCT, quantity: 1 }] }, empty)).data;
    expect(asEmpty.customers).toEqual([]);
    expect(asEmpty.products).toEqual([]);
    // What the model suggested from another company matches nothing here.
    expect(asEmpty.prefill.customerEmail).toBeNull();
    expect(asEmpty.prefill.lines).toEqual([]);
    expect(asEmpty.prefill.unmatched).toHaveLength(2);
  });

  it("prefills from what the user said, matched to the company's real records; the rest is reported", async () => {
    const form = (
      await callOk<FormData>(
        "open_order_form",
        { customer: "widget marker", lines: [{ product: "marker valve", quantity: 3 }, { product: "unicorn horn", quantity: 1 }], orderDate: "1999-12-31" },
        shared,
      )
    ).data;
    expect(form.prefill.customerEmail).toBe(MARKER_EMAIL);
    expect(form.prefill.lines).toEqual([{ product: MARKER_PRODUCT, quantity: 3 }]);
    expect(form.prefill.orderDate).toBeNull();
    expect(form.prefill.unmatched).toEqual(["product “unicorn horn”", `date 1999-12-31 (must be from 2000-01-01 to ${form.dates.latest})`]);
  });

  it("ignores company and user IDs smuggled into its arguments", async () => {
    const plain = (await callOk<FormData>("open_order_form", {}, enterprise)).data;
    const reply = await callTool("open_order_form", { orgId: shared.orgId, org_id: shared.orgId, companyId: shared.orgId, userId: "x" }, { token: enterprise.token });
    const smuggled = reply.result?.structuredContent as FormData | undefined;
    expect(smuggled?.customers ?? []).toEqual(plain.customers);
    expect(JSON.stringify(reply)).not.toContain(MARKER_EMAIL);
  });
});

describe("the order form's call back to create_order", () => {
  it("the exact arguments the form sends save an order, which the orders table then shows first", async () => {
    const form = (await callOk<FormData>("open_order_form", {}, shared)).data;
    const args = { customerEmail: MARKER_EMAIL, orderDate: form.dates.today, lines: [{ product: MARKER_PRODUCT, quantity: 2 }] };
    const order = orderDetailSchema.parse((await callOk("create_order", args, shared)).data);
    expect(order.customer.email).toBe(MARKER_EMAIL);
    expect(order.lines).toEqual([{ product: MARKER_PRODUCT, quantity: 2, unit_price: 4321, line_total: 8642 }]);
    const table = listOrdersOutputSchema.parse((await callOk("list_orders", { customer: "Widget Marker", limit: 5 }, shared)).data);
    expect(table.orders.map((o) => o.order_no)).toContain(order.order_no);
  });

  it("a member who is removed after the form opened is refused when it submits, and nothing is saved", async () => {
    // Bob joins the shared company as a member and opens the form.
    const email = `widget-bob-${crypto.randomUUID()}@example.com`;
    const first = await connect({ name: "Bob", email });
    await auth.api.addMember({ body: { userId: first.userId, role: "member", organizationId: shared.orgId } });
    const bob = await connect({ email, existing: true, chooseCompany: shared.orgId });
    expect(String(claimsOf(bob.accessToken).org_id)).toBe(shared.orgId);
    const member: TestCompany = { token: bob.accessToken, ...sharedTenant(shared.orgId) };
    const form = (await callOk<FormData>("open_order_form", {}, member)).data;
    expect(form.canCreate).toBe(true);

    const before = listOrdersOutputSchema.parse((await callOk("list_orders", { customer: "Widget Marker" }, shared)).data).matching.orders;
    await callOk("remove_member", { email }, shared);
    const args = { customerEmail: MARKER_EMAIL, lines: [{ product: MARKER_PRODUCT, quantity: 1 }] };
    await expect(callTool("create_order", args, { token: member.token })).rejects.toThrow(/HTTP 403/);
    const after = listOrdersOutputSchema.parse((await callOk("list_orders", { customer: "Widget Marker" }, shared)).data).matching.orders;
    expect(after).toBe(before);
  }, 120_000);
});
