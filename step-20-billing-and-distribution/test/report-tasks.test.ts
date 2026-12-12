import { introspectWorkflow } from "cloudflare:test";
import type { ServerContext } from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { generateOutput, statusOutput } from "../src/contracts/sales-report";
import { CONFIRM_INPUT_KEY, periodFromMonths, periodReportParams } from "../src/reports/params";
import { type FoundReport, type ReportWorkflow, sendConfirmation } from "../src/reports/runs";
import { INSERT_PERIOD_REPORT_SQL } from "../src/reports/sql";
import { applyConfirmation, askConfirmation, beginReport, confirmationTimedOut } from "../src/reports/steps";
import { forTenant } from "../src/db/client";
import { POLL_INTERVAL_MS, TASKS_EXTENSION_ID, TASK_TTL_MS } from "../src/tasks/protocol";
import type { TenantContext } from "../src/tenant/context";
import { envelopeFor } from "../src/tenant/keys";
import { generateSalesReportHandler } from "../src/tools/generate-sales-report";
import { WIDGET_PAGES } from "../src/ui/widgets.generated";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { ERAS, type Era, callTool, eraWithCapabilities, listTools, mcpRequest, rpc, textOf } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { ownerClient, readAsOwner } from "./owner-db";
import { enterpriseTenant, sharedTenant } from "./tenants";

// Step 14: MCP Tasks (`io.modelcontextprotocol/tasks`, SEP-2663) backed by the
// SalesReportWorkflow. Covers:
//   - generate_sales_report validation, capability negotiation, two-call
//     fallback above 12 months, annotations, TaskStatus widget _meta, failed start;
//   - full Tasks lifecycle (CreateTaskResult -> tasks/get -> tasks/update
//     input_required -> completed -> approve_report -> published), decline,
//     timeout expiration, and enterprise-tier routing;
//   - cancellation via tasks/cancel terminating the underlying Workflow instance,
//     plus terminal tasks (including awaiting_approval) staying unchanged;
//   - capability guard (-32021) and uniform Task not found (-32602);
//   - run-time authority checks (user removed while waiting in input_required on
//     both answer arrival and timeout; admin demoted mid-flight);
//   - tenant & user isolation across shared and enterprise companies.

const TASKS_ERA = eraWithCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
const TASKS_FORM_ERA = eraWithCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} }, elicitation: { form: {} } });

/** Step 20: the handler now takes the whole request context (for a cost confirmation the test plan never needs). */
const NO_REQUEST = { mcpReq: {} } as unknown as ServerContext;

const TASK_NOT_FOUND_ERROR = { code: -32602, message: "Failed to retrieve task: Task not found" };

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

/** Add a real Better Auth member or admin to `company` and sign them in to that company. */
async function joinedMember(company: TestCompany, role: "member" | "admin" = "member"): Promise<UserCompany & { email: string }> {
  const email = `task-${role}-${crypto.randomUUID()}@example.com`;
  const first = await connect({ name: `Task ${role}`, email });
  await auth.api.addMember({ body: { userId: first.userId, role, organizationId: company.orgId } });
  const connection = await connect({ email, existing: true, chooseCompany: company.orgId });
  expect(String(claimsOf(connection.accessToken).org_id)).toBe(company.orgId);
  const route = company.tier === "enterprise" ? enterpriseTenant(company.orgId) : sharedTenant(company.orgId);
  return { token: connection.accessToken, ...route, userId: connection.userId, role, email };
}

type TaskHandle = {
  resultType: "task";
  taskId: string;
  status: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  content?: unknown[];
};

type DetailedTaskReply = {
  resultType: "complete";
  taskId: string;
  status: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: Record<string, unknown> } }>;
  result?: { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
  error?: { code: number; message: string };
};

