import { CLIENT_CAPABILITIES_META_KEY, MissingRequiredClientCapabilityError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { statusOutput } from "../src/contracts/sales-report";
import {
  CONFIRM_INPUT_KEY,
  MAX_PERIOD_MONTHS,
  addMonths,
  monthsIn,
  periodFromMonths,
  periodOf,
  periodSchema,
} from "../src/reports/params";
import type { FoundReport } from "../src/reports/runs";
import {
  POLL_INTERVAL_MS,
  TASKS_EXTENSION_ID,
  TASK_TTL_MS,
  clientSupportsFormElicitation,
  clientSupportsTasks,
  requireTasksCapability,
  taskNotFound,
} from "../src/tasks/protocol";
import { confirmationRequest, createTaskResult, taskFromReport } from "../src/tasks/report-tasks";
import type { TenantContext } from "../src/tenant/context";

// Step 14 unit tests: pure mapping from report rows + Workflow status to MCP
// Tasks wire shapes, period arithmetic, and client capability checks.

const STARTER_ID = "user_starter_1";
const ADMIN_ID = "user_admin_1";

const starterTenant: TenantContext = {
  orgId: "org_unit_1",
  userId: STARTER_ID,
  role: "member",
  tier: "shared",
  database: "HYPERDRIVE",
  clientId: "test-client",
  requestId: "req-1",
};

const adminTenant: TenantContext = {
  ...starterTenant,
  userId: ADMIN_ID,
  role: "admin",
};

function makeReport(overrides: Partial<FoundReport> = {}): FoundReport {
  return {
    report_id: "11111111-1111-4111-8111-111111111111",
    started_by: STARTER_ID,
    year: 2025,
    stage: "starting",
    pages_read: 0,
    orders_read: 0,
    summary: null,
    approved_by: null,
    reason: null,
    task: true,
    period_from: "2025-07",
    period_to: "2026-12",
    created_at: "2026-12-12T00:00:00Z",
    updated_at: "2026-12-12T00:00:05Z",
    finished_at: null,
    ...overrides,
  } as FoundReport;
}

const SAMPLE_SUMMARY = {
  year: 2025,
  from: "2025-07",
  to: "2026-12",
  orders: 12,
  units: 40,
  revenue: 55000,
  months: [{ month: "2026-01", orders: 12, units: 40, revenue: 55000 }],
  topProducts: [{ name: "Copper wire 2.5mm", orders: 12, units: 40, revenue: 55000 }],
  topCustomers: [{ name: "Bilal Hardware", city: "Karachi", orders: 12, units: 40, revenue: 55000 }],
  productsWithSales: 1,
  customersWithSales: 1,
};

function ctxWith(capabilities: unknown) {
  return { mcpReq: { envelope: { [CLIENT_CAPABILITIES_META_KEY]: capabilities } } };
}

describe("period helpers", () => {
  it("computes month spans across year boundaries and rolls over December cleanly", () => {
    expect(addMonths("2026-12", 1)).toBe("2027-01-01");
    expect(addMonths("2025-07", 18)).toBe("2027-01-01");

    const crossYear = periodFromMonths("2025-07", "2026-12");
    expect(crossYear).toEqual({ start: "2025-07-01", end: "2027-01-01" });
    expect(monthsIn(crossYear)).toBe(18);

    expect(monthsIn(periodFromMonths("2026-03", "2026-03"))).toBe(1);
    expect(periodOf({ year: 2026 })).toEqual({ start: "2026-01-01", end: "2027-01-01" });
    expect(periodOf({ year: 2025, period: crossYear })).toEqual(crossYear);
  });

  it("accepts 1..36 months from 2000 on and rejects 0, >36, or pre-2000 periods", () => {
    expect(periodSchema.safeParse(periodFromMonths("2024-01", "2026-12")).success).toBe(true); // 36 months
    expect(monthsIn(periodFromMonths("2024-01", "2026-12"))).toBe(MAX_PERIOD_MONTHS);
    expect(periodSchema.safeParse(periodFromMonths("2023-12", "2026-12")).success).toBe(false); // 37 months
    expect(periodSchema.safeParse({ start: "2026-05-01", end: "2026-05-01" }).success).toBe(false); // 0 months
    expect(periodSchema.safeParse(periodFromMonths("1999-12", "2000-01")).success).toBe(false); // before 2000
  });
});

describe("client capability helpers", () => {
  it("recognizes Tasks capability only when extensions['io.modelcontextprotocol/tasks'] is an object", () => {
    expect(clientSupportsTasks({ mcpReq: {} })).toBe(false);
    expect(clientSupportsTasks(ctxWith({}))).toBe(false);
    expect(clientSupportsTasks(ctxWith({ extensions: { [TASKS_EXTENSION_ID]: true } }))).toBe(false);
    expect(clientSupportsTasks(ctxWith({ extensions: { [TASKS_EXTENSION_ID]: {} } }))).toBe(true);
  });

  it("recognizes form elicitation for elicitation: {} or elicitation.form: {}, not url-only", () => {
    expect(clientSupportsFormElicitation({ mcpReq: {} })).toBe(false);
    expect(clientSupportsFormElicitation(ctxWith({ elicitation: {} }))).toBe(true);
    expect(clientSupportsFormElicitation(ctxWith({ elicitation: { form: {} } }))).toBe(true);
    expect(clientSupportsFormElicitation(ctxWith({ elicitation: { url: {} } }))).toBe(false);
  });

  it("requireTasksCapability throws MissingRequiredClientCapabilityError (-32021) when undeclared", () => {
    expect(() => requireTasksCapability(ctxWith({}))).toThrow(MissingRequiredClientCapabilityError);
    try {
      requireTasksCapability({ mcpReq: {} });
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32021);
    }
    expect(() => requireTasksCapability(ctxWith({ extensions: { [TASKS_EXTENSION_ID]: {} } }))).not.toThrow();
  });

  it("taskNotFound uses InvalidParams (-32602) with fixed wording", () => {
    const err = taskNotFound();
    expect(err.code).toBe(ProtocolErrorCode.InvalidParams);
    expect(err.message).toBe("Failed to retrieve task: Task not found");
  });
});

