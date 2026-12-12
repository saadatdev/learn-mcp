import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { computeReport } from "../src/reports/aggregate";
import { type ReportParams, reportParams } from "../src/reports/params";
import { INSERT_REPORT_SQL } from "../src/reports/sql";
import { beginReport, expireReport, publishReport, readPage, saveReport } from "../src/reports/steps";
import type { TenantContext } from "../src/tenant/context";
import { envelopeFor } from "../src/tenant/keys";
import { startSalesReportHandler } from "../src/tools/sales-reports";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { callTool, textOf } from "./mcp";
import { call, claimsOf, connect } from "./oauth";
import { ownerClient, readAsOwner } from "./owner-db";
import { enterpriseTenant, sharedTenant } from "./tenants";

// Step 13: year-end sales reports built by Cloudflare Workflows.
// Covers the real Workflow lifecycle (start -> read pages -> awaiting_approval
// -> approve -> published), retries, permanent failure, expiration,
// cancellation, step-level idempotency, authority at run time (demoted or
// removed approver, removed starter), and run isolation across users and
// across companies (both shared-to-shared and shared-to-enterprise).

type StatusData = {
  reportId: string;
  year: number;
  stage: string;
  finished: boolean;
  step: string;
  runStatus: string | null;
  pagesRead: number;
  ordersRead: number;
  startedByYou: boolean;
  approvedByYou: boolean;
  reason: string | null;
  summary: {
    year: number;
    orders: number;
    units: number;
    revenue: number;
    months: Array<{ month: string; orders: number; units: number; revenue: number }>;
    topProducts: Array<{ name: string; orders: number; units: number; revenue: number }>;
    topCustomers: Array<{ name: string; city: string; orders: number; units: number; revenue: number }>;
    productsWithSales: number;
    customersWithSales: number;
  } | null;
  startedAt: string;
  finishedAt: string | null;
  nextStep: string;
};

type StartedData = { reportId: string; year: number; stage: "starting"; nextStep: string };
type ApprovedData = { reportId: string; stage: string; approved: boolean; nextStep: string };
type CancelledData = { reportId: string; stage: "cancelled"; nextStep: string };

type UserCompany = TestCompany & { userId: string; role: "admin" | "member"; email?: string };

function asUser(company: TestCompany, role: "admin" | "member" = "admin"): UserCompany {
  return { ...company, userId: String(claimsOf(company.token).sub), role };
}

function tenantFor(user: UserCompany): TenantContext {
  return {
    orgId: user.orgId,
    userId: user.userId,
    role: user.role,
    tier: user.tier,
    database: user.database,
    clientId: "test-client",
    requestId: `req-${crypto.randomUUID().slice(0, 8)}`,
  };
}

/** A POST from one of the server's pages, with a browser's session cookie. */
function postAsBrowser(path: string, body: unknown, cookie: string): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: { origin: "http://localhost", "content-type": "application/json", accept: "application/json", cookie, "cf-connecting-ip": "203.0.113.13" },
    body: JSON.stringify(body),
  });
}

/** Invite a new person into `company`, accept the invitation, and connect them to that company. */
async function joinedMember(company: TestCompany, role: "member" | "admin" = "member"): Promise<UserCompany & { email: string }> {
  const email = `report-${role}-${crypto.randomUUID()}@example.com`;
  const { link } = (await callOk<{ link: string }>("invite_member", { email, role }, company)).data;
  const invitee = await connect({ email });
  const accepted = await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: new URL(link).searchParams.get("id") }, invitee.cookie);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  const connection = await connect({ email, existing: true, chooseCompany: company.orgId });
  const route = company.tier === "enterprise" ? enterpriseTenant(company.orgId) : sharedTenant(company.orgId);
  return { token: connection.accessToken, ...route, userId: connection.userId, role, email };
}

/** Poll get_report_status until the row reaches one of `stages`, so assertions don't race the background write. */
async function waitForStage(company: TestCompany, reportId: string, stages: string[]): Promise<StatusData> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const { data } = await callOk<StatusData>("get_report_status", { reportId }, company);
    if (stages.includes(data.stage)) return data;
    await new Promise((r) => setTimeout(r, 100));
  }
  const last = (await callOk<StatusData>("get_report_status", { reportId }, company)).data;
  throw new Error(`Report ${reportId} stayed in stage '${last.stage}' (expected one of ${stages.join(", ")})`);
}

