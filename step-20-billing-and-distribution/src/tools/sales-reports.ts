import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { chargeForReport } from "../billing/meter";
import { STAGES, type StatusOutput, statusOutput } from "../contracts/sales-report";
import { FIRST_YEAR, REPORT_APPROVERS, REPORT_STARTERS, type Stage, isFinal } from "../reports/params";
import { type FoundReport, cancelRun, findReport, runStatus, sendApproval, startRun } from "../reports/runs";
import { confirmDestructive, confirmationTokenField } from "../security/confirm";
import { type TenantContext, currentRole } from "../tenant/context";
import { toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";

// Step 13: year-end sales reports, built in the background by a Cloudflare
// Workflow (src/reports/). Four tools:
//
//   start_sales_report   members: start a run, get its report ID at once
//   get_report_status    the starter or an admin: where the run is, and the report once it's ready
//   approve_report       admins only: publish a finished report
//   cancel_sales_report  the starter or an admin: stop a run
//
// None takes a company or user ID. A report ID is only ever looked up in the
// caller's own company (src/reports/runs.ts, findReport), so a run of another
// company, or another member's run, is "not found" to everyone else.

const thisYear = (): number => new Date().getUTCFullYear();

const reportIdInput = z.uuid().describe("The reportId start_sales_report returned.");

// ---------------------------------------------------------------- start

const startInput = z.object({
  year: z
    .number()
    .int()
    .min(FIRST_YEAR)
    .max(2100)
    .optional()
    .describe("The calendar year to report on, such as 2026. Leave it out for the current year (UTC). It can't be a future year."),
  // Step 20: a report costs 12 report-months of the plan's monthly allowance; a big share is confirmed first.
  confirmationToken: confirmationTokenField,
});
type StartInput = z.infer<typeof startInput>;

const startOutput = z.object({
  reportId: z.uuid().describe("Pass this to get_report_status, approve_report or cancel_sales_report."),
  year: z.number().int(),
  stage: z.literal("starting"),
  nextStep: z.string(),
});

/** The handler for one caller. Exported so tests can call it, also with a Workflow binding that fails. */
export function startSalesReportHandler(tenant: TenantContext, binding?: Parameters<typeof startRun>[2]) {
  return withToolErrors(
    "start_sales_report",
    "The report may not have started. Call get_report_status (no reportId) to see your newest report before starting another.",
    limitWrites(tenant, "start_sales_report", async (input: StartInput, ctx: ServerContext) => {
      const { year } = input;
      const reportYear = year ?? thisYear();
      if (reportYear > thisYear()) return toolError(`${reportYear} hasn't happened yet. Choose ${thisYear()} or an earlier year.`);

      // Any current member, re-checked against D1 right before the run is recorded.
      const role = await currentRole(tenant.orgId, tenant.userId);
      if (role === null || !REPORT_STARTERS.includes(role)) {
        return toolError("You are no longer a member of this company, so you can't start a report. Nothing was started.");
      }

      // Step 20: a year is 12 report-months of the company's monthly allowance,
      // checked and taken (atomically) before anything starts; given back if it then fails to start.
      const charge = await chargeForReport(ctx, tenant, "start_sales_report", input, 12);
      if (!charge.ok) return charge.result;

      const started = await startRun(tenant, reportYear, binding).catch(async (error: unknown) => {
        await charge.refund();
        throw error;
      });
      if (!started.ok) {
        await charge.refund();
        return toolError(started.message);
      }
      const output = {
        reportId: started.reportId,
        year: reportYear,
        stage: "starting" as const,
        nextStep:
          "The report is being built in the background from the year's orders. Call get_report_status with this reportId " +
          "in a few seconds, and again until it is awaiting approval; then a company admin approves it with approve_report.",
      };
      return {
        content: [{ type: "text" as const, text: `Sales report ${started.reportId} for ${reportYear} started. Nothing is ready yet. ${output.nextStep}` }],
        structuredContent: output,
      };
    }),
  );
}

// ---------------------------------------------------------------- status

const statusInput = z.object({
  reportId: reportIdInput.optional().describe("The reportId start_sales_report returned. Leave it out for the newest report you can see."),
});
type StatusInput = z.infer<typeof statusInput>;

// The output (and the report summary inside it) is in src/contracts/sales-report.ts, shared with the TaskStatus widget.
export { type StatusOutput, statusOutput };

function stepFor(report: FoundReport, run: StatusOutput["runStatus"]): string {
  if (!isFinal(report.stage) && (run === "errored" || run === "terminated")) return "the background job stopped before the report was finished";
  switch (report.stage) {
    case "starting":
      return "starting: checking that the person who started it is still a member";
    case "confirming":
      return "waiting for the person who asked for it to confirm the period (more than 12 months) before reading anything";
    case "reading":
      return `reading the ${periodLabel(report)} orders: ${report.pages_read} page${report.pages_read === 1 ? "" : "s"} (${report.orders_read} orders) so far`;
    case "awaiting_approval":
      return "the report is ready and waiting for a company admin's approval";
    default:
      return report.stage;
  }
}

function nextStepFor(report: FoundReport, caller: TenantContext): string {
  switch (report.stage) {
    case "starting":
    case "reading":
      return "Call get_report_status again in a few seconds.";
    case "confirming":
      return report.started_by === caller.userId
        ? "Your Tasks-capable client is asking you to confirm this long report; answer it there. Or cancel it with cancel_sales_report."
        : "The person who asked for it must confirm it in their client first. Call get_report_status again later.";
    case "awaiting_approval":
      return REPORT_APPROVERS.includes(caller.role)
        ? "Show the user the summary. If they want it published, call approve_report with this reportId."
        : "Show the user the summary. A company admin must approve it with approve_report before it is published.";
    case "published":
      return "The report is published. Show the user its summary.";
    default:
      return "Nothing more will happen to this report. Tell the user why (reason); start_sales_report starts a new one.";
  }
}

/** The months a report covers: its own period (step 14), or its calendar year. */
const fromMonth = (report: FoundReport): string => report.period_from ?? `${report.year}-01`;
const toMonth = (report: FoundReport): string => report.period_to ?? `${report.year}-12`;

/** "2026", or "2025-07 to 2026-12" for a period that isn't one calendar year. */
export function periodLabel(report: FoundReport): string {
  const from = fromMonth(report);
  const to = toMonth(report);
  return from === `${report.year}-01` && to === `${report.year}-12` ? String(report.year) : `${from} to ${to}`;
}

/** The status of the caller's report (the newest they can see if no ID), or null. Exported for the tests. */
export async function reportStatus(tenant: TenantContext, reportId: string | undefined): Promise<StatusOutput | null> {
  const report = await findReport(tenant, reportId);
  if (!report) return null;
  return statusOf(report, tenant, await runStatus(report));
}

/**
 * A report as the caller sees it, from its row and its run's status. Shared by
 * get_report_status and (step 14) a finished task's result, so the two always
 * agree. The caller must already be allowed to see the report (findReport or
 * findTask made it).
 */
export function statusOf(report: FoundReport, tenant: TenantContext, run: InstanceStatus["status"] | null): StatusOutput {
  return {
    reportId: report.report_id,
    year: report.year,
    from: fromMonth(report),
    to: toMonth(report),
    stage: report.stage,
    finished: isFinal(report.stage),
    step: stepFor(report, run),
    runStatus: run,
    pagesRead: report.pages_read,
    ordersRead: report.orders_read,
    startedByYou: report.started_by === tenant.userId,
    approvedByYou: report.approved_by === tenant.userId,
    reason: report.reason,
    summary: report.stage === "awaiting_approval" || report.stage === "published" ? report.summary : null,
    startedAt: report.created_at,
    finishedAt: report.finished_at,
    nextStep: nextStepFor(report, tenant),
  };
}

const money = (n: number): string => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A few lines a person can read. */
export function statusText(s: StatusOutput): string {
  const period = s.from === `${s.year}-01` && s.to === `${s.year}-12` ? String(s.year) : `${s.from} to ${s.to}`;
  const head = `Sales report ${s.reportId} (${period}): ${s.stage.replace("_", " ")}. Now: ${s.step}.`;
  const why = s.reason ? ` ${s.reason}` : "";
  const report = s.summary
    ? ` ${s.summary.orders} orders, ${s.summary.units} units, revenue ${money(s.summary.revenue)}. ` +
      `Top product: ${s.summary.topProducts[0]?.name ?? "none"}; top customer: ${s.summary.topCustomers[0]?.name ?? "none"}.`
    : "";
  return `${head}${why}${report} ${s.nextStep}`;
}

// ---------------------------------------------------------------- approve

const approveInput = z.object({ reportId: reportIdInput });
type ApproveInput = z.infer<typeof approveInput>;
const approveOutput = z.object({ reportId: z.string(), stage: z.enum(STAGES), approved: z.boolean(), nextStep: z.string() });

const notWaiting: Record<Stage, string> = {
  starting: "isn't finished yet (it is still starting). Wait until get_report_status says it is awaiting approval.",
  confirming: "isn't finished yet (it is waiting for the person who asked for it to confirm the period). Wait until get_report_status says it is awaiting approval.",
  reading: "isn't finished yet (it is still reading orders). Wait until get_report_status says it is awaiting approval.",
  awaiting_approval: "",
  published: "is already published.",
  refused: "was refused, so it can't be approved. Start a new report.",
  expired: "expired before anyone approved it. Start a new report.",
  cancelled: "was cancelled. Start a new report.",
  failed: "failed, so there is nothing to approve. Start a new report.",
};

export function approveReportHandler(tenant: TenantContext) {
  return withToolErrors(
    "approve_report",
    "The approval may not have reached the report. Call get_report_status to check before approving again.",
    limitWrites(tenant, "approve_report", async ({ reportId }: ApproveInput) => {
      // Admins only, re-checked against D1 now, not taken from the token. The
      // publish step checks it AGAIN just before publishing.
      const role = await currentRole(tenant.orgId, tenant.userId);
      if (role === null || !REPORT_APPROVERS.includes(role)) {
        return toolError("Only company admins can approve a sales report, and you aren't one (or are no longer a member). Nothing was approved. Ask an admin to approve it.");
      }
      const report = await findReport({ ...tenant, role }, reportId);
      if (!report) return toolError(`No sales report with the ID ${reportId} in this company. Check the ID start_sales_report returned.`);
      if (report.stage === "published") {
        return {
          content: [{ type: "text" as const, text: `Sales report ${reportId} is already published. Nothing more to do.` }],
          structuredContent: { reportId, stage: report.stage, approved: false, nextStep: "Show the user the report with get_report_status." },
        };
      }
      if (report.stage !== "awaiting_approval") return toolError(`Sales report ${reportId} ${notWaiting[report.stage]}`);

      const sent = await sendApproval(report, { approverId: tenant.userId, requestId: tenant.requestId });
      if (!sent) return toolError(`Sales report ${reportId}'s background job is no longer waiting for approval. Call get_report_status to see why.`);
      const nextStep = "The report is being published in the background. Call get_report_status in a few seconds to confirm it is published.";
      return {
        content: [{ type: "text" as const, text: `Approved sales report ${reportId}. ${nextStep}` }],
        structuredContent: { reportId, stage: report.stage, approved: true, nextStep },
      };
    }),
  );
}

// ---------------------------------------------------------------- cancel

// Step 16: plus the two-call confirmation, for clients without elicitation.
const cancelInput = z.object({ reportId: reportIdInput, confirmationToken: confirmationTokenField });
type CancelInput = z.infer<typeof cancelInput>;
const cancelOutput = z.object({ reportId: z.string(), stage: z.literal("cancelled"), nextStep: z.string() });

export function cancelSalesReportHandler(tenant: TenantContext) {
  return withToolErrors(
    "cancel_sales_report",
    "The report may not have been cancelled. Call get_report_status to check.",
    limitWrites(tenant, "cancel_sales_report", async (input: CancelInput, ctx: ServerContext) => {
      const { reportId } = input;
      // findReport: the caller's own run, or any run in the company for an admin.
      const report = await findReport(tenant, reportId);
      if (!report) return toolError(`No sales report with the ID ${reportId} that you can cancel in this company. Check the ID start_sales_report returned.`);
      // Nothing to confirm for a report that has already ended (cancelRun says the same).
      if (isFinal(report.stage)) return toolError(`Sales report ${reportId} is already ${report.stage}, so there is nothing to cancel.`);
      // Step 16: a cancelled run can't be resumed, so the user types CANCEL to confirm.
      const confirmed = await confirmDestructive(ctx, tenant, {
        tool: "cancel_sales_report",
        args: input,
        action: `Cancel the ${report.year} sales report ${reportId} (now ${report.stage}): it stops for good and is never published. It can't be resumed; you would have to start a new one.`,
        word: "CANCEL",
      });
      if (!confirmed.ok) return confirmed.result;
      const cancelled = await cancelRun(tenant, report);
      if (!cancelled.ok) return toolError(`Sales report ${reportId} is already ${cancelled.stage}, so there is nothing to cancel.`);
      const nextStep = "The report was stopped and won't be published. start_sales_report starts a new one.";
      return {
        content: [{ type: "text" as const, text: `Cancelled sales report ${reportId}. ${nextStep}` }],
        structuredContent: { reportId, stage: "cancelled" as const, nextStep },
      };
    }),
  );
}

// ---------------------------------------------------------------- registration

export function registerSalesReports(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building the signed-in company's sales report for one calendar year, in the background: total orders, " +
        "units and revenue, the twelve months, and the top 10 products and customers. Any company member can start one. " +
        "It returns a reportId at once, before anything is read; then call get_report_status until the report is " +
        "awaiting approval, and a company admin publishes it with approve_report. Each call starts a new report. It uses 12 " +
        "report-months of the company's monthly plan allowance (get_my_plan shows what is left); if that is a quarter or more " +
        "of it, the user is asked to confirm first.",
      inputSchema: startInput,
      outputSchema: startOutput,
      // Adds a report, never changes data (not destructive); calling again starts another (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    startSalesReportHandler(tenant),
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Show where a sales report is: its stage (starting, confirming, reading, awaiting_approval, published, refused, " +
        "expired, cancelled or failed), what it is doing now, any reason it stopped, and, once it is awaiting approval or " +
        "published, the report itself. Pass the reportId from start_sales_report or generate_sales_report, or nothing for " +
        "the newest report you can see. Members see their own reports; admins see every report in their company. While " +
        "finished is false, call it again after a few seconds. Read-only.",
      inputSchema: statusInput,
      outputSchema: statusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors("get_report_status", "Nothing was changed. Try again in a moment; the report carries on in the background.", async ({ reportId }: StatusInput) => {
      const status = await reportStatus(tenant, reportId);
      if (!status) {
        return toolError(
          reportId
            ? `No sales report with the ID ${reportId} that you can see in this company. Check the ID start_sales_report returned, or leave reportId out for your newest report.`
            : "There are no sales reports you can see in this company yet. Use start_sales_report to start one.",
        );
      }
      return { content: [{ type: "text" as const, text: statusText(status) }], structuredContent: status };
    }),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve and publish a sales report",
      description:
        "Approve a finished sales report so it is published. Company admins only; a member gets an error. The report " +
        "must be awaiting approval (check with get_report_status and show the user the summary first). Publishing " +
        "happens in the background right after, and is refused if the approver stops being an admin, or the person " +
        "who started the report stops being a member, before it is published. Only call it when the user asks to approve.",
      inputSchema: approveInput,
      outputSchema: approveOutput,
      // Publishes a report but changes no sales data (not destructive); approving twice publishes once (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    approveReportHandler(tenant),
  );

  server.registerTool(
    "cancel_sales_report",
    {
      title: "Cancel a sales report",
      description:
        "Stop a sales report that isn't finished, so it is never published. The person who started it, or a company " +
        "admin, can cancel it. A cancelled report can't be resumed (start a new one), so the server asks the user to type " +
        "CANCEL to confirm (clients without forms get a confirmationToken to send back). Only call it when the user asks to cancel.",
      inputSchema: cancelInput,
      outputSchema: cancelOutput,
      // Ends a run for good (destructive); cancelling twice ends in the same state (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    cancelSalesReportHandler(tenant),
  );
}