describe("taskFromReport across every stage and Workflow status", () => {
  it("maps starting and reading to working with progress statusMessage", () => {
    const starting = taskFromReport(makeReport({ stage: "starting" }), starterTenant, "running");
    expect(starting).toMatchObject({
      taskId: "11111111-1111-4111-8111-111111111111",
      status: "working",
      ttlMs: TASK_TTL_MS,
      pollIntervalMs: POLL_INTERVAL_MS,
    });
    expect(starting.statusMessage).toMatch(/starting/i);

    const reading = taskFromReport(makeReport({ stage: "reading", pages_read: 2, orders_read: 350 }), starterTenant, "running");
    expect(reading.status).toBe("working");
    expect(reading.statusMessage).toMatch(/2 pages \(350 orders\)/);
  });

  it("maps confirming to input_required with the confirm_period elicitation form and caller-specific statusMessage", () => {
    const report = makeReport({ stage: "confirming" });
    const asStarter = taskFromReport(report, starterTenant, "waiting");
    expect(asStarter.status).toBe("input_required");
    if (asStarter.status !== "input_required") throw new Error("expected input_required");
    expect(asStarter.statusMessage).toMatch(/Waiting for you to confirm/);
    expect(asStarter.inputRequests[CONFIRM_INPUT_KEY]).toEqual(confirmationRequest(report));
    expect(asStarter.inputRequests[CONFIRM_INPUT_KEY]!.method).toBe("elicitation/create");
    expect(asStarter.inputRequests[CONFIRM_INPUT_KEY]!.params.mode).toBe("form");
    expect(asStarter.inputRequests[CONFIRM_INPUT_KEY]!.params.message).toMatch(/18 months \(2025-07 to 2026-12\)/);
    expect(asStarter.inputRequests[CONFIRM_INPUT_KEY]!.params.requestedSchema.required).toEqual(["confirm"]);

    const asAdmin = taskFromReport(report, adminTenant, "waiting");
    expect(asAdmin.status).toBe("input_required");
    expect(asAdmin.statusMessage).toMatch(/only they can answer/);
  });

  it("maps awaiting_approval and published to completed with valid statusOutput structuredContent", () => {
    const awaiting = taskFromReport(makeReport({ stage: "awaiting_approval", pages_read: 1, orders_read: 12, summary: SAMPLE_SUMMARY }), starterTenant, "waiting");
    expect(awaiting.status).toBe("completed");
    if (awaiting.status !== "completed") throw new Error("expected completed");
    expect(awaiting.statusMessage).toMatch(/approve_report/);
    expect(awaiting.result.isError).toBeUndefined();
    expect(statusOutput.parse(awaiting.result.structuredContent)).toMatchObject({ stage: "awaiting_approval", from: "2025-07", to: "2026-12" });

    const published = taskFromReport(
      makeReport({ stage: "published", pages_read: 1, orders_read: 12, summary: SAMPLE_SUMMARY, approved_by: ADMIN_ID, finished_at: "2026-12-12T00:01:00Z" }),
      adminTenant,
      "complete",
    );
    expect(published.status).toBe("completed");
    if (published.status !== "completed") throw new Error("expected completed");
    expect(published.statusMessage).toMatch(/published/i);
    expect(published.result.isError).toBeUndefined();
    expect(statusOutput.parse(published.result.structuredContent)).toMatchObject({ stage: "published", approvedByYou: true });
  });

  it("maps refused and expired to completed with result.isError = true (tool-level outcome)", () => {
    for (const [stage, reason] of [
      ["refused", "Refused: starter removed."],
      ["expired", "No one confirmed in time."],
    ] as const) {
      const task = taskFromReport(makeReport({ stage, reason, finished_at: "2026-12-12T00:01:00Z" }), starterTenant, "complete");
      expect(task.status).toBe("completed");
      if (task.status !== "completed") throw new Error("expected completed");
      expect(task.statusMessage).toBe(reason);
      expect(task.result.isError).toBe(true);
      expect(statusOutput.parse(task.result.structuredContent)).toMatchObject({ stage, reason, finished: true });
    }
  });

  it("maps cancelled to cancelled (even when Workflow status is terminated)", () => {
    const task = taskFromReport(
      makeReport({ stage: "cancelled", reason: "Cancelled by the person who started it.", finished_at: "2026-12-12T00:01:00Z" }),
      starterTenant,
      "terminated",
    );
    expect(task.status).toBe("cancelled");
    expect(task.statusMessage).toMatch(/Cancelled by the person/);
  });

  it("maps failed stage to failed with InternalError", () => {
    const task = taskFromReport(
      makeReport({ stage: "failed", reason: "A step kept failing.", finished_at: "2026-12-12T00:01:00Z" }),
      starterTenant,
      "errored",
    );
    expect(task.status).toBe("failed");
    if (task.status !== "failed") throw new Error("expected failed");
    expect(task.error).toEqual({ code: ProtocolErrorCode.InternalError, message: "A step kept failing." });
  });

  it("maps an errored or terminated Workflow run while the row is still non-final to failed", () => {
    for (const stage of ["starting", "reading", "confirming", "awaiting_approval"] as const) {
      for (const run of ["errored", "terminated"] as const) {
        const task = taskFromReport(makeReport({ stage }), starterTenant, run);
        expect(task.status, `${stage}/${run}`).toBe("failed");
        if (task.status !== "failed") throw new Error("expected failed");
        expect(task.error.code).toBe(ProtocolErrorCode.InternalError);
        expect(task.error.message).toMatch(/background job stopped/);
      }
    }
  });

  it("createTaskResult builds the flat CreateTaskResult handle", () => {
    expect(createTaskResult("abc", "2026-12-12T00:00:00Z", "2026-12-12T00:00:00Z", "Starting.")).toEqual({
      resultType: "task",
      taskId: "abc",
      status: "working",
      statusMessage: "Starting.",
      createdAt: "2026-12-12T00:00:00Z",
      lastUpdatedAt: "2026-12-12T00:00:00Z",
      ttlMs: null,
      pollIntervalMs: 3000,
    });
  });
});