/** Seed a single report row directly in Neon for deterministic step-level tests. */
async function insertReportRow(user: UserCompany, year: number): Promise<{ reportId: string; params: ReturnType<typeof reportParams> }> {
  const reportId = crypto.randomUUID();
  await forTenant(user, (query) => query(INSERT_REPORT_SQL, [reportId, user.userId, year]), { write: true });
  return { reportId, params: reportParams(envelopeFor(tenantFor(user)), reportId, year) };
}

let lifecycleA: UserCompany;
let durabilityA: UserCompany;
let authorityA: UserCompany;
let isolationA: UserCompany;
let sharedC: UserCompany;
let enterpriseB: UserCompany;
let expected2026Orders: number;
let expected2026Revenue: number;

beforeAll(async () => {
  // Separate companies per describe group keep each user well below the 20/min write rate limit.
  const [a1, a2, a3, a4, c, b] = await Promise.all([
    userWithCompany(true),
    userWithCompany(true),
    userWithCompany(true),
    userWithCompany(true),
    userWithCompany(true),
    userWithEnterpriseCompany(true),
  ]);
  lifecycleA = asUser(a1, "admin");
  durabilityA = asUser(a2, "admin");
  authorityA = asUser(a3, "admin");
  isolationA = asUser(a4, "admin");
  sharedC = asUser(c, "admin");
  enterpriseB = asUser(b, "admin");

  // Add one extra high-value marker order in B's dedicated database so B's
  // 2026 report totals unmistakably differ from sharedA's demo totals.
  await inOwnerTransaction(async (client) => {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [enterpriseB.orgId]);
    const customerRow = (
      await client.query<{ customer_id: number }>("SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [enterpriseB.orgId])
    ).rows[0]!;
    const productRow = (
      await client.query<{ product_id: number }>("SELECT product_id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [enterpriseB.orgId])
    ).rows[0]!;
    const orderRow = (
      await client.query<{ order_id: number }>(
        "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'ENT-RPT-1', $2, '2026-11-15') RETURNING order_id",
        [enterpriseB.orgId, customerRow.customer_id],
      )
    ).rows[0]!;
    await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 5, 10000)", [
      enterpriseB.orgId,
      orderRow.order_id,
      productRow.product_id,
    ]);
  }, "enterprise");

  // Read lifecycleA's real 2026 totals from Neon so the end-to-end test checks exact numbers.
  const [totals] = await readAsOwner(lifecycleA.orgId, (q) =>
    q<{ orders: number; revenue: number }>(
      `SELECT count(DISTINCT o.order_id)::int AS orders,
              coalesce(round(sum(i.quantity * i.unit_price)::numeric, 2), 0)::float8 AS revenue
         FROM orders AS o
         JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1 AND o.order_date >= '2026-01-01' AND o.order_date < '2027-01-01'`,
    ),
  );
  expected2026Orders = totals!.orders;
  expected2026Revenue = totals!.revenue;
}, 120_000);

