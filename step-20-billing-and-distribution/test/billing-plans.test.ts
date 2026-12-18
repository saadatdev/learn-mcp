import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { auth } from "../src/auth/auth";
import { PLAN_EXEMPT_TOOLS, usageMonth, usageThisMonth } from "../src/billing/meter";
import { type PlanId, defaultPlanId, forgetPlan, readPlan } from "../src/billing/plans";
import { processStripeEvent } from "../src/billing/webhook";
import type { PlanOutput } from "../src/contracts/plan";
import { forTenant } from "../src/db/client";
import { periodReportParams } from "../src/reports/params";
import { INSERT_PERIOD_REPORT_SQL } from "../src/reports/sql";
import { beginReport, readPage } from "../src/reports/steps";
import { companyUsage } from "../src/state/user-state-client";
import { envelopeFor } from "../src/tenant/keys";
import { type TestCompany, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { deliver, orderCount, prepareImport, statusOf } from "./imports";
import { callTool, confirmationTokenOf, eraWithCapabilities, listTools, textOf } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { type TestDatabase, readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// Step 20: plans, per-company usage limits, concurrency, report cost
// confirmation, cross-company isolation on both tiers, removed member, and
// downgrade stopping queued imports and reports.

const vars = env as unknown as Record<string, string | undefined>;
const FORM_ERA = eraWithCapabilities({ elicitation: { form: {} } });
const uid = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`;

type Member = TestCompany & { userId: string; email: string };

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(overrides).map((k) => [k, vars[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete vars[k];
    else vars[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete vars[k];
      else vars[k] = v;
    }
  }
}

async function setPlan(orgId: string, planId: PlanId, database: TestDatabase = "shared", status: "active" | "past_due" | "canceled" = "active"): Promise<void> {
  await inOwnerTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.company_plans (org_id, plan_id, status, updated_by)
       VALUES ($1, $2, $3, 'test')
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = EXCLUDED.status, stripe_event_at = NULL`,
      [orgId, planId, status],
    );
  }, database);
  await forgetPlan(orgId);
}

async function joinCompany(company: TestCompany, role: "admin" | "member"): Promise<Member> {
  const email = `member-${crypto.randomUUID()}@example.com`;
  const first = await connect({ email });
  await auth.api.addMember({ body: { userId: first.userId, role, organizationId: company.orgId } });
  const here = await connect({ email, existing: true, chooseCompany: company.orgId });
  return { token: here.accessToken, ...sharedTenant(company.orgId), userId: here.userId, email };
}

async function planOf(caller: TestCompany): Promise<PlanOutput> {
  return (await callOk<PlanOutput>("get_my_plan", {}, caller)).data;
}

