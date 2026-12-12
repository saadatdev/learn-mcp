import { requireScope } from "../security/scopes";
import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { CONFIRM_INPUT_KEY, isFinal, monthsIn, periodFromMonths } from "../reports/params";
import { type FoundReport, cancelRun, findTask, runStatus, sendConfirmation } from "../reports/runs";
import type { TenantContext } from "../tenant/context";
import { loggableError } from "../tools/errors";
import { periodLabel, statusOf, statusText } from "../tools/sales-reports";
import {
  type CreateTaskResult,
  type DetailedTask,
  type ElicitationInputRequest,
  POLL_INTERVAL_MS,
  TASKS_EXTENSION_ID,
  TASK_TTL_MS,
  type Task,
  elicitResultSchema,
  requireTasksCapability,
  taskIdParams,
  taskNotFound,
  updateTaskParams,
} from "./protocol";

// Step 14: a sales-report run, seen through the Tasks extension.
//
// A task IS a report run: the task ID is the report's ID, which is also its
// Workflow instance's ID. Nothing about a task is stored anywhere else, so any
// copy of the stateless Worker answers the same:
//
//   report stage (Neon)          task status       what tasks/get adds
//   starting, reading            working           statusMessage: the progress
//   confirming                   input_required    inputRequests: the confirmation form
//   awaiting_approval, published completed         result: the report (as get_report_status gives it)
//   refused, expired             completed         result: isError, with the reason (a tool-level
//                                                  outcome, not a protocol error, per the extension)
//   cancelled                    cancelled         statusMessage: why
//   failed (or the run errored)  failed            error: a JSON-RPC internal error, with the reason
//
// Who may do what (every rule is enforced by findTask, in SQL, for the
// caller's company only, under row-level security):
//
//   tasks/get     the person who started it, or an admin of the company
//   tasks/cancel  the person who started it, or an admin of the company
//   tasks/update  ONLY the person who started it: the question was theirs
//
// Anything else (another company's task, a colleague's task for a member, a
// report that wasn't started as a task, an ID that isn't a UUID) is "Task not
// found", the same answer as for an ID that never existed.