describe("end-to-end Workflow lifecycle", () => {
  it("runs a 2026 sales report from start -> awaiting_approval -> approve -> published with exact Neon totals", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const started = await callOk<StartedData>("start_sales_report", { year: 2026 }, lifecycleA);
      expect(started.data.year).toBe(2026);
      expect(started.data.stage).toBe("starting");
      const { reportId } = started.data;

      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      // Status by explicit ID and by omitted ID (newest report).
      const waiting = await callOk<StatusData>("get_report_status", { reportId }, lifecycleA);
      expect(waiting.data).toMatchObject({
        reportId,
        year: 2026,
        stage: "awaiting_approval",
        finished: false,
        startedByYou: true,
        approvedByYou: false,
        reason: null,
      });
      expect(waiting.data.pagesRead).toBeGreaterThanOrEqual(1);
      expect(waiting.data.ordersRead).toBe(expected2026Orders);
      expect(waiting.data.summary).not.toBeNull();
      expect(waiting.data.summary!.orders).toBe(expected2026Orders);
      expect(waiting.data.summary!.revenue).toBe(expected2026Revenue);
      expect(waiting.data.summary!.topProducts.length).toBeGreaterThan(0);
      expect(waiting.data.summary!.topCustomers.length).toBeGreaterThan(0);

      const newest = await callOk<StatusData>("get_report_status", {}, lifecycleA);
      expect(newest.data.reportId).toBe(reportId);

      // Admin approves -> Workflow wakes up and publishes.
      const approved = await callOk<ApprovedData>("approve_report", { reportId }, lifecycleA);
      expect(approved.data).toMatchObject({ reportId, approved: true });

      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toEqual({ outcome: "published", orders: expected2026Orders });

      const published = await callOk<StatusData>("get_report_status", { reportId }, lifecycleA);
      expect(published.data).toMatchObject({
        reportId,
        stage: "published",
        finished: true,
        startedByYou: true,
        approvedByYou: true,
        reason: null,
      });
      expect(published.data.finishedAt).not.toBeNull();
      expect(published.data.summary!.revenue).toBe(expected2026Revenue);

      // Approving a published report again is idempotent (no error, approved: false).
      const again = await callOk<ApprovedData>("approve_report", { reportId }, lifecycleA);
      expect(again.data).toMatchObject({ reportId, stage: "published", approved: false });
      expect(again.text).toMatch(/already published/);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("routes an enterprise company's Workflow run to its dedicated database and reflects its own orders", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const started = await callOk<StartedData>("start_sales_report", { year: 2026 }, enterpriseB);
      const { reportId } = started.data;

      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      const waiting = await callOk<StatusData>("get_report_status", { reportId }, enterpriseB);
      expect(waiting.data.summary!.orders).toBe(expected2026Orders + 1);
      expect(waiting.data.summary!.revenue).toBe(expected2026Revenue + 50_000);

      await callOk<ApprovedData>("approve_report", { reportId }, enterpriseB);
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toEqual({ outcome: "published", orders: expected2026Orders + 1 });
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("builds an empty-year report cleanly with zero orders", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const started = await callOk<StartedData>("start_sales_report", { year: 2020 }, lifecycleA);
      const { reportId } = started.data;

      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      const status = await callOk<StatusData>("get_report_status", { reportId }, lifecycleA);
      expect(status.data.summary).toEqual({
        year: 2020,
        // Step 14: the summary names the months it covers (a calendar year here).
        from: "2020-01",
        to: "2020-12",
        orders: 0,
        units: 0,
        revenue: 0,
        months: Array.from({ length: 12 }, (_, i) => ({
          month: `2020-${String(i + 1).padStart(2, "0")}`,
          orders: 0,
          units: 0,
          revenue: 0,
        })),
        topProducts: [],
        topCustomers: [],
        productsWithSales: 0,
        customersWithSales: 0,
      });

      await callOk<CancelledData>("cancel_sales_report", { reportId }, lifecycleA);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);
});

describe("durability: retries, failure, expiration, and cancellation", () => {
  it("retries a transiently failing step and still finishes the report cleanly", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read-orders-page-1" }, new Error("simulated Neon blip"), 2);
      });

      const { reportId } = (await callOk<StartedData>("start_sales_report", { year: 2026 }, durabilityA)).data;
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      const status = await callOk<StatusData>("get_report_status", { reportId }, durabilityA);
      expect(status.data.stage).toBe("awaiting_approval");
      expect(status.data.summary!.orders).toBe(expected2026Orders);
      expect(status.data.summary!.revenue).toBe(expected2026Revenue);

      await callOk<CancelledData>("cancel_sales_report", { reportId }, durabilityA);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("marks the report failed with fixed safe text when a step exhausts all retries", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read-orders-page-1" }, new Error("SECRET_INTERNAL_PG_DETAIL_42"));
      });

      const { reportId } = (await callOk<StartedData>("start_sales_report", { year: 2026 }, durabilityA)).data;
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStatus("errored");

      const status = await waitForStage(durabilityA, reportId, ["failed"]);
      expect(status.stage).toBe("failed");
      expect(status.finished).toBe(true);
      expect(status.summary).toBeNull();
      expect(status.reason).toMatch(/kept failing after its retries/);
      // Raw error details must never leak into the user-visible reason.
      expect(status.reason).not.toContain("SECRET_INTERNAL_PG_DETAIL_42");
      expect(await callError("approve_report", { reportId }, durabilityA)).toMatch(/failed, so there is nothing to approve/);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("expires a report when no approval arrives before waitForEvent times out", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait-for-approval" });
      });

      const { reportId } = (await callOk<StartedData>("start_sales_report", { year: 2026 }, durabilityA)).data;
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toEqual({ outcome: "expired" });

      const status = await callOk<StatusData>("get_report_status", { reportId }, durabilityA);
      expect(status.data).toMatchObject({ stage: "expired", finished: true, summary: null });
      expect(status.data.reason).toMatch(/No admin approved the report in time/);
      expect(await callError("approve_report", { reportId }, durabilityA)).toMatch(/expired before anyone approved it/);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("cancels a waiting report and refuses subsequent cancel or approve calls", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const { reportId } = (await callOk<StartedData>("start_sales_report", { year: 2026 }, durabilityA)).data;
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      const cancelled = await callOk<CancelledData>("cancel_sales_report", { reportId }, durabilityA);
      expect(cancelled.data).toMatchObject({ reportId, stage: "cancelled" });

      const status = await callOk<StatusData>("get_report_status", { reportId }, durabilityA);
      expect(status.data).toMatchObject({ stage: "cancelled", finished: true, summary: null });
      expect(status.data.reason).toMatch(/Cancelled by the person who started it/);

      expect(await callError("cancel_sales_report", { reportId }, durabilityA)).toMatch(/already cancelled/);
      expect(await callError("approve_report", { reportId }, durabilityA)).toMatch(/was cancelled/);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);
});

