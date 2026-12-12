import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import casesJson from "../evals/cases.json";
import { connectorCases, parseCases, score, toServerTools } from "../scripts/lib/evals";
import { auth } from "../src/auth/auth";
import { EVENTS_DLQ, EVENTS_QUEUE, type DeliverMessage } from "../src/events/messages";
import { IMPORT_DLQ, IMPORT_QUEUE } from "../src/imports/messages";
import { TRACE_ID } from "../src/observability/trace";
import { reportParams } from "../src/reports/params";
import { SalesReportWorkflow } from "../src/reports/workflow";
import { type TestCompany, callOk, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { type Importer, deliver, prepareImport, statusOf, validLines } from "./imports";
import { ERAS, callTool, eraWithCapabilities, rpc } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// Step 17 integration tests over /mcp, Queues, and Workflows:
//   - Two isolated test users in separate companies (shared + enterprise) plus
//     a regular member in the shared company
//   - End-to-end log redaction (no secrets, tokens, emails, arguments or results)
//   - One audit line per tool call with exact errorType and traceId, and none
//     when rejected before the handler
//   - Trace context carried and strictly validated across queue messages and
//     Workflow runs, with zero cross-tenant authority from trace fields
//   - Exactly one metric data point per tool call / valid queue message, zero
//     for malformed queue envelopes, and zero per Workflow step or replay
//   - Live verification of all 30 eval cases in evals/cases.json against the
//     server's real tools/list definitions, schemas, readOnlyHint, and widgets

const vars = env as unknown as Record<string, unknown>;
const withUser = (company: TestCompany): Importer => ({ ...company, userId: String(claimsOf(company.token).sub) });
const callNoConfirm = (tool: string, args: Record<string, unknown>, user: TestCompany) =>
  callTool(tool, args, { token: user.token, confirm: false });

type CapturedDataPoint = {
  blobs?: string[];
  doubles?: number[];
  indexes?: string[];
};

/** Capture every console line and every Analytics Engine data point emitted during `work`. */
async function observeDuring<T>(work: () => Promise<T>): Promise<{ result: T; lines: string[]; events: Record<string, unknown>[]; points: CapturedDataPoint[] }> {
  const lines: string[] = [];
  const points: CapturedDataPoint[] = [];
  const savedMetrics = vars.TOOL_METRICS;
  vars.TOOL_METRICS = {
    writeDataPoint(dp: CapturedDataPoint) {
      points.push(dp);
    },
  };
  const spies = (["log", "info", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" "))),
  );
  try {
    const result = await work();
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    return { result, lines, events, points };
  } finally {
    for (const spy of spies) spy.mockRestore();
    vars.TOOL_METRICS = savedMetrics;
  }
}