/** Call generate_sales_report as a Tasks client and assert the CreateTaskResult shape. */
async function startTask(
  company: TestCompany,
  args: Record<string, unknown>,
  era = TASKS_ERA,
): Promise<TaskHandle> {
  const reply = await callTool("generate_sales_report", args, { era, token: company.token });
  expect(reply.error, JSON.stringify(reply)).toBeUndefined();
  const handle = reply.result as unknown as TaskHandle;
  expect(handle.resultType, JSON.stringify(reply)).toBe("task");
  expect(handle.taskId).toMatch(/^[0-9a-f-]{36}$/i);
  expect(handle.status).toBe("working");
  expect(handle.ttlMs).toBe(TASK_TTL_MS);
  expect(handle.pollIntervalMs).toBe(POLL_INTERVAL_MS);
  expect(handle.content).toEqual([]);
  return handle;
}

const getTask = (company: TestCompany, taskId: string, era = TASKS_ERA, extra: Record<string, unknown> = {}) =>
  rpc<DetailedTaskReply>("tasks/get", { taskId, ...extra }, { era, name: taskId, token: company.token });

const updateTask = (
  company: TestCompany,
  taskId: string,
  inputResponses: Record<string, unknown>,
  era = TASKS_FORM_ERA,
  extra: Record<string, unknown> = {},
) => rpc<{ resultType: "complete" }>("tasks/update", { taskId, inputResponses, ...extra }, { era, name: taskId, token: company.token });

const cancelTask = (company: TestCompany, taskId: string, era = TASKS_ERA, extra: Record<string, unknown> = {}) =>
  rpc<{ resultType: "complete" }>("tasks/cancel", { taskId, ...extra }, { era, name: taskId, token: company.token });

let validationA: UserCompany;
let lifecycleA: UserCompany;
let cancelA: UserCompany;
let authorityA: UserCompany;
let isolationA: UserCompany;
let sharedC: UserCompany;
let enterpriseB: UserCompany;
let expected2026Orders: number;
let expected2026Revenue: number;

beforeAll(async () => {
  // Separate companies per describe group keep every user well under the 20/min write rate limit.
  const [a1, a2, a3, a4, a5, c, b] = await Promise.all([
    userWithCompany(true),
    userWithCompany(true),
    userWithCompany(true),
    userWithCompany(true),
    userWithCompany(true),
    userWithCompany(true),
    userWithEnterpriseCompany(true),
  ]);
  validationA = asUser(a1, "admin");
  lifecycleA = asUser(a2, "admin");
  cancelA = asUser(a3, "admin");
  authorityA = asUser(a4, "admin");
  isolationA = asUser(a5, "admin");
  sharedC = asUser(c, "admin");
  enterpriseB = asUser(b, "admin");

  // One extra marker order in enterpriseB's dedicated database so its task totals differ from shared companies.
  await inOwnerTransaction(async (client) => {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [enterpriseB.orgId]);
    const customer = (
      await client.query<{ customer_id: number }>("SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [enterpriseB.orgId])
    ).rows[0]!;
    const product = (
      await client.query<{ product_id: number }>("SELECT product_id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [enterpriseB.orgId])
    ).rows[0]!;
    const order = (
      await client.query<{ order_id: number }>(
        "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'ENT-TSK-1', $2, '2026-10-15') RETURNING order_id",
        [enterpriseB.orgId, customer.customer_id],
      )
    ).rows[0]!;
    await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 4, 12500)", [
      enterpriseB.orgId,
      order.order_id,
      product.product_id,
    ]);
  }, "enterprise");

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
}, 180_000);