describe("step-level idempotency", () => {
  it("running every step twice produces one row and the exact same published report", async () => {
    const { reportId, params } = await insertReportRow(durabilityA, 2026);

    expect(await beginReport(params)).toEqual({ ok: true });
    expect(await beginReport(params)).toEqual({ ok: true });

    const page1a = await readPage(params, 1, null, 0);
    const page1b = await readPage(params, 1, null, 0);
    expect(page1a).toEqual(page1b);
    expect(page1a.ok).toBe(true);
    if (!page1a.ok) throw new Error("expected page read");

    const totals = computeReport(2026, [page1a.totals]);
    expect(await saveReport(params, totals, 1)).toEqual({ ok: true });
    // Second saveReport sees stage='awaiting_approval' (not starting/reading) and leaves the row untouched.
    expect(await saveReport(params, totals, 1)).toEqual({ ok: true });

    const approval = { approverId: durabilityA.userId, requestId: "idem-req-1" };
    expect(await publishReport(params, approval)).toEqual({ ok: true });
    // Second publishReport sees final stage='published' and stops cleanly.
    expect(await publishReport(params, approval)).toEqual({ ok: false, outcome: "stopped", stage: "published" });

    // Confirm exactly one row exists for reportId and its summary is intact.
    const [countRow] = await readAsOwner(durabilityA.orgId, (q) =>
      q<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE org_id = $1 AND report_id = $2::uuid", [reportId]),
    );
    expect(countRow!.n).toBe(1);

    const status = await callOk<StatusData>("get_report_status", { reportId }, durabilityA);
    expect(status.data.stage).toBe("published");
    expect(status.data.summary!.orders).toBe(expected2026Orders);
    expect(status.data.summary!.revenue).toBe(expected2026Revenue);
  });

  it("expireReport and publishReport do not resurrect a cancelled report", async () => {
    const { reportId, params } = await insertReportRow(durabilityA, 2026);
    await beginReport(params);
    const page = await readPage(params, 1, null, 0);
    if (!page.ok) throw new Error("expected page read");
    await saveReport(params, computeReport(2026, [page.totals]), 1);
    await callOk<CancelledData>("cancel_sales_report", { reportId }, durabilityA);

    expect(await publishReport(params, { approverId: durabilityA.userId, requestId: "after-cancel" })).toEqual({
      ok: false,
      outcome: "stopped",
      stage: "cancelled",
    });
    expect(await expireReport(params)).toEqual({ ok: false, outcome: "stopped", stage: "cancelled" });

    const status = await callOk<StatusData>("get_report_status", { reportId }, durabilityA);
    expect(status.data.stage).toBe("cancelled");
  });
});

