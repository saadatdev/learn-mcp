import { env } from "cloudflare:workers";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { envelopeFor } from "../tenant/keys";
import {
  APPROVAL_EVENT,
  type Approval,
  CONFIRM_EVENT,
  type Confirmation,
  type Period,
  REPORT_APPROVERS,
  type ReportParams,
  type Stage,
  isFinal,
  periodReportParams,
  reportParams,
} from "./params";
import { INSERT_PERIOD_REPORT_SQL, INSERT_REPORT_SQL, LOCK_REPORT_SQL, REPORT_FOR_CALLER_SQL, SET_STAGE_SQL, TASK_FOR_CALLER_SQL } from "./sql";
import type { ReportSummary } from "./steps";
import { log } from "../observability/log";
import { inSpan } from "../observability/trace";

// The only file that touches the sales-report Workflow binding (step 13; the
// architecture test enforces it). The tools come here to start a run, read
// it, approve it or cancel it, and every one of those goes through the
// report's row in Neon FIRST:
//
//   * A run is found only by findReport(), which reads the reports table for
//     the caller's company (org_id = $1 and row-level security) and, unless the
//     caller is an admin, only the caller's own runs.
//   * Step 14: a task is found only by findTask(), which reads the same table
//     for the caller's company but only rows started as tasks, by exact ID,
//     and (for tasks/update) only the caller's own.
//   * Only a report findReport() or findTask() returned (a FoundReport) can be
//     used to reach the Workflow instance. A run ID typed by the model, or one from another
//     company, never reaches env.SALES_REPORTS.get(): without a row there is
//     nothing to pass.

type Caller = Pick<TenantContext, "orgId" | "userId" | "requestId" | "role" | "tier" | "database">;

declare const found: unique symbol;

/** A report row as findReport returns it. */
export type ReportRow = {
  report_id: string;
  started_by: string;
  year: number;
  stage: Stage;
  pages_read: number;
  orders_read: number;
  summary: ReportSummary | null;
  approved_by: string | null;
  reason: string | null;
  /** Step 14: started as an MCP task (generate_sales_report with a Tasks client). */
  task: boolean;
  /** Step 14: the first and last month covered, "YYYY-MM"; null for a calendar-year report. */
  period_from: string | null;
  period_to: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
};

/** A report the caller is allowed to see: only findReport and findTask make one, so only they open the way to the Workflow instance. */
export type FoundReport = ReportRow & { readonly [found]: true };

/** The binding, typed with the run's params. Tests pass their own to check a failed start. */
export type ReportWorkflow = Workflow<ReportParams>;
const workflow = (): ReportWorkflow => env.SALES_REPORTS as ReportWorkflow;

/**
 * Step 17: every call to the Workflows binding is a span ("workflow.create",
 * "workflow.send_event", "workflow.terminate"), tagged with the instance ID
 * (the report ID). The run's params carry the trace context of the create
 * span (envelopeFor), and the Workflow links back to it.
 */
function workflowSpan<T>(operation: string, reportId: string, work: () => Promise<T>): Promise<T> {
  return inSpan(`workflow.${operation}`, { "workflow.name": "SalesReportWorkflow", "workflow.instance_id": reportId }, work);
}

/** Can this caller see (and cancel) every run in the company, or only their own? */
export const seesAllRuns = (caller: Pick<TenantContext, "role">): boolean => REPORT_APPROVERS.includes(caller.role);

/**
 * The run the caller asked about (or their newest), or null if there is no
 * such run in their company that they may see. The ONLY way to get a FoundReport.
 */
export async function findReport(caller: Caller, reportId: string | undefined): Promise<FoundReport | null> {
  const [row] = await forTenant(caller, (query) => query<ReportRow>(REPORT_FOR_CALLER_SQL, [reportId ?? null, caller.userId, seesAllRuns(caller)]));
  return (row as FoundReport | undefined) ?? null;
}