async function waitForReportStage(company: TestCompany, reportId: string, stages: string[]): Promise<Record<string, unknown>> {
  for (let i = 0; i < 80; i++) {
    const { data } = await callOk<Record<string, unknown>>("get_report_status", { reportId }, company);
    if (stages.includes(String(data.stage))) return data;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Report ${reportId} did not reach ${stages.join("/")}`);
}

let alice: Importer; // shared-tier admin
let aliceMember: Importer; // regular member in alice's company (with stockroom:admin scope on token, member role in D1)
let bob: Importer; // enterprise-tier admin in a separate dedicated database
let aliceCustomers: string[];
let aliceProducts: string[];

beforeAll(async () => {
  const [a, b] = await Promise.all([userWithCompany(true), userWithEnterpriseCompany(true)]);
  alice = withUser(a);
  bob = withUser(b);

  const memberEmail = `step17-member-${crypto.randomUUID()}@example.com`;
  const signedUp = await connect({ email: memberEmail });
  await auth.api.addMember({ body: { userId: signedUp.userId, role: "member", organizationId: alice.orgId } });
  const connected = await connect({ email: memberEmail, existing: true, chooseCompany: alice.orgId });
  aliceMember = { token: connected.accessToken, ...sharedTenant(alice.orgId), userId: connected.userId };

  [aliceCustomers, aliceProducts] = await readAsOwner(alice.orgId, async (q) => [
    (await q<{ email: string }>("SELECT cu.email FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 3")).map((r) => r.email),
    (await q<{ name: string }>("SELECT p.name FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 3")).map((r) => r.name),
  ]);
}, 120_000);

// ================================================================ two-user MCP isolation + telemetry isolation

describe("two-user MCP isolation and telemetry tenant separation", () => {
  it("isolates data, audit lines, and Analytics Engine indexes between shared-tier Alice and enterprise-tier Bob", async () => {
    const markerProduct = aliceProducts[0]!;
    await callOk("add_to_draft", { product: markerProduct, quantity: 3 }, alice);

    const { events, points } = await observeDuring(async () => {
      const aWho = (await callOk<{ company: string; role: string }>("who_am_i", {}, alice)).data;
      const bWho = (await callOk<{ company: string; role: string }>("who_am_i", {}, bob)).data;
      expect(alice.orgId).not.toBe(bob.orgId);
      expect(aWho.role).toBe("admin");
      expect(bWho.role).toBe("admin");

      const aOrders = (await callOk<{ orders: Array<{ order_no: string }> }>("list_orders", { limit: 5 }, alice)).data;
      const bDraft = (await callOk<{ empty: boolean; lines: unknown[] }>("view_draft", {}, bob)).data;
      expect(aOrders.orders.length).toBeGreaterThan(0);
      expect(bDraft.empty).toBe(true);
      expect(bDraft.lines).toEqual([]);
    });

    const audits = events.filter((e) => e.event === "audit");
    expect(audits).toHaveLength(4);
    expect(audits.map((a) => [a.tool, a.orgId, a.userId])).toEqual([
      ["who_am_i", alice.orgId, alice.userId],
      ["who_am_i", bob.orgId, bob.userId],
      ["list_orders", alice.orgId, alice.userId],
      ["view_draft", bob.orgId, bob.userId],
    ]);

    expect(points).toHaveLength(4);
    expect(points[0]).toMatchObject({ blobs: ["tool", "who_am_i", "ok", "", "shared"], indexes: [alice.orgId] });
    expect(points[1]).toMatchObject({ blobs: ["tool", "who_am_i", "ok", "", "enterprise"], indexes: [bob.orgId] });
    expect(points[2]).toMatchObject({ blobs: ["tool", "list_orders", "ok", "", "shared"], indexes: [alice.orgId] });
    expect(points[3]).toMatchObject({ blobs: ["tool", "view_draft", "ok", "", "enterprise"], indexes: [bob.orgId] });

    // No metric point ever carries a userId in blobs or indexes.
    const serializedPoints = JSON.stringify(points);
    expect(serializedPoints).not.toContain(alice.userId);
    expect(serializedPoints).not.toContain(bob.userId);
  });
});

// ================================================================ end-to-end log redaction & audit errorType/traceId

describe("audit lines, errorType classification, and zero-leak log redaction over /mcp", () => {
  it("emits one audit line with exact errorType and traceId per handler call, and zero secrets, tokens, emails, args or results", async () => {
    const argProbe = `secret-arg-probe-${crypto.randomUUID()}`;
    const tasksEra = eraWithCapabilities({ extensions: { "io.modelcontextprotocol/tasks": {} } });

    const savedLimit = vars.CALL_LIMIT;
    const throttledUser = withUser(await userWithCompany(false));

    const { lines, events, points } = await observeDuring(async () => {
      // 1. ok -> errorType: null
      await callNoConfirm("list_orders", { customer: argProbe, limit: 2 }, alice);
      // 2. member list returns real member @example.com emails in tool result -> must never appear in logs
      await callNoConfirm("list_company_members", {}, alice);
      // 3. confirmation_needed -> errorType: "confirmation_needed"
      await callNoConfirm("update_company_settings", { currency: "AED" }, alice);
      // 4. domain refusal -> outcome: "error", errorType: "refused"
      await callNoConfirm("get_order", { orderNo: "INV-999999" }, alice);
      // 5. role refusal (member calling admin tool) -> outcome: "error", errorType: "forbidden"
      await callNoConfirm("invite_member", { email: "newhire@example.com", role: "member" }, aliceMember);
      // 6. task creation -> outcome: "task_created", errorType: null
      const taskReply = await callTool("generate_sales_report", { from: "2026-01", to: "2026-02" }, { token: alice.token, era: tasksEra, confirm: false });
      const taskId = ((taskReply.result as unknown as { taskId?: string })?.taskId) ?? "";
      expect(taskId).toMatch(/^[0-9a-f-]{36}$/);
      await rpc("tasks/cancel", { taskId }, { token: alice.token, era: tasksEra, name: taskId });

      // 7. rate_limited -> outcome: "error", errorType: "rate_limited"
      vars.CALL_LIMIT = "1";
      try {
        await callNoConfirm("who_am_i", {}, throttledUser);
        await callNoConfirm("who_am_i", {}, throttledUser);
      } finally {
        vars.CALL_LIMIT = savedLimit;
      }
    });

    // Every logged line must be single-line JSON with an event name; audit lines also carry an ISO `at` timestamp.
    expect(lines.length).toBeGreaterThanOrEqual(8);
    for (const raw of lines) {
      expect(raw).not.toContain("\n");
      const obj = JSON.parse(raw) as Record<string, unknown>;
      expect(typeof obj.event).toBe("string");
      if (obj.event === "audit") expect(Date.parse(String(obj.at))).not.toBeNaN();
    }

    // Zero secrets, tokens, emails, arguments, or tool results in ANY log line.
    const joined = lines.join("\n");
    const authSecret = String(vars.BETTER_AUTH_SECRET ?? "");
    const confirmSecret = String(vars.CONFIRM_SECRET ?? "");
    if (authSecret.length >= 8) expect(joined).not.toContain(authSecret);
    if (confirmSecret.length >= 8) expect(joined).not.toContain(confirmSecret);
    expect(joined).not.toContain(alice.token);
    expect(joined).not.toContain(aliceMember.token);
    expect(joined).not.toContain(throttledUser.token);
    expect(joined).not.toContain(argProbe);
    expect(joined).not.toContain("AED");
    expect(joined).not.toContain("INV-999999");
    expect(joined).not.toContain("newhire@example.com");
    expect(joined).not.toMatch(/[A-Za-z0-9._%+-]{2,}@example\.com/);

    const audits = events.filter((e) => e.event === "audit");
    expect(audits.map((a) => [a.tool, a.outcome, a.errorType])).toEqual([
      ["list_orders", "ok", null],
      ["list_company_members", "ok", null],
      ["update_company_settings", "confirmation_needed", "confirmation_needed"],
      ["get_order", "error", "refused"],
      ["invite_member", "error", "forbidden"],
      ["generate_sales_report", "task_created", null],
      ["who_am_i", "ok", null],
      ["who_am_i", "rate_limited", "rate_limited"],
    ]);

    for (const a of audits) {
      expect(Object.keys(a).sort()).toEqual([
        "at",
        "clientId",
        "errorType",
        "event",
        "ms",
        "orgId",
        "outcome",
        "requestId",
        "scope",
        "tool",
        "traceId",
        "userId",
      ]);
      expect(a.traceId === null || TRACE_ID.test(String(a.traceId))).toBe(true);
    }

    // Exactly 1 "tool" metric data point per tool call that reached the guard (8 tool calls; tasks/cancel is a method, not tools/call).
    expect(points).toHaveLength(8);
    expect(points.map((p) => [p.blobs?.[0], p.blobs?.[1], p.blobs?.[2], p.blobs?.[3]])).toEqual([
      ["tool", "list_orders", "ok", ""],
      ["tool", "list_company_members", "ok", ""],
      ["tool", "update_company_settings", "confirmation_needed", "confirmation_needed"],
      ["tool", "get_order", "error", "refused"],
      ["tool", "invite_member", "error", "forbidden"],
      ["tool", "generate_sales_report", "task_created", ""],
      ["tool", "who_am_i", "ok", ""],
      ["tool", "who_am_i", "rate_limited", "rate_limited"],
    ]);
  }, 120_000);

  it("writes zero audit lines and zero tool metrics when a call is rejected before the handler (bad schema, unknown tool, or HTTP 403 scope)", async () => {
    const readOnlyConn = await connect({ scope: "openid stockroom:read" });

    const { events, points } = await observeDuring(async () => {
      // 1. Unknown tool -> JSON-RPC -32602
      const unknown = await rpc("tools/call", { name: "does_not_exist", arguments: {} }, { token: alice.token, name: "does_not_exist" });
      expect(unknown.error?.code).toBe(-32602);

      // 2. Invalid input schema -> rejected by SDK schema validation before guarded handler runs
      const badArgs = await rpc<{ isError?: boolean }>("tools/call", { name: "get_order", arguments: { orderNo: "not valid spaces!" } }, { token: alice.token, name: "get_order" });
      expect(Boolean(badArgs.error || badArgs.result?.isError)).toBe(true);

      // 3. Missing OAuth scope -> HTTP 403 before handler
      await expect(
        callTool("update_company_settings", { currency: "USD" }, { token: readOnlyConn.accessToken, era: ERAS[1] }),
      ).rejects.toThrow(/HTTP 403/);
    });

    expect(events.filter((e) => e.event === "audit")).toEqual([]);
    expect(points).toEqual([]);
  });
});

// ================================================================ queue & Workflow trace propagation + metrics rules

describe("trace propagation and metric counts across Queues and Cloudflare Workflows", () => {
  const sampleTrace = {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
  };

  it("carries trace context through order-import queue messages, emits 1 queue metric per valid envelope, 0 for invalid, and leaks no CSV rows to logs", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(2, aliceCustomers, aliceProducts), "step17-traced-import");
    expect(messages).toHaveLength(1);
    const tracedMsg = {
      ...messages[0]!,
      envelope: { ...messages[0]!.envelope, trace: sampleTrace },
    };
    const badTraceMsg = {
      ...messages[0]!,
      envelope: { ...messages[0]!.envelope, trace: { traceId: "BAD-UPPERCASE", spanId: "123" } },
    };
    // Forged cross-company message: Bob's envelope carrying Alice's traceId and Alice's importId.
    const cleanForged = {
      ...messages[0]!,
      envelope: { orgId: bob.orgId, userId: bob.userId, requestId: "forged-req", trace: sampleTrace },
    };

    const bobOrdersBefore = await readAsOwner(bob.orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1"))[0]!.n);

    const { lines, events, points } = await observeDuring(async () => {
      await deliver([tracedMsg, badTraceMsg, cleanForged], { queue: IMPORT_QUEUE });
    });

    const st = await statusOf(alice, importId);
    expect(st).toMatchObject({ status: "finished", imported: 2, failed: 0 });

    // Bob's company got 0 orders from the forged message carrying Alice's trace.
    const bobOrdersAfter = await readAsOwner(bob.orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1"))[0]!.n);
    expect(bobOrdersAfter).toBe(bobOrdersBefore);

    // 2 valid-envelope messages (tracedMsg -> processed, cleanForged -> not_found) wrote 2 queue metrics;
    // 1 invalid-envelope message (badTraceMsg -> bad_message) wrote 0 metrics!
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({
      blobs: ["queue", IMPORT_QUEUE, "processed", "", ""],
      indexes: [alice.orgId],
    });
    expect(points[1]).toMatchObject({
      blobs: ["queue", IMPORT_QUEUE, "not_found", "", ""],
      indexes: [bob.orgId],
    });

    // Neither customer emails nor product names from CSV rows appear in queue consumer logs.
    const joined = lines.join("\n");
    for (const email of aliceCustomers) expect(joined).not.toContain(email);
    for (const prod of aliceProducts) expect(joined).not.toContain(prod);
    expect(events.filter((e) => e.event === "import_batch")).toHaveLength(3);
  }, 60_000);

  it("carries trace context through events queue and DLQ messages, emitting 1 queue metric per valid envelope and 0 for invalid envelopes", async () => {
    const validEventMsg: DeliverMessage = {
      v: 1,
      envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "req-ev-1", trace: sampleTrace },
      subscriptionId: `sub_${"a".repeat(32)}`,
      seq: "1",
      webhookId: "msg_step17_1",
    };
    const malformedEventMsg = {
      v: 1,
      envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "req-ev-bad", trace: { ...sampleTrace, smuggled: "nope" } },
      subscriptionId: `sub_${"a".repeat(32)}`,
      seq: "1",
      webhookId: "msg_step17_bad",
    };
    const { messages: dlqImports } = await prepareImport(alice, validLines(1, aliceCustomers, aliceProducts), "step17-dlq");
    const validDlqImport = {
      ...dlqImports[0]!,
      importId: crypto.randomUUID(), // unknown importId in Alice's company -> not_found
      envelope: { ...dlqImports[0]!.envelope, trace: sampleTrace },
    };

    const { points } = await observeDuring(async () => {
      await deliver([validEventMsg, malformedEventMsg], { queue: EVENTS_QUEUE });
      await deliver([validDlqImport, malformedEventMsg], { queue: IMPORT_DLQ });
      await deliver([validEventMsg, malformedEventMsg], { queue: EVENTS_DLQ });
    });

    // Only the 3 valid-envelope messages (1 on EVENTS_QUEUE, 1 on IMPORT_DLQ, 1 on EVENTS_DLQ) record a metric!
    expect(points).toHaveLength(3);
    expect(points.map((p) => [p.blobs?.[0], p.blobs?.[1], p.blobs?.[2], p.indexes?.[0]])).toEqual([
      ["queue", EVENTS_QUEUE, "no_subscription", alice.orgId],
      ["queue", IMPORT_DLQ, "not_found", alice.orgId],
      ["queue", EVENTS_DLQ, "abandoned", alice.orgId],
    ]);
  });

  it("propagates trace context into SalesReportWorkflow, rejects malformed trace params, and emits zero metrics on Workflow runs/replays", async () => {
    // 1. Direct Workflow parameter validation: valid trace is accepted up to check-starter; malformed trace throws NonRetryableError immediately.
    const badId = crypto.randomUUID();
    const badPayload = {
      ...reportParams({ orgId: alice.orgId, userId: alice.userId, requestId: "r-wf-bad" }, badId, 2026),
      envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "r-wf-bad", trace: { traceId: "NOT_HEX", spanId: "00" } },
    };
    const wf = Object.create(SalesReportWorkflow.prototype) as SalesReportWorkflow;
    const neverStep = {
      do: vi.fn(),
      waitForEvent: vi.fn(),
      sleep: vi.fn(),
      sleepUntil: vi.fn(),
    } as unknown as Parameters<SalesReportWorkflow["run"]>[1];

    await expect(
      wf.run(
        {
          payload: badPayload as unknown as ReturnType<typeof reportParams>,
          instanceId: badId,
          timestamp: new Date(),
          workflowName: "learn-mcp-step-17-sales-report",
        },
        neverStep,
      ),
    ).rejects.toThrow(/not a valid sales-report request/);
    expect(neverStep.do).not.toHaveBeenCalled();

    // 1b. If a Workflow database step fails permanently with a Postgres SQLSTATE error quoting a row/customer name,
    //     sales_report_failed must strip the message via loggableError (never logging quoted customer/row text).
    const failId = crypto.randomUUID();
    const validPayload = reportParams({ orgId: alice.orgId, userId: alice.userId, requestId: "r-wf-pg" }, failId, 2026);
    const pgStep = {
      do: vi.fn(async (stepName: string) => {
        if (stepName === "check-starter") {
          throw Object.assign(new Error('invalid input syntax for type numeric: "Ayesha Traders Confidential Deal"'), {
            code: "22P02",
            table: "orders",
          });
        }
        return undefined;
      }),
      waitForEvent: vi.fn(),
      sleep: vi.fn(),
      sleepUntil: vi.fn(),
    } as unknown as Parameters<SalesReportWorkflow["run"]>[1];

    const wfFailureLogs = await observeDuring(async () => {
      await expect(
        wf.run(
          { payload: validPayload, instanceId: failId, timestamp: new Date(), workflowName: "learn-mcp-step-17-sales-report" },
          pgStep,
        ),
      ).rejects.toThrow();
    });
    expect(wfFailureLogs.lines.join("\n")).not.toContain("Ayesha Traders Confidential Deal");
    const failedEvent = wfFailureLogs.events.find((e) => e.event === "sales_report_failed");
    expect(failedEvent).toMatchObject({
      event: "sales_report_failed",
      org: alice.orgId,
      reportId: failId,
      error: { kind: "postgres", code: "22P02", table: "orders" },
    });

    // 2. Full end-to-end Workflow lifecycle over /mcp while observing metrics:
    //    every step replay runs SalesReportWorkflow.run(), which must emit ZERO workflow/replay metrics.
    const reporter = withUser(await userWithCompany(true));
    const { points } = await observeDuring(async () => {
      const started = (await callOk<{ reportId: string }>("start_sales_report", { year: 2026 }, reporter)).data;
      await waitForReportStage(reporter, started.reportId, ["awaiting_approval"]);
      await callOk("approve_report", { reportId: started.reportId }, reporter);
      const finalStatus = await waitForReportStage(reporter, started.reportId, ["published"]);
      expect(finalStatus.stage).toBe("published");
    });

    // Every metric point written during the entire multi-step Workflow run + approval replay is strictly kind === "tool"
    // (start_sales_report, get_report_status polls, approve_report) — zero "workflow" or replay data points!
    expect(points.length).toBeGreaterThanOrEqual(4);
    expect(points.every((p) => p.blobs?.[0] === "tool")).toBe(true);
  }, 120_000);
});

// ================================================================ 30 eval cases vs live tools/list

describe("evals/cases.json (30 cases) against the server's live tools/list", () => {
  it("every case references real server tools, valid inputSchema properties, matching widgets, and strictly read-only connector tools", async () => {
    const rawList = await rpc<{ tools: Array<Record<string, unknown>> }>("tools/list", {}, { token: alice.token });
    const rawTools = rawList.result?.tools ?? [];
    expect(rawTools).toHaveLength(32);

    const serverTools = toServerTools(rawTools);
    const byName = new Map(serverTools.map((t) => [t.name, t]));
    const cases = parseCases(casesJson);
    expect(cases).toHaveLength(30);

    // Every connector: true case must be read-only (zero refused cases).
    const { run, refused } = connectorCases(cases, serverTools);
    expect(refused).toEqual([]);
    expect(run.length).toBeGreaterThanOrEqual(20);

    // Check every case against the live tool catalog and simulate a matching choice through score().
    for (const c of cases) {
      if (c.expect.tool === null) {
        const s = score(c, { tool: null, args: {}, stopReason: "end_turn" }, serverTools);
        expect(s.pass, c.id).toBe(true);
        continue;
      }
      const acceptable = Array.isArray(c.expect.tool) ? c.expect.tool : [c.expect.tool];
      for (const toolName of acceptable) {
        const tool = byName.get(toolName);
        expect(tool, `${c.id}: unknown tool ${toolName}`).toBeDefined();
        const props = (tool!.inputSchema.properties ?? {}) as Record<string, unknown>;
        for (const argKey of Object.keys(c.expect.args ?? {})) {
          expect(props, `${c.id}: ${toolName} has no input property "${argKey}"`).toHaveProperty(argKey);
        }
        if (c.expect.widget !== undefined) {
          expect(tool!.widget, `${c.id}: widget mismatch on ${toolName}`).toBe(c.expect.widget);
        }
      }
      const simulated = score(c, { tool: acceptable[0]!, args: c.expect.args ?? {}, stopReason: "tool_use" }, serverTools);
      expect(simulated.pass, `${c.id}: ${simulated.note}`).toBe(true);
    }
  });
});