describe("authority at run time", () => {
  it("refuses to publish when the approver is demoted from admin to member between approval and publish", async () => {
    const starter = await joinedMember(authorityA, "member");
    const approver = await joinedMember(authorityA, "admin");

    const { reportId, params } = await insertReportRow(starter, 2026);
    await beginReport(params);
    const page = await readPage(params, 1, null, 0);
    if (!page.ok) throw new Error("expected page read");
    await saveReport(params, computeReport(2026, [page.totals]), 1);

    // Approver was an admin when approving, then gets demoted before publish-report runs.
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?")
      .bind(authorityA.orgId, approver.userId)
      .run();

    const result = await publishReport(params, { approverId: approver.userId, requestId: "demoted-req" });
    expect(result).toMatchObject({ ok: false, outcome: "refused" });
    if (result.ok || result.outcome !== "refused") throw new Error("expected refused");
    expect(result.reason).toMatch(/no longer an admin/);

    const status = await callOk<StatusData>("get_report_status", { reportId }, authorityA);
    expect(status.data).toMatchObject({ stage: "refused", finished: true, approvedByYou: false, summary: null });
    expect(status.data.reason).toMatch(/no longer an admin/);
  });

  it("refuses to publish when the approver is removed from the company before publish", async () => {
    const approver = await joinedMember(authorityA, "admin");
    const { reportId, params } = await insertReportRow(authorityA, 2026);
    await beginReport(params);
    const page = await readPage(params, 1, null, 0);
    if (!page.ok) throw new Error("expected page read");
    await saveReport(params, computeReport(2026, [page.totals]), 1);

    await callOk("remove_member", { email: approver.email }, authorityA);

    const result = await publishReport(params, { approverId: approver.userId, requestId: "removed-approver" });
    expect(result).toMatchObject({ ok: false, outcome: "refused" });
    if (result.ok || result.outcome !== "refused") throw new Error("expected refused");
    expect(result.reason).toMatch(/no longer a member/);

    const status = await callOk<StatusData>("get_report_status", { reportId }, authorityA);
    expect(status.data).toMatchObject({ stage: "refused", finished: true, summary: null });
  });

  it("refuses in a real Workflow run when the starter is removed before approval completes", async () => {
    const starter = await joinedMember(authorityA, "member");
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const { reportId } = (await callOk<StartedData>("start_sales_report", { year: 2026 }, starter)).data;
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      // Remove the starter while the report is waiting for approval.
      await callOk("remove_member", { email: starter.email }, authorityA);

      // Admin approves -> Workflow wakes up, re-checks starter in D1, refuses instead of publishing.
      await callOk<ApprovedData>("approve_report", { reportId }, authorityA);
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toMatchObject({
        outcome: "refused",
        reason: expect.stringMatching(/no longer a member/),
      });

      const status = await callOk<StatusData>("get_report_status", { reportId }, authorityA);
      expect(status.data).toMatchObject({ stage: "refused", finished: true, summary: null });
      expect(status.data.reason).toMatch(/no longer a member/);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("refuses a removed starter mid-run on the very next step (beginReport / readPage / saveReport)", async () => {
    const starter = await joinedMember(authorityA, "member");
    const { reportId, params } = await insertReportRow(starter, 2026);
    await beginReport(params);

    await callOk("remove_member", { email: starter.email }, authorityA);

    const next = await readPage(params, 1, null, 0);
    expect(next).toMatchObject({ ok: false, outcome: "refused" });
    const status = await callOk<StatusData>("get_report_status", { reportId }, authorityA);
    expect(status.data).toMatchObject({ stage: "refused", finished: true });
    expect(status.data.reason).toMatch(/reading page 1/);
  });

  it("refuses a non-admin member calling approve_report", async () => {
    const member = await joinedMember(authorityA, "member");
    const { reportId, params } = await insertReportRow(member, 2026);
    await beginReport(params);
    const page = await readPage(params, 1, null, 0);
    if (!page.ok) throw new Error("expected page read");
    await saveReport(params, computeReport(2026, [page.totals]), 1);

    const err = await callError("approve_report", { reportId }, member);
    expect(err).toMatch(/Only company admins can approve/);

    // Report remains untouched in awaiting_approval.
    const status = await callOk<StatusData>("get_report_status", { reportId }, member);
    expect(status.data.stage).toBe("awaiting_approval");
  });
});

describe("run isolation: across users and across companies", () => {
  it("another member in the same company cannot read, approve, or cancel a colleague's run; a company admin can", async () => {
    const member1 = await joinedMember(isolationA, "member");
    const member2 = await joinedMember(isolationA, "member");

    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const { reportId } = (await callOk<StartedData>("start_sales_report", { year: 2026 }, member1)).data;
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      // Member 2 cannot see Member 1's report by ID or as newest, cannot approve, cannot cancel.
      expect(await callError("get_report_status", { reportId }, member2)).toMatch(/No sales report with the ID/);
      expect(await callError("get_report_status", {}, member2)).toMatch(/no sales reports you can see/i);
      expect(await callError("approve_report", { reportId }, member2)).toMatch(/Only company admins can approve/);
      expect(await callError("cancel_sales_report", { reportId }, member2)).toMatch(/No sales report with the ID .* that you can cancel/);

      // Company admin CAN see Member 1's report (startedByYou: false) and cancel it.
      const asAdmin = await callOk<StatusData>("get_report_status", { reportId }, isolationA);
      expect(asAdmin.data).toMatchObject({ reportId, stage: "awaiting_approval", startedByYou: false });

      const cancelled = await callOk<CancelledData>("cancel_sales_report", { reportId }, isolationA);
      expect(cancelled.data.stage).toBe("cancelled");

      const afterCancel = await callOk<StatusData>("get_report_status", { reportId }, member1);
      expect(afterCancel.data.stage).toBe("cancelled");
      expect(afterCancel.data.reason).toMatch(/Cancelled by a company admin/);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("another company (shared or enterprise) cannot read, approve, or cancel a run even with its exact reportId", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const { reportId: sharedReportId } = (await callOk<StartedData>("start_sales_report", { year: 2026 }, isolationA)).data;
      const { reportId: entReportId } = (await callOk<StartedData>("start_sales_report", { year: 2026 }, enterpriseB)).data;

      const instances = await introspector.get();
      expect(instances).toHaveLength(2);
      await Promise.all(instances.map((i) => i.waitForStepResult({ name: "save-report" })));

      // Shared company C tries to read, approve, and cancel shared company A's run (even with smuggled orgId/userId).
      expect(await callError("get_report_status", { reportId: sharedReportId, orgId: isolationA.orgId, userId: isolationA.userId }, sharedC)).toMatch(
        /No sales report with the ID/,
      );
      expect(await callError("approve_report", { reportId: sharedReportId, orgId: isolationA.orgId }, sharedC)).toMatch(/No sales report with the ID/);
      expect(await callError("cancel_sales_report", { reportId: sharedReportId, orgId: isolationA.orgId }, sharedC)).toMatch(/No sales report with the ID/);

      // Shared company A tries to read, approve, and cancel enterprise company B's run.
      expect(await callError("get_report_status", { reportId: entReportId, orgId: enterpriseB.orgId }, isolationA)).toMatch(/No sales report with the ID/);
      expect(await callError("approve_report", { reportId: entReportId, orgId: enterpriseB.orgId }, isolationA)).toMatch(/No sales report with the ID/);
      expect(await callError("cancel_sales_report", { reportId: entReportId, orgId: enterpriseB.orgId }, isolationA)).toMatch(/No sales report with the ID/);

      // Enterprise company B tries to read, approve, and cancel shared company A's run.
      expect(await callError("get_report_status", { reportId: sharedReportId, orgId: isolationA.orgId }, enterpriseB)).toMatch(/No sales report with the ID/);
      expect(await callError("approve_report", { reportId: sharedReportId, orgId: isolationA.orgId }, enterpriseB)).toMatch(/No sales report with the ID/);
      expect(await callError("cancel_sales_report", { reportId: sharedReportId, orgId: isolationA.orgId }, enterpriseB)).toMatch(/No sales report with the ID/);

      // Both runs are completely untouched and still awaiting_approval for their owners.
      expect((await callOk<StatusData>("get_report_status", { reportId: sharedReportId }, isolationA)).data.stage).toBe("awaiting_approval");
      expect((await callOk<StatusData>("get_report_status", { reportId: entReportId }, enterpriseB)).data.stage).toBe("awaiting_approval");

      // Clean up both waiting instances.
      await callOk<CancelledData>("cancel_sales_report", { reportId: sharedReportId }, isolationA);
      await callOk<CancelledData>("cancel_sales_report", { reportId: entReportId }, enterpriseB);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("Workflow rejects invalid params or a mismatched reportId without touching Neon", async () => {
    const { reportId: realReportId } = await insertReportRow(isolationA, 2026);
    const badInstanceId = crypto.randomUUID();
    const instance = await introspectWorkflowInstance(env.SALES_REPORTS, badInstanceId);
    try {
      await env.SALES_REPORTS.create({
        id: badInstanceId,
        // Valid envelope, but reportId doesn't match event.instanceId!
        params: reportParams(envelopeFor(tenantFor(isolationA)), realReportId, 2026),
      });
      await instance.waitForStatus("errored");
      const err = await instance.getError();
      expect(err.message).toMatch(/NonRetryableError|not a valid sales-report request/);

      // The real report row was not touched at all (still in 'starting').
      const status = await callOk<StatusData>("get_report_status", { reportId: realReportId }, isolationA);
      expect(status.data.stage).toBe("starting");
    } finally {
      await instance.dispose();
    }
  }, 30_000);
});

describe("input validation and failed Workflow creation", () => {
  it("refuses a future calendar year without writing a report row", async () => {
    const futureYear = new Date().getUTCFullYear() + 1;
    const before = await readAsOwner(isolationA.orgId, (q) => q<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE org_id = $1"));
    const err = await callError("start_sales_report", { year: futureYear }, isolationA);
    expect(err).toMatch(new RegExp(`${futureYear} hasn't happened yet`));
    const after = await readAsOwner(isolationA.orgId, (q) => q<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE org_id = $1"));
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it("marks the report failed with a clear reason if Workflows create() fails", async () => {
    const brokenBinding = {
      create: async () => {
        throw new Error("Workflows unavailable");
      },
      createBatch: async () => {
        throw new Error("Workflows unavailable");
      },
      get: async () => {
        throw new Error("Workflows unavailable");
      },
    } as unknown as Workflow<ReportParams>;

    const handler = startSalesReportHandler(tenantFor(isolationA), brokenBinding);
    // Step 20: the handler takes the request context (for a cost confirmation, which the test plan never needs).
    const reply = await handler({ year: 2026 }, { mcpReq: {} } as unknown as ServerContext);
    expect("isError" in reply && reply.isError).toBe(true);
    const text = "content" in reply && Array.isArray(reply.content) ? ((reply.content[0] as { text?: string } | undefined)?.text ?? "") : "";
    expect(text).toMatch(/background job couldn't start/);

    const match = text.match(/ID ([0-9a-f-]{36})/i);
    expect(match).not.toBeNull();
    const reportId = match![1]!;

    const status = await callOk<StatusData>("get_report_status", { reportId }, isolationA);
    expect(status.data).toMatchObject({ reportId, stage: "failed", finished: true });
    expect(status.data.reason).toMatch(/Workflows was unavailable/);
  });

  it("approve_report rejects a report that is still starting (not yet awaiting_approval)", async () => {
    const { reportId } = await insertReportRow(isolationA, 2026);
    const reply = await callTool("approve_report", { reportId }, { token: isolationA.token });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/isn't finished yet/);
  });

  it("smuggled orgId on start_sales_report still writes only under the caller's own company", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const { reportId } = (await callOk<StartedData>("start_sales_report", { year: 2020, orgId: enterpriseB.orgId }, isolationA)).data;
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      // Enterprise B has zero rows with that reportId in its database.
      const client = await ownerClient("enterprise");
      try {
        const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE report_id = $1::uuid", [reportId]);
        expect(rows[0]!.n).toBe(0);
      } finally {
        await client.end();
      }
      await callOk<CancelledData>("cancel_sales_report", { reportId }, isolationA);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);
});
