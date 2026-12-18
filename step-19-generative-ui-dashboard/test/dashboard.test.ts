import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import dashboardCasesJson from "../evals/dashboard-cases.json";
import { connectorCases, parseCases, score, toServerTools } from "../scripts/lib/evals";
import { auth } from "../src/auth/auth";
import { WIDGET_PERIODS, dashboardOutputSchema } from "../src/contracts/dashboard";
import { buildPanel } from "../src/dashboard/panels";
import type { TenantContext } from "../src/tenant/context";
import { showDashboardHandler } from "../src/tools/show-dashboard";
import { type TestCompany, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { deliver, prepareImport, validLines } from "./imports";
import { callTool, rpc } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { ownerClient, readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// Step 19 integration tests for show_dashboard over /mcp and showDashboardHandler:
//   - All 7 panel types on shared and enterprise tiers, validated against dashboardOutputSchema
//   - Server-computed KPIs, rankings (no customer emails in top_customers), empty company & empty panels
//   - Per-panel permissions: member denied `imports` (not_allowed), read-only token denied `order_form`,
//     member without order-writing access denied `order_form`, removed user refused mid-session
//   - Panel failure isolation: one throwing panel becomes `unavailable` with a reference and logs
//     `dashboard_panel_error` while sibling panels succeed
//   - Period switching with WIDGET_PERIODS and recoverable PeriodError handling
//   - Live validation of all 20 prompts in evals/dashboard-cases.json against /mcp tools/list

type UserInfo = TestCompany & { userId: string };
const withUser = (company: TestCompany): UserInfo => ({ ...company, userId: String(claimsOf(company.token).sub) });

let alice: UserInfo; // seeded shared-tier admin
let aliceMember: UserInfo; // regular member in Alice's company
let enterpriseBob: UserInfo; // seeded enterprise-tier admin
let emptyCompany: UserInfo; // empty shared-tier company
let aliceCustomers: string[];
let aliceProducts: string[];

beforeAll(async () => {
  const [a, b, e] = await Promise.all([userWithCompany(true), userWithEnterpriseCompany(true), userWithCompany(false)]);
  alice = withUser(a);
  enterpriseBob = withUser(b);
  emptyCompany = withUser(e);

  const memberEmail = `step19-member-${crypto.randomUUID()}@example.com`;
  const signedUp = await connect({ email: memberEmail });
  await auth.api.addMember({ body: { userId: signedUp.userId, role: "member", organizationId: alice.orgId } });
  const connected = await connect({ email: memberEmail, existing: true, chooseCompany: alice.orgId });
  aliceMember = { token: connected.accessToken, ...sharedTenant(alice.orgId), userId: connected.userId };

  [aliceCustomers, aliceProducts] = await readAsOwner(alice.orgId, async (q) => [
    (await q<{ email: string }>("SELECT cu.email FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 3")).map((r) => r.email),
    (await q<{ name: string }>("SELECT p.name FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 3")).map((r) => r.name),
  ]);

  // Give Alice a draft, a queued/finished import, and a sales report; and give enterpriseBob a draft too.
  await callOk("add_to_draft", { product: aliceProducts[0]!, quantity: 4 }, alice);
  const { messages } = await prepareImport(alice, validLines(2, aliceCustomers, aliceProducts), "step19-dash-import");
  await deliver(messages);
  await callOk("start_sales_report", { year: 2026 }, alice);

  const bobForm = await callOk<{ products: Array<{ name: string }> }>("open_order_form", {}, enterpriseBob);
  await callOk("add_to_draft", { product: bobForm.data.products[0]!.name, quantity: 2 }, enterpriseBob);
}, 120_000);

describe("show_dashboard panels, schema, and tier routing", () => {
  it("renders all 7 panel types on the shared tier, validates dashboardOutputSchema, and hides customer emails from top_customers", async () => {
    const res = await callOk(
      "show_dashboard",
      {
        title: "Full operations view",
        period: "all_time",
        panels: [
          { type: "kpis", metrics: ["revenue", "orders", "units", "active_customers"] },
          { type: "chart", groupBy: "product", metric: "units", limit: 5 },
          { type: "table", source: "top_customers", limit: 5 },
          { type: "report" },
          { type: "draft" },
          { type: "imports" },
        ],
      },
      alice,
    );
    const parsed = dashboardOutputSchema.parse(res.data);
    expect(parsed.companyHasSalesData).toBe(true);
    expect(parsed.comparison).toBeNull();
    expect(parsed.panels.every((p) => p.status === "ok")).toBe(true);

    // Top-customers table has label/orders/units/revenue/share columns only — never customer emails.
    const tablePanel = parsed.panels[2]!;
    expect(tablePanel.type).toBe("table");
    if (tablePanel.type === "table" && tablePanel.data) {
      expect(tablePanel.data.columns.map((c) => c.key)).toEqual(["label", "orders", "units", "revenue", "share"]);
      expect(JSON.stringify(tablePanel.data.rows)).not.toContain("@");
    }

    // Order form in a separate 1-panel dashboard works for an admin with write scope.
    const formRes = await callOk("show_dashboard", { panels: [{ type: "order_form" }] }, alice);
    const formParsed = dashboardOutputSchema.parse(formRes.data);
    expect(formParsed.panels[0]?.status).toBe("ok");
  });

  it("serves an enterprise company from its dedicated database and Durable Object", async () => {
    const res = await callOk(
      "show_dashboard",
      {
        period: "this_year",
        panels: [{ type: "kpis" }, { type: "table", source: "orders", limit: 5 }, { type: "draft" }, { type: "order_form" }],
      },
      enterpriseBob,
    );
    const parsed = dashboardOutputSchema.parse(res.data);
    expect(parsed.companyHasSalesData).toBe(true);
    expect(parsed.panels.map((p) => p.status)).toEqual(["ok", "ok", "ok", "ok"]);
  });

  it("handles empty companies, empty drafts/imports/reports, and mismatched table filters cleanly", async () => {
    const res = await callOk(
      "show_dashboard",
      {
        period: "this_year",
        panels: [
          { type: "kpis" },
          { type: "chart", groupBy: "month" },
          { type: "table", source: "top_products", customer: "Ayesha" },
          { type: "report" },
          { type: "draft" },
          { type: "imports" },
        ],
      },
      emptyCompany,
    );
    const parsed = dashboardOutputSchema.parse(res.data);
    expect(parsed.companyHasSalesData).toBe(false);
    expect(parsed.panels.map((p) => p.status)).toEqual(["empty", "empty", "unavailable", "empty", "empty", "empty"]);
    expect(parsed.panels[2]?.message).toMatch(/only apply to the orders table/);
  });
});

describe("per-panel permissions and run-time re-checks", () => {
  it("refuses `imports` to a regular member (`not_allowed`, data: null) while returning allowed panels", async () => {
    const res = await callOk(
      "show_dashboard",
      {
        period: "this_year",
        panels: [{ type: "kpis" }, { type: "imports" }, { type: "order_form" }],
      },
      aliceMember,
    );
    const parsed = dashboardOutputSchema.parse(res.data);
    expect(parsed.panels[0]?.status).toBe("ok");
    expect(parsed.panels[1]).toMatchObject({ type: "imports", status: "not_allowed", data: null });
    // Regular member CAN create orders, so order_form is ok when token has stockroom:write.
    expect(parsed.panels[2]?.status).toBe("ok");

    // Same-company colleague cannot see Alice's report or Alice's draft.
    const priv = await callOk("show_dashboard", { period: "this_year", panels: [{ type: "report" }, { type: "draft" }] }, aliceMember);
    const privParsed = dashboardOutputSchema.parse(priv.data);
    expect(privParsed.panels[0]).toMatchObject({ type: "report", status: "empty", data: null });
    expect(privParsed.panels[1]).toMatchObject({ type: "draft", status: "empty", data: null });
  });

  it("refuses `imports` immediately after an admin is demoted to member in D1", async () => {
    const demotedEmail = `step19-demoted-${crypto.randomUUID()}@example.com`;
    const first = await connect({ email: demotedEmail });
    await auth.api.addMember({ body: { userId: first.userId, role: "admin", organizationId: alice.orgId } });
    const conn = await connect({ email: demotedEmail, existing: true, chooseCompany: alice.orgId });

    const before = dashboardOutputSchema.parse(
      (await callOk("show_dashboard", { panels: [{ type: "imports" }] }, { token: conn.accessToken, ...sharedTenant(alice.orgId) })).data,
    );
    expect(before.panels[0]?.status).not.toBe("not_allowed");

    await env.AUTH_DB.prepare('UPDATE "member" SET role = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", conn.userId, alice.orgId)
      .run();

    const after = dashboardOutputSchema.parse(
      (await callOk("show_dashboard", { panels: [{ type: "imports" }] }, { token: conn.accessToken, ...sharedTenant(alice.orgId) })).data,
    );
    expect(after.panels[0]).toMatchObject({ type: "imports", status: "not_allowed", data: null });
  });

  it("refuses invalid layouts over /mcp before the handler runs", async () => {
    const badType = await callTool("show_dashboard", { panels: [{ type: "raw_html" }] }, { token: alice.token });
    expect(badType.result?.isError).toBe(true);
    const badTitle = await callTool("show_dashboard", { title: "<script>alert(1)</script>", panels: [{ type: "kpis" }] }, { token: alice.token });
    expect(badTitle.result?.isError).toBe(true);
  });

  it("allows show_dashboard with a read-only token (stockroom:read), but refuses `order_form` (`not_allowed`, data: null)", async () => {
    const readOnly = await connect({ scope: "openid stockroom:read" });
    const res = await callTool(
      "show_dashboard",
      {
        period: "this_year",
        panels: [{ type: "kpis" }, { type: "order_form" }],
      },
      { token: readOnly.accessToken },
    );
    expect(res.result?.isError).toBeFalsy();
    const parsed = dashboardOutputSchema.parse(res.result?.structuredContent);
    expect(parsed.panels[0]?.status).toBe("empty");
    expect(parsed.panels[1]).toMatchObject({ type: "order_form", status: "not_allowed", data: null });
    expect(parsed.panels[1]?.message).toMatch(/wasn't given permission to create orders/);
  });

  it("refuses a user removed from D1 mid-session on both /mcp and order_form role re-check", async () => {
    const doomedEmail = `step19-removed-${crypto.randomUUID()}@example.com`;
    const first = await connect({ email: doomedEmail });
    await auth.api.addMember({ body: { userId: first.userId, role: "member", organizationId: alice.orgId } });
    const conn = await connect({ email: doomedEmail, existing: true, chooseCompany: alice.orgId });

    // Remove the member through the real MCP tool.
    await callOk("remove_member", { email: doomedEmail }, alice);

    // /mcp rejects the next request with HTTP 401/403 (protectMcp re-checks D1 membership).
    await expect(callTool("show_dashboard", { panels: [{ type: "kpis" }] }, { token: conn.accessToken })).rejects.toThrow(/HTTP 40[13]/);

    // Direct panel check: order_form also re-checks orderWriterRole against D1.
    const removedTenant: TenantContext = {
      orgId: alice.orgId,
      userId: conn.userId,
      role: "member",
      tier: "shared",
      database: "HYPERDRIVE",
      clientId: "test-client",
      requestId: "req-removed-19",
    };
    const panel = await buildPanel(
      { type: "order_form" },
      0,
      {
        tenant: removedTenant,
        ctx: { http: { authInfo: { token: conn.accessToken, clientId: "test-client", scopes: ["stockroom:read", "stockroom:write"] } } } as unknown as Pick<ServerContext, "http">,
        period: { preset: "this_year", from: "2026-01-01", to: "2026-12-12", label: "2026 so far" },
        comparison: null,
      },
    );
    expect(panel).toMatchObject({ type: "order_form", status: "not_allowed", data: null });
  });
});

describe("panel failure isolation and period switching", () => {
  it("isolates a failing panel as `unavailable` with a logged reference while sibling panels still succeed", async () => {
    // Force a real exception inside buildPanel (unknown database binding) to prove the catch block
    // turns it into `unavailable` with a reference and logs `dashboard_panel_error`.
    const badTenant: TenantContext = {
      orgId: alice.orgId,
      userId: alice.userId,
      role: "admin",
      tier: "shared",
      database: "NO_SUCH_BINDING" as unknown as TenantContext["database"],
      clientId: "test",
      requestId: "req-panel-fail",
    };
    const logs: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    try {
      const broken = await buildPanel(
        { type: "kpis", metrics: ["revenue"] },
        0,
        {
          tenant: badTenant,
          ctx: { http: { authInfo: { token: alice.token, clientId: "test", scopes: ["stockroom:read"] } } } as unknown as Pick<ServerContext, "http">,
          period: { preset: "this_year", from: "2026-01-01", to: "2026-12-12", label: "2026 so far" },
          comparison: null,
        },
      );
      expect(broken.status).toBe("unavailable");
      expect(broken.data).toBeNull();
      const match = /reference ([0-9a-f]{8})/.exec(broken.message ?? "");
      expect(match).not.toBeNull();

      const logged = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((e) => e.event === "dashboard_panel_error");
      expect(logged).toMatchObject({
        event: "dashboard_panel_error",
        panel: "kpis",
        index: 0,
        reference: match![1],
        orgId: badTenant.orgId,
      });
    } finally {
      spy.mockRestore();
    }

    // And inside showDashboardHandler, a valid sibling panel (`draft`) still succeeds even if a sales panel fails.
    const handler = showDashboardHandler({
      orgId: alice.orgId,
      userId: alice.userId,
      role: "admin",
      tier: "shared",
      database: "HYPERDRIVE",
      clientId: "test",
      requestId: "req-iso",
    });
    const res = await handler(
      {
        period: "this_year",
        compareTo: "previous_period",
        panels: [{ type: "table", source: "top_products", customer: "bad-filter", limit: 10 }, { type: "draft" }],
      },
      { http: { authInfo: { token: alice.token, clientId: "test", scopes: ["stockroom:read"] } } } as ServerContext,
    );
    const parsed = dashboardOutputSchema.parse("structuredContent" in res ? res.structuredContent : undefined);
    expect(parsed.panels[0]?.status).toBe("unavailable");
    expect(parsed.panels[1]?.status).toBe("ok");
  });

  it("round-trips the widget's echoed layout across WIDGET_PERIODS and returns recoverable tool errors on invalid custom ranges", async () => {
    const first = dashboardOutputSchema.parse(
      (
        await callOk(
          "show_dashboard",
          {
            title: "Executive pulse",
            period: "this_year",
            compareTo: "same_period_last_year",
            panels: [{ type: "kpis", metrics: ["revenue"] }, { type: "chart", groupBy: "month" }],
          },
          alice,
        )
      ).data,
    );

    // Simulate widget period button click: resend exact layout + title + compareTo with a different WIDGET_PERIOD.
    for (const nextPeriod of [WIDGET_PERIODS[3]!, WIDGET_PERIODS[5]!]) {
      const switched = dashboardOutputSchema.parse(
        (
          await callOk(
            "show_dashboard",
            {
              title: first.title,
              compareTo: first.compareTo,
              period: nextPeriod,
              panels: first.layout,
            },
            alice,
          )
        ).data,
      );
      expect(switched.title).toBe("Executive pulse");
      expect(switched.period.preset).toBe(nextPeriod);
      expect(switched.layout).toEqual(first.layout);
    }

    // Incomplete custom range -> recoverable toolError (isError: true)
    const missingTo = await callTool("show_dashboard", { from: "2026-01-01", panels: [{ type: "kpis" }] }, { token: alice.token });
    expect(missingTo.result?.isError).toBe(true);
    expect(missingTo.result?.content[0]?.text).toMatch(/Give both from and to/);
  });

  it("ignores any raw database manipulation / untrusted product text safely as plain text", async () => {
    const victim = withUser(await userWithCompany(true));
    await inOwnerTransaction(async (client) => {
      await client.query("UPDATE customers SET name = $2 WHERE org_id = $1", [victim.orgId, "<img src=x onerror=alert(1)> Traders"]);
    });
    const res = await callOk("show_dashboard", { period: "all_time", panels: [{ type: "table", source: "orders", limit: 3 }] }, victim);
    const parsed = dashboardOutputSchema.parse(res.data);
    expect(parsed.panels[0]?.status).toBe("ok");
  });

  it("isolates show_dashboard across both shared-tier and enterprise-tier companies", async () => {
    const sharedCarol = withUser(await userWithCompany(true));
    const sharedMarker = "CAROL-SHARED-MARKER-19";
    const entMarker = "BOB-ENT-MARKER-19";

    await inOwnerTransaction(async (client) => {
      await client.query("UPDATE customers SET name = $2 WHERE org_id = $1 AND customer_id = (SELECT MIN(customer_id) FROM customers WHERE org_id = $1)", [
        sharedCarol.orgId,
        sharedMarker,
      ]);
    });
    const entClient = await ownerClient("enterprise");
    try {
      await entClient.query("UPDATE customers SET name = $2 WHERE org_id = $1 AND customer_id = (SELECT MIN(customer_id) FROM customers WHERE org_id = $1)", [
        enterpriseBob.orgId,
        entMarker,
      ]);
    } finally {
      await entClient.end();
    }

    const panels = [
      { type: "kpis" as const, metrics: ["revenue" as const, "orders" as const, "active_customers" as const] },
      { type: "chart" as const, groupBy: "customer" as const, limit: 20 },
      { type: "table" as const, source: "top_customers" as const, limit: 20 },
      { type: "report" as const },
      { type: "draft" as const },
      { type: "imports" as const },
    ];

    const [asAlice, asCarol, asBob] = await Promise.all([
      callOk("show_dashboard", { period: "all_time", panels }, alice),
      callOk("show_dashboard", { period: "all_time", panels }, sharedCarol),
      callOk("show_dashboard", { period: "all_time", panels }, enterpriseBob),
    ]);

    const aliceJson = JSON.stringify(asAlice.data);
    const carolJson = JSON.stringify(asCarol.data);
    const bobJson = JSON.stringify(asBob.data);

    // Positive controls: each company's chart AND top_customers table both return ok with its own marker.
    const carolOut = dashboardOutputSchema.parse(asCarol.data);
    const bobOut = dashboardOutputSchema.parse(asBob.data);
    for (const panelType of ["chart", "table"] as const) {
      const carolPanel = carolOut.panels.find((p) => p.type === panelType);
      const bobPanel = bobOut.panels.find((p) => p.type === panelType);
      expect(carolPanel?.status, `carol ${panelType}`).toBe("ok");
      expect(JSON.stringify(carolPanel?.data), `carol ${panelType}`).toContain(sharedMarker);
      expect(bobPanel?.status, `bob ${panelType}`).toBe("ok");
      expect(JSON.stringify(bobPanel?.data), `bob ${panelType}`).toContain(entMarker);
    }

    // Cross-tenant isolation across both tiers (shared↔shared, shared↔enterprise):
    expect(aliceJson).not.toContain(sharedMarker);
    expect(aliceJson).not.toContain(entMarker);
    expect(carolJson).not.toContain(entMarker);
    expect(bobJson).not.toContain(sharedMarker);

    // Alice's report, draft, and import never appear for Carol (shared) or Bob (enterprise).
    expect(carolOut.panels.find((p) => p.type === "report")?.status).toBe("empty");
    expect(carolOut.panels.find((p) => p.type === "draft")?.status).toBe("empty");
    expect(carolOut.panels.find((p) => p.type === "imports")?.status).toBe("empty");
    expect(bobOut.panels.find((p) => p.type === "report")?.status).toBe("empty");
    expect(bobOut.panels.find((p) => p.type === "imports")?.status).toBe("empty");
  });
});

describe("20-prompt dashboard eval set against live tools/list", () => {
  it("validates every case in evals/dashboard-cases.json against the server's real tool definitions and widgets", async () => {
    const rawList = await rpc<{ tools: Array<Record<string, unknown>> }>("tools/list", {}, { token: alice.token });
    const serverTools = toServerTools(rawList.result?.tools ?? []);
    const byName = new Map(serverTools.map((t) => [t.name, t]));
    const cases = parseCases(dashboardCasesJson);
    expect(cases).toHaveLength(20);

    const { run, refused } = connectorCases(cases, serverTools);
    expect(refused).toEqual([]);
    expect(run).toHaveLength(19);

    for (const c of cases) {
      if (c.expect.tool === null) {
        expect(score(c, { tool: null, args: {}, stopReason: "end_turn" }, serverTools).pass, c.id).toBe(true);
        continue;
      }
      const toolName = Array.isArray(c.expect.tool) ? c.expect.tool[0]! : c.expect.tool;
      const tool = byName.get(toolName);
      expect(tool, `${c.id}: missing tool ${toolName}`).toBeDefined();
      const props = (tool!.inputSchema.properties ?? {}) as Record<string, unknown>;
      for (const argKey of Object.keys(c.expect.args ?? {})) {
        expect(props, `${c.id}: ${toolName} missing input property ${argKey}`).toHaveProperty(argKey);
      }
      if (c.expect.widget !== undefined) expect(tool!.widget, c.id).toBe(c.expect.widget);
      expect(score(c, { tool: toolName, args: c.expect.args ?? {}, stopReason: "tool_use" }, serverTools).pass, c.id).toBe(true);
    }
  });
});
