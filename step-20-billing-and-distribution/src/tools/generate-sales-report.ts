import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { chargeForReport, reportNeedsCostConfirmation } from "../billing/meter";
import type { GenerateOutput } from "../contracts/sales-report";
import { CONFIRM_ABOVE_MONTHS, FIRST_YEAR, MAX_PERIOD_MONTHS, REPORT_STARTERS, monthsIn, periodFromMonths } from "../reports/params";
import { type ReportWorkflow, startPeriodRun } from "../reports/runs";
import { clientSupportsFormElicitation, clientSupportsTasks } from "../tasks/protocol";
import { createTaskResult } from "../tasks/report-tasks";
import { confirmationTokenField } from "../security/confirm";
import { type TenantContext, currentRole } from "../tenant/context";
import { widgetMeta } from "../ui/widgets";
import { toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";

// Step 14: generate_sales_report, the long-running tool behind MCP Tasks.
//
// It builds the same report as step 13's start_sales_report, over any run of
// whole months (up to 36), in the same Workflow. What changes is how the
// client follows it:
//
//   client declared the Tasks extension     → a task handle (CreateTaskResult) at once;
//                                             the client polls tasks/get, may answer
//                                             tasks/update, may call tasks/cancel
//   it didn't                               → an ordinary result with the reportId, and the
//                                             TaskStatus widget (or the model) polls
//                                             get_report_status
//
// A period of more than twelve months needs the requester's OK first, because
// it reads a lot of orders. A Tasks client that can show a form gets the
// question inside the task (input_required, answered with tasks/update). Every
// other client gets the plain two-call fallback: the tool refuses, the model
// asks the user, and calls again with confirmLongPeriod: true.

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const monthInput = (what: string) => z.string().regex(MONTH, "Use YYYY-MM, such as 2026-03.").describe(what);

const generateInput = z.object({
  from: monthInput("The first month to include, YYYY-MM, such as 2025-01."),
  to: monthInput("The last month to include, YYYY-MM, such as 2025-12. It can be the current month, not a later one."),
  confirmLongPeriod: z
    .boolean()
    .optional()
    .describe(
      `Only for a period of more than ${CONFIRM_ABOVE_MONTHS} months: set true after the user has agreed to the longer report. ` +
        "Leave it out otherwise.",
    ),
  // Step 20: a report costs one report-month per month covered; a big share of the allowance is confirmed first.
  confirmationToken: confirmationTokenField,
});
type GenerateInput = z.infer<typeof generateInput>;

/** What the handler reads from the request: the capabilities this request declared, and (step 20) a confirmation round. */
type RequestContext = ServerContext;

const thisMonth = (): string => new Date().toISOString().slice(0, 7);

/** Why a from/to pair can't be reported on, or null if it can. */
function periodProblem(from: string, to: string): string | null {
  if (Number(from.slice(0, 4)) < FIRST_YEAR) return `Reports start in ${FIRST_YEAR}. Choose ${FIRST_YEAR}-01 or later for "from".`;
  if (to < from) return `"to" (${to}) is before "from" (${from}). Swap them, or choose a later "to".`;
  if (to > thisMonth()) return `${to} hasn't happened yet. Choose ${thisMonth()} or an earlier month for "to".`;
  const months = monthsIn(periodFromMonths(from, to));
  if (months > MAX_PERIOD_MONTHS) return `${from} to ${to} is ${months} months; a report covers at most ${MAX_PERIOD_MONTHS}. Split it into shorter reports.`;
  return null;
}

/** The handler for one caller. Exported so tests can call it, also with a Workflow binding that fails. */
export function generateSalesReportHandler(tenant: TenantContext, binding?: ReportWorkflow) {
  return withToolErrors(
    "generate_sales_report",
    "The report may not have started. Call get_report_status (no reportId) to see your newest report before starting another.",
    limitWrites(tenant, "generate_sales_report", async (input: GenerateInput, ctx: RequestContext): Promise<CallToolResult> => {
      const { from, to, confirmLongPeriod } = input;
      const problem = periodProblem(from, to);
      if (problem) return toolError(problem);
      const period = periodFromMonths(from, to);
      const months = monthsIn(period);

      // Any current member, re-checked against D1 right before the run is recorded.
      const role = await currentRole(tenant.orgId, tenant.userId);
      if (role === null || !REPORT_STARTERS.includes(role)) {
        return toolError("You are no longer a member of this company, so you can't start a report. Nothing was started.");
      }

      // A task handle only ever goes to a request that declared the extension;
      // a question inside the task only to one that can show a form.
      const asTask = clientSupportsTasks(ctx);
      const long = months > CONFIRM_ABOVE_MONTHS;
      // Step 20: a report that takes a big share of the plan's monthly report
      // allowance is confirmed up front (chargeForReport), and that question
      // states the length too, so the user isn't asked a second time.
      const costConfirmed = await reportNeedsCostConfirmation(tenant, months);
      const askInTask = long && !costConfirmed && asTask && clientSupportsFormElicitation(ctx);
      if (long && !costConfirmed && !askInTask && confirmLongPeriod !== true) {
        return toolError(
          `${from} to ${to} is ${months} months, more than ${CONFIRM_ABOVE_MONTHS}, so it reads a lot of orders and takes longer. ` +
            "Nothing was started. Ask the user whether they want this longer report; if they agree, call generate_sales_report " +
            "again with the same months and confirmLongPeriod: true, or choose a shorter period.",
        );
      }

      // Step 20: check the plan and take the report-months (atomically) before anything starts.
      const charge = await chargeForReport(ctx, tenant, "generate_sales_report", input, months);
      // An input_required round isn't a CallToolResult either; the SDK passes it through like the task handle.
      if (!charge.ok) return charge.result as unknown as CallToolResult;

      const started = await startPeriodRun(tenant, period, { task: asTask, confirm: askInTask }, binding).catch(async (error: unknown) => {
        await charge.refund();
        throw error;
      });
      if (!started.ok) {
        await charge.refund();
        return toolError(started.message);
      }

      if (asTask) {
        const message = askInTask ? "Waiting for you to confirm the period before reading any orders." : "Starting: checking your membership.";
        // A CreateTaskResult isn't a CallToolResult (resultType "task", no
        // content), but the SDK passes any non-"complete" resultType through
        // unchanged, which is how the Tasks extension expects it on the wire.
        return createTaskResult(started.reportId, started.createdAt, started.updatedAt, message) as unknown as CallToolResult;
      }

      const output: GenerateOutput = {
        reportId: started.reportId,
        from,
        to,
        months,
        stage: "starting",
        nextStep:
          "The report is being built in the background. Call get_report_status with this reportId in a few seconds, and again " +
          "until it is awaiting approval; then a company admin publishes it with approve_report.",
      };
      return {
        content: [{ type: "text", text: `Sales report ${started.reportId} for ${from} to ${to} (${months} months) started. Nothing is ready yet. ${output.nextStep}` }],
        structuredContent: output,
      };
    }),
  );
}

export function registerGenerateSalesReport(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report for a period",
      description:
        "Build the signed-in company's sales report for a run of whole months (from and to, YYYY-MM, at most " +
        `${MAX_PERIOD_MONTHS} months), in the background: total orders, units and revenue, each month, and the top 10 ` +
        "products and customers. Any company member can start one. It returns at once, before anything is read: as a task " +
        "if your client supports MCP Tasks, otherwise with a reportId to pass to get_report_status until the report is " +
        `awaiting approval; then a company admin publishes it with approve_report. A period of more than ${CONFIRM_ABOVE_MONTHS} ` +
        "months needs the user's OK first. For one calendar year start_sales_report does the same. Each call starts a new report. " +
        "Each month covered uses one report-month of the company's monthly plan allowance (get_my_plan shows what is left); " +
        "a report that uses a quarter or more of it asks the user to confirm first.",
      inputSchema: generateInput,
      // No outputSchema on purpose: to a Tasks client this tool returns a task
      // handle, which has no structuredContent, and the SDK rejects a result
      // without it when an outputSchema is declared. The ordinary result's shape
      // is generateOutput in src/contracts/sales-report.ts, which the widget checks.
      // Adds a report, never changes data (not destructive); calling again starts another (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: widgetMeta("task-status"),
    },
    generateSalesReportHandler(tenant),
  );
}