/** The confirmation form a report of more than twelve months asks its requester to fill in. */
export function confirmationRequest(report: FoundReport): ElicitationInputRequest {
  const from = report.period_from ?? `${report.year}-01`;
  const to = report.period_to ?? `${report.year}-12`;
  const months = monthsIn(periodFromMonths(from, to));
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${months} months (${from} to ${to}), more than a year of orders. ` +
        "Building it reads every order in that period, so it takes longer than a one-year report. Build it?",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: `Build the ${months}-month report`,
            description: `Yes reads all ${months} months of orders. No cancels the report; nothing is read.`,
            default: false,
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/** The task's fields every status shares. */
function baseTask(report: FoundReport): Omit<Task, "status"> {
  return {
    taskId: report.report_id,
    createdAt: report.created_at,
    lastUpdatedAt: report.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

/**
 * A report run as a task (the table at the top of this file). `run` is the
 * Workflow instance's own status: a run that errored or was terminated while
 * its row still says it is in progress is a failed task, so a client never
 * polls for ever.
 */
export function taskFromReport(report: FoundReport, tenant: TenantContext, run: InstanceStatus["status"] | null): DetailedTask {
  const view = statusOf(report, tenant, run);
  const base = baseTask(report);
  if (!isFinal(report.stage) && (run === "errored" || run === "terminated")) {
    const message = "The report's background job stopped before the report was finished. Ask for a new report.";
    return { ...base, status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
  }
  switch (report.stage) {
    case "starting":
    case "reading":
      return { ...base, status: "working", statusMessage: `Sales report ${periodLabel(report)}: ${view.step}.` };
    case "confirming":
      return {
        ...base,
        status: "input_required",
        statusMessage:
          report.started_by === tenant.userId
            ? "Waiting for you to confirm this long report."
            : "Waiting for the person who asked for this report to confirm it (only they can answer).",
        inputRequests: { [CONFIRM_INPUT_KEY]: confirmationRequest(report) },
      };
    case "awaiting_approval":
    case "published":
      return {
        ...base,
        status: "completed",
        statusMessage: report.stage === "published" ? "The report is ready and published." : "The report is ready; an admin can publish it with approve_report.",
        result: { content: [{ type: "text", text: statusText(view) }], structuredContent: view },
      };
    case "refused":
    case "expired":
      return {
        ...base,
        status: "completed",
        statusMessage: report.reason ?? `The report was ${report.stage}.`,
        result: { content: [{ type: "text", text: statusText(view) }], structuredContent: view, isError: true },
      };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: report.reason ?? "The report was cancelled." };
    case "failed": {
      const message = report.reason ?? "The report failed.";
      return { ...base, status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
    }
  }
}

/** The handle generate_sales_report returns to a Tasks client, the moment the run is recorded. */
export function createTaskResult(reportId: string, createdAt: string, updatedAt: string, statusMessage: string): CreateTaskResult {
  return {
    resultType: "task",
    taskId: reportId,
    status: "working",
    statusMessage,
    createdAt,
    lastUpdatedAt: updatedAt,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

/**
 * Run a task method's work; an unexpected failure (the database unreachable, a
 * bug) becomes a JSON-RPC internal error with a reference, never the raw error,
 * which could name tables or hosts. Protocol errors we raise on purpose (task
 * not found, missing capability) pass through unchanged.
 */
async function guarded<T>(method: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    const reference = crypto.randomUUID().slice(0, 8);
    console.error(JSON.stringify({ event: "task_method_error", method, reference, error: loggableError(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, `The ${method} request failed on the server (error reference ${reference}). Try again in a moment.`);
  }
}

/**
 * Declare the Tasks extension and answer tasks/get, tasks/update and
 * tasks/cancel for THIS request's caller. Like every tool, the handlers get the
 * tenant context resolved for this request (company and user from the verified
 * token, role re-read from D1), never a company or user from the request.
 */
export function registerReportTasks(mcp: McpServer, tenant: TenantContext): void {
  const server = mcp.server;

  server.setRequestHandler("tasks/get", { params: taskIdParams }, (params, ctx) =>
    guarded("tasks/get", async () => {
      requireTasksCapability(ctx);
      // Step 16: then the token's scope (src/security/scopes.ts).
      requireScope(ctx, "tasks/get");
      const report = await findTask(tenant, params.taskId, { anyInCompany: true });
      if (!report) throw taskNotFound();
      return { resultType: "complete", ...taskFromReport(report, tenant, await runStatus(report)) };
    }),
  );

  server.setRequestHandler("tasks/update", { params: updateTaskParams }, (params, ctx) =>
    guarded("tasks/update", async () => {
      requireTasksCapability(ctx);
      // Step 16: then the token's scope (src/security/scopes.ts).
      requireScope(ctx, "tasks/update");
      // Only the person who started the task may answer it: same company (the
      // token's), same user. An admin who can read the task still can't answer.
      const report = await findTask(tenant, params.taskId, { anyInCompany: false });
      if (!report) throw taskNotFound();
      // The extension's rules: answers for keys that aren't outstanding (the
      // report isn't waiting, or it is an unknown key) are ignored, and the
      // reply is an empty acknowledgement either way. The SDK lifts wire
      // params.inputResponses onto ctx.mcpReq.inputResponses (plain-object
      // entries) and ctx.mcpReq.droppedInputResponseKeys (non-object / wrapped
      // entries) before validating params.
      if (report.stage !== "confirming") return { resultType: "complete" };
      const dropped = ctx.mcpReq.droppedInputResponseKeys ?? [];
      if (dropped.includes(CONFIRM_INPUT_KEY)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer for ${CONFIRM_INPUT_KEY} isn't an elicitation result ({ action, content }).`);
      }
      const responses = ctx.mcpReq.inputResponses ?? params.inputResponses;
      const answer = responses?.[CONFIRM_INPUT_KEY];
      if (answer === undefined) return { resultType: "complete" };
      const parsed = elicitResultSchema.safeParse(answer);
      if (!parsed.success) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer for ${CONFIRM_INPUT_KEY} isn't an elicitation result ({ action, content }).`);
      }
      // Only an explicit "accept" with confirm: true goes on; decline, cancel or
      // confirm: false cancels the report. A key is answered once, so even a
      // dismissed form is a final answer.
      const confirmed = parsed.data.action === "accept" && parsed.data.content?.confirm === true;
      // The Workflow's check-confirmation step re-checks this user's membership
      // in D1 when the answer arrives, and that the answer is theirs.
      const sent = await sendConfirmation(report, { userId: tenant.userId, requestId: tenant.requestId, confirmed });
      console.log(JSON.stringify({ event: "report_task_answered", org: tenant.orgId, requestId: tenant.requestId, taskId: report.report_id, confirmed, delivered: sent }));
      return { resultType: "complete" };
    }),
  );

  server.setRequestHandler("tasks/cancel", { params: taskIdParams }, (params, ctx) =>
    guarded("tasks/cancel", async () => {
      requireTasksCapability(ctx);
      // Step 16: then the token's scope (src/security/scopes.ts).
      requireScope(ctx, "tasks/cancel");
      // The person who started it, or an admin of the company (the same rule as cancel_sales_report).
      const report = await findTask(tenant, params.taskId, { anyInCompany: true });
      if (!report) throw taskNotFound();
      // A task that is already terminal stays as it is (the extension: a
      // terminal state never changes). A report awaiting approval is a
      // COMPLETED task, so tasks/cancel leaves it; cancel_sales_report can still
      // stop its wait for approval.
      const terminal = isFinal(report.stage) || report.stage === "awaiting_approval";
      if (!terminal) {
        // Marks the row cancelled first, then terminates the Workflow instance.
        const cancelled = await cancelRun(tenant, report);
        console.log(JSON.stringify({ event: "report_task_cancelled", org: tenant.orgId, requestId: tenant.requestId, taskId: report.report_id, ok: cancelled.ok }));
      }
      return { resultType: "complete" };
    }),
  );

  // An empty object: the extension defines no settings yet.
  server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
}