describe("Free default and CompanyUsage Durable Object", () => {
  it("defaults to free when DEFAULT_PLAN is unset (production default)", async () => {
    const fresh = await userWithCompany(false);
    await withEnv({ DEFAULT_PLAN: undefined }, async () => {
      expect(defaultPlanId()).toBe("free");
      await forgetPlan(fresh.orgId);
      const plan = await planOf(fresh);
      expect(plan.plan).toMatchObject({ id: "free", name: "Free", price: "free", status: "default" });
      expect(plan.usage).toEqual([
        { meter: "calls", label: "tool calls", used: 0, limit: 1000, remaining: 1000 },
        { meter: "report_months", label: "report-months", used: 0, limit: 24, remaining: 24 },
      ]);
      expect(plan.features).toEqual({ maxReportMonths: 12, bulkImports: false });
    });
  });

  it("CompanyUsage counts atomically under 20 concurrent calls, refuses another orgId, and prunes old months", async () => {
    const orgId = `org${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const otherOrg = `org${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const { name, stub } = companyUsage({ orgId });
    expect(name).toBe(`org:${orgId}`);

    // 20 simultaneous calls with limit 5 -> exactly 5 allowed, 15 refused
    const answers = await Promise.all(Array.from({ length: 20 }, () => stub.consume(orgId, "2026-12", "calls", 1, 5)));
    expect(answers.filter((a) => a.ok && a.allowed)).toHaveLength(5);
    expect(answers.filter((a) => a.ok && !a.allowed)).toHaveLength(15);
    expect(await stub.usage(orgId, "2026-12")).toEqual({ ok: true, month: "2026-12", calls: 5, reportMonths: 0 });

    // Refuses a call naming a different company
    expect(await stub.consume(otherOrg, "2026-12", "calls", 1, 100)).toEqual({ ok: false });
    expect(await stub.usage(otherOrg, "2026-12")).toEqual({ ok: false });
    expect(await stub.refund(otherOrg, "2026-12", "calls", 1)).toEqual({ ok: false });

    // Keeps current + previous month, prunes months older than previous (chronological order)
    const orgPrune = `org${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pruneStub = companyUsage({ orgId: orgPrune }).stub;
    await pruneStub.consume(orgPrune, "2026-10", "calls", 3, 100);
    await pruneStub.consume(orgPrune, "2026-11", "calls", 2, 100);
    await pruneStub.consume(orgPrune, "2026-12", "calls", 5, 100);
    // Moving to 2027-01 keeps 2027-01 and 2026-12, drops 2026-10 and 2026-11
    await pruneStub.consume(orgPrune, "2027-01", "calls", 1, 100);
    expect(await pruneStub.usage(orgPrune, "2027-01")).toMatchObject({ ok: true, calls: 1 });
    expect(await pruneStub.usage(orgPrune, "2026-12")).toMatchObject({ ok: true, calls: 5 });
    expect(await pruneStub.usage(orgPrune, "2026-11")).toMatchObject({ ok: true, calls: 0 });
    expect(await pruneStub.usage(orgPrune, "2026-10")).toMatchObject({ ok: true, calls: 0 });
  });
});

describe("per-company limits (not per user), concurrency, and exempt tools", () => {
  it("counts usage per company so two members share one allowance, and 20 simultaneous calls cannot pass the limit", async () => {
    const admin = await userWithCompany(false);
    const member = await joinCompany(admin, "member");
    await setPlan(admin.orgId, "free");

    // Admin makes 2 calls, member makes 1 call -> company sees 3 used for both callers
    await callOk("who_am_i", {}, admin);
    await callOk("who_am_i", {}, admin);
    await callOk("who_am_i", {}, member);
    expect((await planOf(admin)).usage[0]).toMatchObject({ used: 3, limit: 1000, remaining: 997 });
    expect((await planOf(member)).usage[0]).toMatchObject({ used: 3, limit: 1000, remaining: 997 });

    // Pre-fill to 995 (5 calls left out of 1,000), then fire 20 simultaneous calls split across both members
    const { stub } = companyUsage(admin);
    const filled = await stub.consume(admin.orgId, usageMonth(), "calls", 992, 1000);
    expect(filled).toMatchObject({ ok: true, allowed: true, used: 995, remaining: 5 });

    const callers = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? admin : member));
    const replies = await Promise.all(callers.map((c) => callTool("who_am_i", {}, { token: c.token })));
    const allowed = replies.filter((r) => !r.result?.isError);
    const refused = replies.filter((r) => r.result?.isError);
    expect(allowed).toHaveLength(5);
    expect(refused).toHaveLength(15);
    for (const r of refused) {
      expect(textOf(r)).toMatch(/Monthly limit reached: your company has used 1,000 of the 1,000 tool calls/);
      const meta = (r.result as { _meta?: Record<string, Record<string, unknown>> })._meta;
      expect(meta?.["stockroom/rateLimited"]?.bucket).toBe("plan");
    }
    expect((await usageThisMonth(admin)).calls).toBe(1000);
  });

  it("checks every tool except get_my_plan and upgrade_plan when a company is at its monthly limit", async () => {
    expect([...PLAN_EXEMPT_TOOLS].sort()).toEqual(["get_my_plan", "upgrade_plan"]);

    const company = await userWithCompany(false);
    await setPlan(company.orgId, "free");
    // Exhaust all 1,000 monthly tool calls
    const { stub } = companyUsage(company);
    await stub.consume(company.orgId, usageMonth(), "calls", 1000, 1000);

    // Every registered tool other than the 2 exempt ones is checked by guard.ts.
    const tools = await listTools(undefined, company.token);
    expect(tools.length).toBeGreaterThanOrEqual(35);

    // Both exempt tools still work when over limit, and do NOT increment usage
    const planReply = await callTool("get_my_plan", {}, { token: company.token });
    expect(planReply.result?.isError).toBeFalsy();
    const upgradeReply = await callTool("upgrade_plan", { plan: "pro" }, { token: company.token });
    // Billing isn't configured in tests, so upgrade_plan runs and returns billing-not-configured, NOT Monthly limit reached
    expect(textOf(upgradeReply)).toMatch(/Billing isn't configured/);
    expect(textOf(upgradeReply)).not.toMatch(/Monthly limit reached/);
    expect((await usageThisMonth(company)).calls).toBe(1000);

    // Representative read, write, admin, search, dashboard, import, and report tools are all refused by the plan guard
    const checkedCalls: Array<[string, Record<string, unknown>]> = [
      ["who_am_i", {}],
      ["list_orders", {}],
      ["get_sales_summary", { groupBy: "month" }],
      ["view_draft", {}],
      ["list_company_members", {}],
      ["get_company_settings", {}],
      ["search_sales_policy", { question: "returns" }],
      ["start_sales_report", { year: 2026 }],
      ["bulk_import_orders", { csv: "order_date,customer_email,product,quantity\n2026-12-01,a@b.c,X,1" }],
    ];
    for (const [tool, args] of checkedCalls) {
      const reply = await callTool(tool, args, { token: company.token, confirm: false });
      expect(reply.result?.isError, tool).toBe(true);
      expect(textOf(reply), tool).toMatch(/Monthly limit reached/);
      const meta = (reply.result as { _meta?: Record<string, Record<string, unknown>> })._meta;
      expect(meta?.["stockroom/rateLimited"]?.bucket, tool).toBe("plan");
    }
  });
});

describe("report cost confirmation (25% share), max report months, refund, and bulk import gating", () => {
  it("asks to confirm reports using >= 25% of monthly report-months, refuses > maxReportMonths, and refunds if Workflow fails", async () => {
    const company = await userWithCompany(true);
    await setPlan(company.orgId, "free"); // 24 report-months/month, max 12 months, no bulk imports

    // Bulk imports refused on Free
    const importRefused = await callTool(
      "bulk_import_orders",
      { csv: "order_date,customer_email,product,quantity\n2026-12-01,a@b.c,X,1" },
      { token: company.token },
    );
    expect(importRefused.result?.isError).toBe(true);
    expect(textOf(importRefused)).toMatch(/Bulk imports aren't included in the Free plan/);

    // 13-month report refused on Free (max 12)
    const tooLong = await callTool("generate_sales_report", { from: "2025-01", to: "2026-01" }, { token: company.token, confirm: false });
    expect(tooLong.result?.isError).toBe(true);
    expect(textOf(tooLong)).toMatch(/A 13-month report is longer than the Free plan allows \(at most 12 months\)/);

    // 5-month report (5/24 = 21% < 25%) does NOT ask for cost confirmation (starts directly)
    const small = await callTool("generate_sales_report", { from: "2026-01", to: "2026-05" }, { token: company.token, confirm: false });
    expect(small.result?.isError, JSON.stringify(small)).toBeFalsy();
    expect(confirmationTokenOf(small)).toBeUndefined();
    expect((await usageThisMonth(company)).reportMonths).toBe(5);

    // 6-month report (6/24 = 25%) asks for confirmation in form-elicitation client
    const formAsk = await callTool("generate_sales_report", { from: "2026-01", to: "2026-06" }, { token: company.token, era: FORM_ERA, confirm: false });
    const formResult = formAsk.result as Record<string, unknown>;
    expect(formResult.resultType).toBe("input_required");
    expect(JSON.stringify(formResult.inputRequests)).toMatch(/6 of the 24 report-months.*25%/);

    // 12-month report (12/24 = 50%) asks for confirmationToken in non-form client, then runs on confirmation
    const tokenAsk = await callTool("start_sales_report", { year: 2026 }, { token: company.token, confirm: false });
    expect(tokenAsk.result?.isError).toBe(true);
    expect(textOf(tokenAsk)).toMatch(/12 of the 24 report-months.*50%/);
    const token = confirmationTokenOf(tokenAsk);
    expect(token).toBeTruthy();

    // Confirming starts the report and consumes 12 report-months (5 + 12 = 17)
    const started = await callTool("start_sales_report", { year: 2026, confirmationToken: token }, { token: company.token, confirm: false });
    expect(started.result?.isError, JSON.stringify(started)).toBeFalsy();
    expect((await usageThisMonth(company)).reportMonths).toBe(17);

    // Another 12-month report needs 12, only 7 left -> refused
    const overReports = await callTool("start_sales_report", { year: 2025 }, { token: company.token, confirm: false });
    expect(overReports.result?.isError).toBe(true);
    expect(textOf(overReports)).toMatch(/needs 12 report-months and only 7 are left/);

    // Failed Workflow start refunds the report-months back to CompanyUsage
    const spy = vi.spyOn(env.SALES_REPORTS, "create").mockRejectedValueOnce(new Error("workflow boom"));
    try {
      const failed = await callTool("generate_sales_report", { from: "2026-07", to: "2026-09" }, { token: company.token, confirm: false });
      expect(failed.result?.isError).toBe(true);
      // 3 months were consumed then refunded -> still 17
      expect((await usageThisMonth(company)).reportMonths).toBe(17);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("cross-company plan isolation on both tiers and removed member", () => {
  it("isolates plans and usage across shared A, shared B, and enterprise E", async () => {
    const [sharedA, sharedB, enterpriseE] = await Promise.all([
      userWithCompany(false),
      userWithCompany(false),
      userWithEnterpriseCompany(false),
    ]);
    await setPlan(sharedA.orgId, "free", "shared");
    await setPlan(sharedB.orgId, "free", "shared");
    await setPlan(enterpriseE.orgId, "free", "enterprise");

    // Exhaust sharedA's monthly calls
    await companyUsage(sharedA).stub.consume(sharedA.orgId, usageMonth(), "calls", 1000, 1000);
    const aBlocked = await callTool("who_am_i", {}, { token: sharedA.token });
    expect(aBlocked.result?.isError).toBe(true);
    expect(textOf(aBlocked)).toMatch(/Monthly limit reached/);

    // sharedB and enterpriseE are completely unaffected
    await callOk("who_am_i", {}, sharedB);
    await callOk("who_am_i", {}, enterpriseE);
    expect((await planOf(sharedB)).usage[0]).toMatchObject({ used: 1, limit: 1000 });
    expect((await planOf(enterpriseE)).usage[0]).toMatchObject({ used: 1, limit: 1000 });

    // Upgrading sharedA to Pro and enterpriseE to Team leaves sharedB on Free
    await setPlan(sharedA.orgId, "pro", "shared");
    await setPlan(enterpriseE.orgId, "team", "enterprise");
    expect((await planOf(sharedA)).plan.id).toBe("pro");
    expect((await planOf(sharedB)).plan.id).toBe("free");
    expect((await planOf(enterpriseE)).plan.id).toBe("team");
  });

  it("refuses a removed member with HTTP 403 on get_my_plan, upgrade_plan, and regular tools", async () => {
    const admin = await userWithCompany(false);
    const member = await joinCompany(admin, "member");
    await setPlan(admin.orgId, "free");

    // Before removal: member can call get_my_plan
    expect((await planOf(member)).plan.id).toBe("free");

    // Admin removes member
    await callOk("remove_member", { email: member.email }, admin);

    // After removal: every MCP call (including exempt billing tools) gets HTTP 403
    await expect(callTool("get_my_plan", {}, { token: member.token })).rejects.toThrow(/HTTP 403/);
    await expect(callTool("upgrade_plan", { plan: "pro" }, { token: member.token })).rejects.toThrow(/HTTP 403/);
    await expect(callTool("who_am_i", {}, { token: member.token })).rejects.toThrow(/HTTP 403/);
  });
});

describe("downgrade stops queued imports and queued reports with a clear reason", () => {
  let company: TestCompany & { userId: string };
  let customerEmail: string;
  let productName: string;

  beforeAll(async () => {
    const c = await userWithCompany(true);
    company = { ...c, userId: String(claimsOf(c.token).sub) };
    [customerEmail, productName] = await readAsOwner(company.orgId, async (q) => [
      (await q<{ email: string }>("SELECT cu.email FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 1"))[0]!.email,
      (await q<{ name: string }>("SELECT p.name FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 1"))[0]!.name,
    ]);
  }, 120_000);

  it("cancelling via webhook stops a queued bulk import at its next batch with the reason recorded", async () => {
    // Put company on Team via a recorded checkout session + subscription
    const sessionId = uid("cs_test");
    const subId = uid("sub");
    const t0 = Math.floor(Date.now() / 1000) - 60;
    await inOwnerTransaction(async (client) => {
      await client.query(
        `INSERT INTO public.billing_checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, 'team', $3)`,
        [company.orgId, sessionId, company.userId],
      );
    });
    const upgraded = await processStripeEvent({
      id: uid("evt"),
      type: "checkout.session.completed",
      created: t0,
      livemode: false,
      data: { object: { id: sessionId, mode: "subscription", payment_status: "paid", subscription: subId, customer: uid("cus") } },
    });
    expect(upgraded.outcome).toBe("applied");

    // Queue an import while on Team
    const beforeOrders = await orderCount(company.orgId);
    const { importId, messages } = await prepareImport(company, [`2026-12-01,${customerEmail},"${productName}",2`], "downgrade.csv");
    expect((await statusOf(company, importId)).status).toBe("queued");

    // Subscription is cancelled before the batch runs -> company drops back to Free
    const cancelled = await processStripeEvent({
      id: uid("evt"),
      type: "customer.subscription.deleted",
      created: t0 + 30,
      livemode: false,
      data: { object: { id: subId, status: "canceled" } },
    });
    expect(cancelled.outcome).toBe("applied");
    expect((await readPlan(company)).plan.planId).toBe("free");

    // Consumer runs the queued batch -> refuses it with reason, writes 0 orders
    const { ids, result } = await deliver(messages);
    expect(result.explicitAcks).toEqual(ids);
    expect(await orderCount(company.orgId)).toBe(beforeOrders);

    const finalStatus = await statusOf(company, importId);
    expect(finalStatus.status).toBe("refused");
    expect(finalStatus.reason).toMatch(/no longer includes bulk imports/i);
  });

  it("downgrading to Free stops a queued 24-month report at beginReport/readPage with the reason recorded", async () => {
    await setPlan(company.orgId, "pro"); // maxReportMonths = 24
    const reportId = crypto.randomUUID();
    const period = { start: "2025-01-01", end: "2027-01-01" }; // 24 months
    const envl = envelopeFor({ orgId: company.orgId, userId: company.userId, requestId: `req-${uid("r")}` });
    const params = periodReportParams(envl, reportId, period, false);

    await forTenant(
      { ...company, requestId: envl.requestId },
      (q) => q(INSERT_PERIOD_REPORT_SQL, [reportId, company.userId, 2025, period.start, period.end, true]),
      { write: true },
    );

    // Company downgrades to Free (maxReportMonths = 12) before Workflow runs
    await setPlan(company.orgId, "free");

    const stepResult = await beginReport(params);
    expect(stepResult).toMatchObject({ ok: false, outcome: "refused" });
    if (!stepResult.ok && stepResult.outcome === "refused") {
      expect(stepResult.reason).toMatch(/at most 12 months.*covers 24/);
    }

    // Report row in Neon records stage = 'refused' and the reason
    const [row] = await readAsOwner(company.orgId, (q) =>
      q<{ stage: string; reason: string | null }>("SELECT stage, reason FROM public.reports WHERE org_id = $1 AND report_id = $2::uuid", [reportId]),
    );
    expect(row?.stage).toBe("refused");
    expect(row?.reason).toMatch(/at most 12 months.*covers 24/);

    // A second step (readPage) sees it's already in a final stage and does nothing
    const pageResult = await readPage(params, 1, null, 0);
    expect(pageResult).toEqual({ ok: false, outcome: "stopped", stage: "refused" });
  });
});