export type StartedRun = { ok: true; reportId: string } | { ok: false; reportId: string; message: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Step 14: the TASK the caller asked about, or null if there is no such task in
 * their company that they may use. Only rows started as tasks count, so a
 * reportId from start_sales_report is not a task ID. `anyInCompany` lets an
 * admin read or cancel any task in the company (the same rule as
 * get_report_status and cancel_sales_report); tasks/update never passes it,
 * because only the person who was asked may answer. A task of another
 * company, another member's task, or an ID that isn't a UUID all give null,
 * so the caller can't tell them apart.
 */
export async function findTask(caller: Caller, taskId: string, { anyInCompany }: { anyInCompany: boolean }): Promise<FoundReport | null> {
  if (!UUID.test(taskId)) return null;
  const [row] = await forTenant(caller, (query) => query<ReportRow>(TASK_FOR_CALLER_SQL, [taskId, caller.userId, anyInCompany && seesAllRuns(caller)]));
  return (row as FoundReport | undefined) ?? null;
}

/**
 * Start a report: record its row (stage 'starting'), then start the Workflow
 * instance with the row's ID as its instance ID and the tenant envelope as its
 * params. If the instance can't be created, the row is marked failed with a
 * reason, so get_report_status never shows a run that will never move.
 */
export async function startRun(caller: Caller, year: number, binding: ReportWorkflow = workflow()): Promise<StartedRun> {
  const reportId = crypto.randomUUID();
  await forTenant(caller, (query) => query(INSERT_REPORT_SQL, [reportId, caller.userId, year]), { write: true });
  try {
    await workflowSpan("create", reportId, () => binding.create({ id: reportId, params: reportParams(envelopeFor(caller), reportId, year) }));
  } catch (error) {
    log.error({ event: "sales_report_start_failed", org: caller.orgId, requestId: caller.requestId, reportId, message: String(error) });
    await forTenant(
      caller,
      (query) => query(SET_STAGE_SQL, [reportId, "failed", "The report's background job couldn't be started (Workflows was unavailable). Start a new report."]),
      { write: true },
    );
    return { ok: false, reportId, message: `The report was recorded (ID ${reportId}) but its background job couldn't start, so it was stopped. Try again in a minute.` };
  }
  log.info({ event: "sales_report_started", org: caller.orgId, requestId: caller.requestId, reportId, year });
  return { ok: true, reportId };
}

export type StartedPeriodRun =
  | { ok: true; reportId: string; createdAt: string; updatedAt: string }
  | { ok: false; reportId: string; message: string };

/**
 * Step 14: start a report over a period (generate_sales_report), as an MCP
 * task or not. The same order as startRun: the row first, so a tasks/get for
 * the returned ID resolves the moment the handle is returned (the Tasks
 * extension requires a task to exist before its handle is sent), then the
 * Workflow instance, whose ID is the row's (and the task's) ID.
 */
export async function startPeriodRun(
  caller: Caller,
  period: Period,
  options: { task: boolean; confirm: boolean },
  binding: ReportWorkflow = workflow(),
): Promise<StartedPeriodRun> {
  const reportId = crypto.randomUUID();
  const year = Number(period.start.slice(0, 4));
  const [times] = await forTenant(
    caller,
    (query) => query<{ created_at: string; updated_at: string }>(INSERT_PERIOD_REPORT_SQL, [reportId, caller.userId, year, period.start, period.end, options.task]),
    { write: true },
  );
  try {
    await workflowSpan("create", reportId, () => binding.create({ id: reportId, params: periodReportParams(envelopeFor(caller), reportId, period, options.confirm) }));
  } catch (error) {
    log.error({ event: "sales_report_start_failed", org: caller.orgId, requestId: caller.requestId, reportId, message: String(error) });
    await forTenant(
      caller,
      (query) => query(SET_STAGE_SQL, [reportId, "failed", "The report's background job couldn't be started (Workflows was unavailable). Start a new report."]),
      { write: true },
    );
    return { ok: false, reportId, message: `The report was recorded (ID ${reportId}) but its background job couldn't start, so it was stopped. Try again in a minute.` };
  }
  log.info({ event: "sales_report_started", org: caller.orgId, requestId: caller.requestId, reportId, period, task: options.task, confirm: options.confirm });
  return { ok: true, reportId, createdAt: times!.created_at, updatedAt: times!.updated_at };
}

/**
 * Step 14: hand the requester's answer to a report that is waiting for it
 * ('confirming'). False if the run isn't waiting any more. The Workflow's
 * check-confirmation step checks the answer and the requester again.
 */
export async function sendConfirmation(report: FoundReport, confirmation: Confirmation, binding: ReportWorkflow = workflow()): Promise<boolean> {
  try {
    await workflowSpan("send_event", report.report_id, async () => {
      const instance = await binding.get(report.report_id);
      await instance.sendEvent({ type: CONFIRM_EVENT, payload: confirmation });
    });
    return true;
  } catch (error) {
    log.error({ event: "sales_report_confirmation_failed", reportId: report.report_id, message: String(error) });
    return false;
  }
}

/** The Workflow instance's own status, for a report the caller may see. Null if the instance can't be read (say, it was never created). */
export async function runStatus(report: FoundReport, binding: ReportWorkflow = workflow()): Promise<InstanceStatus["status"] | null> {
  try {
    const instance = await binding.get(report.report_id);
    return (await instance.status()).status;
  } catch {
    return null;
  }
}

/** Hand an admin's approval to a run that is waiting for one. False if the run isn't waiting any more. */
export async function sendApproval(report: FoundReport, approval: Approval, binding: ReportWorkflow = workflow()): Promise<boolean> {
  try {
    await workflowSpan("send_event", report.report_id, async () => {
      const instance = await binding.get(report.report_id);
      await instance.sendEvent({ type: APPROVAL_EVENT, payload: approval });
    });
    return true;
  } catch (error) {
    log.error({ event: "sales_report_approval_failed", reportId: report.report_id, message: String(error) });
    return false;
  }
}

export type Cancelled = { ok: true } | { ok: false; stage: Stage };

/**
 * Cancel a run: mark the row cancelled (in the caller's company, under
 * row-level security, only if it isn't finished), then stop the Workflow
 * instance. Marking the row first matters: if stopping the instance fails, its
 * next step still sees 'cancelled' and does nothing.
 */
export async function cancelRun(caller: Caller, report: FoundReport, binding: ReportWorkflow = workflow()): Promise<Cancelled> {
  const stage = await forTenant(
    caller,
    async (query) => {
      const [row] = await query<{ stage: Stage }>(LOCK_REPORT_SQL, [report.report_id]);
      if (!row || isFinal(row.stage)) return row?.stage ?? report.stage;
      const who = report.started_by === caller.userId ? "the person who started it" : "a company admin";
      await query(SET_STAGE_SQL, [report.report_id, "cancelled", `Cancelled by ${who}; it was not published.`]);
      return null;
    },
    { write: true },
  );
  if (stage !== null) return { ok: false, stage };
  try {
    await workflowSpan("terminate", report.report_id, async () => {
      const instance = await binding.get(report.report_id);
      await instance.terminate();
    });
  } catch (error) {
    // Already finished, or never started: the row says cancelled either way.
    log.info({ event: "sales_report_terminate_skipped", reportId: report.report_id, message: String(error) });
  }
  return { ok: true };
}