describe("generate_sales_report: discovery, validation, fallback, and errors", () => {
  it("declares the Tasks extension in server/discover and exposes expected tool annotations and widget _meta", async () => {
    const discover = await rpc<{ capabilities: { extensions?: Record<string, unknown> } }>("server/discover", {}, { token: validationA.token });
    expect(discover.error).toBeUndefined();
    expect(discover.result?.capabilities?.extensions?.[TASKS_EXTENSION_ID]).toEqual({});

    const tools = (await listTools(ERAS[1], validationA.token)) as Array<{
      name: string;
      annotations?: Record<string, boolean>;
      outputSchema?: unknown;
      _meta?: Record<string, unknown>;
    }>;
    const gen = tools.find((t) => t.name === "generate_sales_report");
    expect(gen).toBeDefined();
    expect(gen!.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(gen!.outputSchema).toBeUndefined();
    expect((gen!._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri).toBe(WIDGET_PAGES["task-status"].uri);
    expect(gen!._meta?.["ui/resourceUri"]).toBe(WIDGET_PAGES["task-status"].uri);
  });

  it("rejects invalid periods without writing any report row", async () => {
    const now = new Date();
    const nextMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const futureMonth = nextMonthDate.toISOString().slice(0, 7);

    const before = (await readAsOwner(validationA.orgId, (q) => q<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE org_id = $1")))[0]!.n;

    expect(await callError("generate_sales_report", { from: "1999-12", to: "2000-01" }, validationA)).toMatch(/Reports start in 2000/);
    expect(await callError("generate_sales_report", { from: "2026-06", to: "2026-03" }, validationA)).toMatch(/is before "from"/);
    expect(await callError("generate_sales_report", { from: "2026-01", to: futureMonth }, validationA)).toMatch(/hasn't happened yet/);
    expect(await callError("generate_sales_report", { from: "2023-01", to: "2026-01" }, validationA)).toMatch(/37 months; a report covers at most 36/);

    // Invalid YYYY-MM format is rejected by Zod input schema as a protocol error (-32602).
    const badFormat = await callTool("generate_sales_report", { from: "2026-13", to: "2026-12" }, { token: validationA.token });
    expect(badFormat.error || badFormat.result?.isError).toBeTruthy();

    const after = (await readAsOwner(validationA.orgId, (q) => q<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE org_id = $1")))[0]!.n;
    expect(after).toBe(before);
  });

  it("returns an ordinary generateOutput result to a non-Tasks client, and hides that non-task row from tasks/get", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const reply = await callOk("generate_sales_report", { from: "2026-01", to: "2026-12" }, validationA);
      const parsed = generateOutput.parse(reply.data);
      expect(parsed).toMatchObject({ from: "2026-01", to: "2026-12", months: 12, stage: "starting" });

      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      // Step 13 fallback tool reads it with from/to.
      const status = await callOk("get_report_status", { reportId: parsed.reportId }, validationA);
      expect(statusOutput.parse(status.data)).toMatchObject({
        reportId: parsed.reportId,
        from: "2026-01",
        to: "2026-12",
        stage: "awaiting_approval",
      });

      // Even a Tasks client cannot reach a non-task row via tasks/get or tasks/cancel.
      expect((await getTask(validationA, parsed.reportId)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await cancelTask(validationA, parsed.reportId)).error).toEqual(TASK_NOT_FOUND_ERROR);

      await callOk("cancel_sales_report", { reportId: parsed.reportId }, validationA);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("uses the two-call fallback for >12 months when the client lacks Tasks or form elicitation", async () => {
    // Plain client without confirmLongPeriod -> isError, nothing started.
    const plainErr = await callError("generate_sales_report", { from: "2025-07", to: "2026-12" }, validationA);
    expect(plainErr).toMatch(/18 months, more than 12/);
    expect(plainErr).toMatch(/confirmLongPeriod: true/);

    // Tasks client WITHOUT form elicitation also gets the two-call fallback.
    const tasksNoForm = await callTool("generate_sales_report", { from: "2025-07", to: "2026-12" }, { era: TASKS_ERA, token: validationA.token });
    expect(tasksNoForm.result?.isError).toBe(true);
    expect(textOf(tasksNoForm)).toMatch(/confirmLongPeriod: true/);

    // Calling again with confirmLongPeriod: true starts the 18-month report immediately.
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const ok = await callOk("generate_sales_report", { from: "2025-07", to: "2026-12", confirmLongPeriod: true }, validationA);
      const parsed = generateOutput.parse(ok.data);
      expect(parsed).toMatchObject({ from: "2025-07", to: "2026-12", months: 18, stage: "starting" });

      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      const status = statusOutput.parse((await callOk("get_report_status", { reportId: parsed.reportId }, validationA)).data);
      expect(status.summary?.months).toHaveLength(18);
      expect(status.summary?.months[0]!.month).toBe("2025-07");
      expect(status.summary?.months[17]!.month).toBe("2026-12");

      await callOk("cancel_sales_report", { reportId: parsed.reportId }, validationA);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("refuses a removed caller both at /mcp (HTTP 403) and inside generateSalesReportHandler", async () => {
    const member = await joinedMember(validationA, "member");
    await callOk("remove_member", { email: member.email }, validationA);

    await expect(callTool("generate_sales_report", { from: "2026-01", to: "2026-06" }, { era: TASKS_ERA, token: member.token })).rejects.toThrow(/HTTP 403/);

    const handler = generateSalesReportHandler(tenantFor(member));
    const direct = await handler({ from: "2026-01", to: "2026-06" }, NO_REQUEST);
    expect("isError" in direct && direct.isError).toBe(true);
    const firstBlock = direct.content[0];
    expect(firstBlock && firstBlock.type === "text" ? firstBlock.text : "").toMatch(/no longer a member/);
  });

  it("marks the row failed with a clear reason if Workflows create() fails on generate_sales_report", async () => {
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
    } as unknown as ReportWorkflow;

    const handler = generateSalesReportHandler(tenantFor(validationA), brokenBinding);
    const reply = await handler({ from: "2026-01", to: "2026-06" }, NO_REQUEST);
    expect("isError" in reply && reply.isError).toBe(true);
    const block = reply.content[0];
    const text = block && block.type === "text" ? block.text : "";
    expect(text).toMatch(/background job couldn't start/);
    const reportId = text.match(/ID ([0-9a-f-]{36})/i)![1]!;

    const status = statusOutput.parse((await callOk("get_report_status", { reportId }, validationA)).data);
    expect(status).toMatchObject({ reportId, stage: "failed", finished: true });
    expect(status.reason).toMatch(/Workflows was unavailable/);
  });
});

describe("MCP Tasks lifecycle: working, input_required, update, completed, decline, timeout, enterprise", () => {
  it("runs a <=12 month task end to end through tasks/get and approve_report -> published", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(lifecycleA, { from: "2026-01", to: "2026-12" }, TASKS_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      const ready = await getTask(lifecycleA, handle.taskId);
      expect(ready.error).toBeUndefined();
      expect(ready.result).toMatchObject({
        resultType: "complete",
        taskId: handle.taskId,
        status: "completed",
      });
      const view = statusOutput.parse(ready.result!.result!.structuredContent);
      expect(view).toMatchObject({
        reportId: handle.taskId,
        from: "2026-01",
        to: "2026-12",
        stage: "awaiting_approval",
        ordersRead: expected2026Orders,
      });
      expect(view.summary!.orders).toBe(expected2026Orders);
      expect(view.summary!.revenue).toBe(expected2026Revenue);

      // Admin approves -> Workflow completes and tasks/get reflects published.
      await callOk("approve_report", { reportId: handle.taskId }, lifecycleA);
      await instance!.waitForStatus("complete");

      const published = await getTask(lifecycleA, handle.taskId);
      expect(published.result!.status).toBe("completed");
      expect(published.result!.statusMessage).toMatch(/published/i);
      const pubView = statusOutput.parse(published.result!.result!.structuredContent);
      expect(pubView).toMatchObject({ stage: "published", finished: true, approvedByYou: true });
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("pauses a >12 month task in input_required, continues on tasks/update accept, and builds all 18 months", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(lifecycleA, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);
      expect(handle.statusMessage).toMatch(/confirm the period/);

      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "ask-confirmation" });

      const waiting = await getTask(lifecycleA, handle.taskId, TASKS_FORM_ERA);
      expect(waiting.error).toBeUndefined();
      expect(waiting.result!.status).toBe("input_required");
      expect(waiting.result!.inputRequests?.[CONFIRM_INPUT_KEY]?.method).toBe("elicitation/create");
      expect(waiting.result!.inputRequests?.[CONFIRM_INPUT_KEY]?.params.message).toMatch(/18 months \(2025-07 to 2026-12\)/);

      // Unknown input key is ignored with an empty ack (task stays input_required).
      const ignored = await updateTask(lifecycleA, handle.taskId, { wrong_key: { action: "accept" } });
      expect(ignored.error).toBeUndefined();
      expect(ignored.result).toMatchObject({ resultType: "complete" });
      expect((await getTask(lifecycleA, handle.taskId)).result!.status).toBe("input_required");

      // Malformed confirm_period payload gets -32602.
      const bad = await updateTask(lifecycleA, handle.taskId, { [CONFIRM_INPUT_KEY]: "yes" });
      expect(bad.error?.code).toBe(-32602);

      // Valid accept with confirm: true resumes the Workflow.
      const ack = await updateTask(lifecycleA, handle.taskId, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } });
      expect(ack.error).toBeUndefined();
      expect(ack.result).toMatchObject({ resultType: "complete" });

      await instance!.waitForStepResult({ name: "save-report" });

      const done = await getTask(lifecycleA, handle.taskId);
      expect(done.result!.status).toBe("completed");
      const [periodTotals] = await readAsOwner(lifecycleA.orgId, (q) =>
        q<{ orders: number }>(
          `SELECT count(DISTINCT order_id)::int AS orders
             FROM orders
            WHERE org_id = $1 AND order_date >= '2025-07-01' AND order_date < '2027-01-01'`,
        ),
      );
      const view = statusOutput.parse(done.result!.result!.structuredContent);
      expect(view.summary!.from).toBe("2025-07");
      expect(view.summary!.to).toBe("2026-12");
      expect(view.summary!.months).toHaveLength(18);
      expect(view.summary!.orders).toBe(periodTotals!.orders);

      // Subsequent tasks/update on non-confirming task is ignored with an ack.
      expect((await updateTask(lifecycleA, handle.taskId, { [CONFIRM_INPUT_KEY]: { action: "decline" } })).result).toMatchObject({ resultType: "complete" });

      await callOk("cancel_sales_report", { reportId: handle.taskId }, lifecycleA);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("cancels the task without reading any orders when the user declines in tasks/update", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(lifecycleA, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "ask-confirmation" });

      const ack = await updateTask(lifecycleA, handle.taskId, { [CONFIRM_INPUT_KEY]: { action: "decline" } });
      expect(ack.result).toMatchObject({ resultType: "complete" });

      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toMatchObject({ outcome: "stopped", why: expect.stringMatching(/cancelled/) });

      const cancelled = await getTask(lifecycleA, handle.taskId);
      expect(cancelled.result!.status).toBe("cancelled");
      expect(cancelled.result!.statusMessage).toMatch(/chose not to build the 18-month report/);

      const status = statusOutput.parse((await callOk("get_report_status", { reportId: handle.taskId }, lifecycleA)).data);
      expect(status).toMatchObject({ stage: "cancelled", pagesRead: 0, ordersRead: 0, summary: null });
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("expires a task when wait-for-confirmation times out and returns completed with isError: true", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait-for-confirmation" });
      });

      const handle = await startTask(lifecycleA, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toEqual({ outcome: "expired" });

      const expired = await getTask(lifecycleA, handle.taskId);
      expect(expired.result!.status).toBe("completed");
      expect(expired.result!.result?.isError).toBe(true);
      expect(expired.result!.statusMessage).toMatch(/No one confirmed the 18-month report in time/);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("routes an enterprise company's task to its dedicated database and returns enterprise totals", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(enterpriseB, { from: "2026-01", to: "2026-12" }, TASKS_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      const done = await getTask(enterpriseB, handle.taskId);
      expect(done.result!.status).toBe("completed");
      const view = statusOutput.parse(done.result!.result!.structuredContent);
      expect(view.summary!.orders).toBe(expected2026Orders + 1);
      expect(view.summary!.revenue).toBe(expected2026Revenue + 50_000);

      await callOk("cancel_sales_report", { reportId: handle.taskId }, enterpriseB);
    } finally {
      await introspector.dispose();
    }
  }, 60_000);
});

describe("cancellation and capability enforcement", () => {
  it("tasks/cancel terminates the Workflow run while confirming and leaves status cancelled", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(cancelA, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "ask-confirmation" });

      const ack = await cancelTask(cancelA, handle.taskId);
      expect(ack.error).toBeUndefined();
      expect(ack.result).toMatchObject({ resultType: "complete" });

      // Prove the underlying Cloudflare Workflow instance was actually terminated.
      await instance!.waitForStatus("terminated");

      const cancelled = await getTask(cancelA, handle.taskId);
      expect(cancelled.result!.status).toBe("cancelled");
      expect(cancelled.result!.statusMessage).toMatch(/Cancelled by the person who started it/);

      // Second tasks/cancel on already-cancelled task is an idempotent no-op ack.
      expect((await cancelTask(cancelA, handle.taskId)).result).toMatchObject({ resultType: "complete" });
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("tasks/cancel is a no-op ack on awaiting_approval (terminal task), while cancel_sales_report still stops it", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(cancelA, { from: "2026-01", to: "2026-12" }, TASKS_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "save-report" });

      // awaiting_approval is a completed task, so tasks/cancel leaves it intact.
      expect((await cancelTask(cancelA, handle.taskId)).result).toMatchObject({ resultType: "complete" });
      const stillReady = statusOutput.parse((await callOk("get_report_status", { reportId: handle.taskId }, cancelA)).data);
      expect(stillReady.stage).toBe("awaiting_approval");

      // Step 13's cancel_sales_report CAN still cancel a report awaiting approval.
      await callOk("cancel_sales_report", { reportId: handle.taskId }, cancelA);
      await instance!.waitForStatus("terminated");
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("refuses tasks/get, tasks/update, and tasks/cancel with -32021 when the client did not declare Tasks", async () => {
    const rawRpc = async (method: string, params: Record<string, unknown>, era: Era, name: string, token: string) => {
      const response = await exports.default.fetch(
        mcpRequest(method, { jsonrpc: "2.0", id: 1, method, params: { ...params, ...(era.meta ? { _meta: era.meta } : {}) } }, era, name, token),
      );
      const raw = await response.text();
      const jsonText = response.headers.get("content-type")?.includes("text/event-stream")
        ? raw.split("\n").find((line) => line.startsWith("data: "))!.slice("data: ".length)
        : raw;
      const body = JSON.parse(jsonText) as { error?: { code: number; message: string; data?: Record<string, unknown> } };
      return { status: response.status, body };
    };

    const someId = "00000000-0000-4000-8000-000000000000";
    for (const era of [ERAS[0], ERAS[1]]) {
      const g = await rawRpc("tasks/get", { taskId: someId }, era, someId, cancelA.token);
      expect(g.body.error?.code, `get ${era.era}`).toBe(-32021);
      expect(g.body.error?.message).toMatch(/io\.modelcontextprotocol\/tasks/);

      const u = await rawRpc("tasks/update", { taskId: someId, inputResponses: {} }, era, someId, cancelA.token);
      expect(u.body.error?.code, `update ${era.era}`).toBe(-32021);

      const c = await rawRpc("tasks/cancel", { taskId: someId }, era, someId, cancelA.token);
      expect(c.body.error?.code, `cancel ${era.era}`).toBe(-32021);
    }

    // With capability: malformed ID and nonexistent UUID produce identical -32602 Task not found.
    expect((await getTask(cancelA, "not-a-uuid")).error).toEqual(TASK_NOT_FOUND_ERROR);
    expect((await getTask(cancelA, someId)).error).toEqual(TASK_NOT_FOUND_ERROR);
    expect((await cancelTask(cancelA, "not-a-uuid")).error).toEqual(TASK_NOT_FOUND_ERROR);
    expect((await updateTask(cancelA, "not-a-uuid", {})).error).toEqual(TASK_NOT_FOUND_ERROR);
  });
});

describe("authority at run time (removed starter in input_required, demoted admin)", () => {
  it("cancels the task instead of continuing when the starter is removed while waiting in input_required and an answer arrives", async () => {
    const starter = await joinedMember(authorityA, "member");
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(starter, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "ask-confirmation" });

      // Remove the starter while the task sits in input_required.
      await callOk("remove_member", { email: starter.email }, authorityA);

      // Even if a confirmation event was already in flight for that user, check-confirmation
      // re-checks D1 and cancels the task instead of reading any orders.
      const fakeFound = { report_id: handle.taskId } as FoundReport;
      const delivered = await sendConfirmation(fakeFound, { userId: starter.userId, requestId: "in-flight", confirmed: true });
      expect(delivered).toBe(true);

      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toMatchObject({ outcome: "stopped", why: expect.stringMatching(/cancelled/) });

      // Admin inspects the task: cancelled with the exact removal reason, 0 orders read.
      const after = await getTask(authorityA, handle.taskId);
      expect(after.result!.status).toBe("cancelled");
      expect(after.result!.statusMessage).toMatch(/removed from the company while it waited for their confirmation/);

      const status = statusOutput.parse((await callOk("get_report_status", { reportId: handle.taskId }, authorityA)).data);
      expect(status).toMatchObject({ stage: "cancelled", pagesRead: 0, ordersRead: 0, summary: null });
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("cancels (rather than expires) when confirmation times out after the starter was removed, and rejects forged userId", async () => {
    const starter = await joinedMember(authorityA, "member");
    const period = periodFromMonths("2025-07", "2026-12");
    const reportId = crypto.randomUUID();
    await forTenant(
      starter,
      (q) => q(INSERT_PERIOD_REPORT_SQL, [reportId, starter.userId, 2025, period.start, period.end, true]),
      { write: true },
    );
    const params = periodReportParams(envelopeFor(tenantFor(starter)), reportId, period, true);
    expect(await beginReport(params)).toEqual({ ok: true });
    expect(await askConfirmation(params)).toEqual({ ok: true });

    await callOk("remove_member", { email: starter.email }, authorityA);

    // Timeout after starter removal cancels with the removal reason rather than expiring.
    const timedOut = await confirmationTimedOut(params);
    expect(timedOut).toEqual({ ok: false, outcome: "stopped", stage: "cancelled" });
    const afterTimeout = await getTask(authorityA, reportId);
    expect(afterTimeout.result!.status).toBe("cancelled");
    expect(afterTimeout.result!.statusMessage).toMatch(/removed from the company while it waited for their confirmation/);

    // Direct check of applyConfirmation with mismatched userId (cannot forge another user's answer).
    const starter2 = await joinedMember(authorityA, "member");
    const reportId2 = crypto.randomUUID();
    await forTenant(
      starter2,
      (q) => q(INSERT_PERIOD_REPORT_SQL, [reportId2, starter2.userId, 2025, period.start, period.end, true]),
      { write: true },
    );
    const params2 = periodReportParams(envelopeFor(tenantFor(starter2)), reportId2, period, true);
    await beginReport(params2);
    await askConfirmation(params2);
    const forged = await applyConfirmation(params2, { userId: authorityA.userId, requestId: "forged", confirmed: true });
    expect(forged).toEqual({ ok: false, outcome: "stopped", stage: "cancelled" });
    expect((await getTask(authorityA, reportId2)).result!.status).toBe("cancelled");
    expect((await getTask(authorityA, reportId2)).result!.statusMessage).toMatch(/confirmation could not be read/);
  }, 60_000);

  it("revokes colleague task visibility and cancellation immediately when an admin is demoted to member", async () => {
    const starter = await joinedMember(authorityA, "member");
    const secondAdmin = await joinedMember(authorityA, "admin");
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(starter, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "ask-confirmation" });

      // While admin, secondAdmin can read starter's task.
      expect((await getTask(secondAdmin, handle.taskId)).result?.status).toBe("input_required");

      // Demote secondAdmin -> member in D1.
      await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?")
        .bind(authorityA.orgId, secondAdmin.userId)
        .run();

      // Immediately loses access to starter's task for both get and cancel (identical Task not found).
      expect((await getTask(secondAdmin, handle.taskId)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await cancelTask(secondAdmin, handle.taskId)).error).toEqual(TASK_NOT_FOUND_ERROR);

      // Clean up.
      await cancelTask(authorityA, handle.taskId);
      await instance!.waitForStatus("terminated");
    } finally {
      await introspector.dispose();
    }
  }, 60_000);
});

describe("task isolation: across users in the same company and across companies", () => {
  it("a member cannot get, update, or cancel a colleague's task; an admin can get and cancel, but CANNOT tasks/update", async () => {
    const member1 = await joinedMember(isolationA, "member");
    const member2 = await joinedMember(isolationA, "member");
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const handle = await startTask(member1, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStepResult({ name: "ask-confirmation" });

      // Colleague (member2) gets uniform -32602 Task not found for all three methods.
      expect((await getTask(member2, handle.taskId)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await updateTask(member2, handle.taskId, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } })).error).toEqual(
        TASK_NOT_FOUND_ERROR,
      );
      expect((await cancelTask(member2, handle.taskId)).error).toEqual(TASK_NOT_FOUND_ERROR);

      // Company admin CAN read the task (statusMessage explains only the starter can answer)...
      const asAdmin = await getTask(isolationA, handle.taskId);
      expect(asAdmin.error).toBeUndefined();
      expect(asAdmin.result!.status).toBe("input_required");
      expect(asAdmin.result!.statusMessage).toMatch(/only they can answer/);

      // ...CANNOT answer tasks/update for member1 (gets identical -32602 Task not found)...
      const adminUpdate = await updateTask(isolationA, handle.taskId, { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } });
      expect(adminUpdate.error).toEqual(TASK_NOT_FOUND_ERROR);

      // ...and CAN cancel it, which terminates member1's Workflow run.
      expect((await cancelTask(isolationA, handle.taskId)).result).toMatchObject({ resultType: "complete" });
      await instance!.waitForStatus("terminated");
      expect((await getTask(member1, handle.taskId)).result!.status).toBe("cancelled");
    } finally {
      await introspector.dispose();
    }
  }, 60_000);

  it("another company (shared or enterprise) gets -32602 Task not found from tasks/get, tasks/update, and tasks/cancel", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      const sharedTask = await startTask(isolationA, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);
      const entTask = await startTask(enterpriseB, { from: "2025-07", to: "2026-12" }, TASKS_FORM_ERA);

      const instances = await introspector.get();
      expect(instances).toHaveLength(2);
      await Promise.all(instances.map((i) => i.waitForStepResult({ name: "ask-confirmation" })));

      const accept = { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } };

      // Shared C -> Shared A's task (with smuggled orgId & userId)
      const smuggleA = { orgId: isolationA.orgId, userId: isolationA.userId };
      expect((await getTask(sharedC, sharedTask.taskId, TASKS_ERA, smuggleA)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await updateTask(sharedC, sharedTask.taskId, accept, TASKS_FORM_ERA, smuggleA)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await cancelTask(sharedC, sharedTask.taskId, TASKS_ERA, smuggleA)).error).toEqual(TASK_NOT_FOUND_ERROR);

      // Shared A -> Enterprise B's task
      const smuggleB = { orgId: enterpriseB.orgId, userId: enterpriseB.userId };
      expect((await getTask(isolationA, entTask.taskId, TASKS_ERA, smuggleB)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await updateTask(isolationA, entTask.taskId, accept, TASKS_FORM_ERA, smuggleB)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await cancelTask(isolationA, entTask.taskId, TASKS_ERA, smuggleB)).error).toEqual(TASK_NOT_FOUND_ERROR);

      // Enterprise B -> Shared A's task
      expect((await getTask(enterpriseB, sharedTask.taskId, TASKS_ERA, smuggleA)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await updateTask(enterpriseB, sharedTask.taskId, accept, TASKS_FORM_ERA, smuggleA)).error).toEqual(TASK_NOT_FOUND_ERROR);
      expect((await cancelTask(enterpriseB, sharedTask.taskId, TASKS_ERA, smuggleA)).error).toEqual(TASK_NOT_FOUND_ERROR);

      // Neither task was touched: both remain input_required for their owners.
      expect((await getTask(isolationA, sharedTask.taskId)).result!.status).toBe("input_required");
      expect((await getTask(enterpriseB, entTask.taskId)).result!.status).toBe("input_required");

      // Confirm enterprise database never received isolationA's task row.
      const client = await ownerClient("enterprise");
      try {
        const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM reports WHERE report_id = $1::uuid", [sharedTask.taskId]);
        expect(rows[0]!.n).toBe(0);
      } finally {
        await client.end();
      }

      // Clean up both waiting instances.
      await cancelTask(isolationA, sharedTask.taskId);
      await cancelTask(enterpriseB, entTask.taskId);
      await Promise.all(instances.map((i) => i.waitForStatus("terminated")));
    } finally {
      await introspector.dispose();
    }
  }, 60_000);
});
