import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { type PageTotals, computeReport } from "./aggregate";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type Approval,
  CONFIRM_EVENT,
  CONFIRM_TIMEOUT,
  type Confirmation,
  MAX_PAGES,
  PAGE_SIZE,
  type ReportParams,
  periodOf,
  reportParamsSchema,
} from "./params";
import {
  type Cursor,
  type PageRead,
  type Stopped,
  applyConfirmation,
  askConfirmation,
  beginReport,
  confirmationTimedOut,
  expireReport,
  failReport,
  publishReport,
  readPage,
  saveReport,
} from "./steps";
import { log } from "../observability/log";
import { annotateActiveSpan, linkToOrigin, tenantAttributes } from "../observability/trace";
import { loggableError } from "../tools/errors";

// The sales-report Workflow (step 13): one durable job with ordered steps.
//
//   check-starter          is the starter still a member? the run begins
//   ask-confirmation       step 14, only a run with params.confirm (a period of
//   wait-for-confirmation  more than 12 months asked for as an MCP task): wait
//   check-confirmation     for the requester's yes, sent by tasks/update; the
//                          task shows input_required meanwhile
//   read-orders-page-1..n  one page of the period's orders per step, summed
//   compute-totals         months, top products, top customers
//   save-report            the report row, now awaiting approval
//   wait-for-approval      step.waitForEvent, up to APPROVAL_TIMEOUT
//   publish-report         re-check approver and starter, then publish
//
// The class only orders the steps; what each does, and why it is safe to run
// twice, is in steps.ts. Each step.do result is saved by Workflows, so after a
// crash or a deploy the run picks up at the first step that hadn't finished,
// and the pages already read are not read again.
//
// The step names are fixed or numbered (never built from data or time), so a
// replay finds the same saved results. It is declared in cloudflare.config.ts
// (exports.workflow) and started only by src/reports/runs.ts.

/** Retries for a step that touches Neon: a dropped connection or a busy database gets three more tries. */
const DATABASE_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "30 seconds",
};

/** How a run ended. get_report_status reads the report row in Neon, so this is for the Workflow's own logs and dashboard. */
export type RunOutcome =
  | { outcome: "published"; orders: number }
  | { outcome: "expired" }
  | { outcome: "refused"; reason: string }
  | { outcome: "stopped"; why: string }
  | { outcome: "failed"; reason: string };

const TOO_MANY_ORDERS = `The year has more than ${MAX_PAGES * PAGE_SIZE} orders, more than one report can read. The report was not finished.`;
const STEP_KEPT_FAILING = "A step of the report kept failing after its retries (the database may have been unavailable), so the report was not finished. Start a new report to try again.";

/** Turn a step that stopped the run into the run's outcome. */
function stoppedRun(stopped: Stopped): RunOutcome {
  switch (stopped.outcome) {
    case "refused":
      return { outcome: "refused", reason: stopped.reason };
    case "stopped":
      return { outcome: "stopped", why: `the report was already ${stopped.stage}` };
    case "not_found":
      return { outcome: "stopped", why: "no matching report row for this run's company, user and year" };
    case "no_company":
      return { outcome: "stopped", why: "the company no longer exists" };
  }
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<RunOutcome> {
    // The params are data like any other: checked, strictly, before anything
    // runs. The report ID must be this instance's own ID, so a run can only
    // ever work on the row that was recorded for it. A bad run writes nothing.
    const parsed = reportParamsSchema.safeParse(event.payload);
    if (!parsed.success || parsed.data.reportId !== event.instanceId) {
      throw new NonRetryableError("The run's params are not a valid sales-report request, so nothing was done.");
    }
    const params = parsed.data;
    // Step 17: label this invocation's trace with the company, user and
    // request, and link it to the workflow.create span of the tool call that
    // started the run. run() is replayed once per step, so each replay's
    // trace gets the same labels and link.
    annotateActiveSpan({ ...tenantAttributes(params.envelope), "workflow.name": "SalesReportWorkflow", "workflow.instance_id": event.instanceId });
    linkToOrigin(params.envelope.trace, "started_by");

    try {
      const began = await step.do("check-starter", DATABASE_STEP, () => beginReport(params));
      if (!began.ok) return stoppedRun(began);

      // Step 14: a long report waits for its requester's yes before it reads
      // anything. Like the approval, the wait uses no CPU; the answer arrives
      // as an event (tasks/update), and check-confirmation re-checks the
      // requester's membership NOW, after the wait, before going on.
      if (params.confirm) {
        const asked = await step.do("ask-confirmation", DATABASE_STEP, () => askConfirmation(params));
        if (!asked.ok) return stoppedRun(asked);
        let answer: Confirmation;
        try {
          const received = await step.waitForEvent<Confirmation>("wait-for-confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
          answer = received.payload;
        } catch {
          const timedOut = await step.do("confirmation-timed-out", DATABASE_STEP, () => confirmationTimedOut(params));
          return timedOut.ok ? { outcome: "expired" } : stoppedRun(timedOut);
        }
        const confirmed = await step.do("check-confirmation", DATABASE_STEP, () => applyConfirmation(params, answer));
        if (!confirmed.ok) return stoppedRun(confirmed);
      }

      // Read the year a page at a time. Each page is its own step, so a retry
      // re-reads one page, not the whole year, and progress shows in the status.
      const pages: PageTotals[] = [];
      let after: Cursor | null = null;
      let orders = 0;
      for (let page = 1; ; page++) {
        if (page > MAX_PAGES) {
          await step.do("too-many-orders", DATABASE_STEP, () => failReport(params, TOO_MANY_ORDERS));
          return { outcome: "failed", reason: TOO_MANY_ORDERS };
        }
        const cursor: Cursor | null = after;
        const ordersBefore = orders;
        const read: PageRead | Stopped = await step.do(`read-orders-page-${page}`, DATABASE_STEP, (): Promise<PageRead | Stopped> => readPage(params, page, cursor, ordersBefore));
        if (!read.ok) return stoppedRun(read);
        pages.push(read.totals);
        orders += read.count;
        after = read.next;
        if (after === null) break;
      }

      // Pure arithmetic on the saved page totals; a step so the totals are saved too.
      const totals = await step.do("compute-totals", async () => computeReport(periodOf(params), pages));
      const saved = await step.do("save-report", DATABASE_STEP, () => saveReport(params, totals, pages.length));
      if (!saved.ok) return stoppedRun(saved);

      // Wait for an admin's approval (approve_report sends the event). A
      // waiting run uses no CPU; if no approval comes in time, waitForEvent
      // throws and the report is marked expired instead of published.
      let approval: Approval;
      try {
        const received = await step.waitForEvent<Approval>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        approval = received.payload;
      } catch {
        const expired = await step.do("expire-report", DATABASE_STEP, () => expireReport(params));
        return expired.ok ? { outcome: "expired" } : stoppedRun(expired);
      }

      // The approval may be days old: publishReport checks the approver and
      // the starter again, right now, before it publishes.
      const published = await step.do("publish-report", DATABASE_STEP, () => publishReport(params, approval));
      return published.ok ? { outcome: "published", orders: totals.orders } : stoppedRun(published);
    } catch (error) {
      // A step that failed after all its retries (or a NonRetryableError):
      // record why on the report so get_report_status can say so, then let the
      // run end as errored. The reason is fixed text; the error itself (which
      // may hold database details) goes only to the Worker's logs.
      log.error({ event: "sales_report_failed", org: params.envelope.orgId, requestId: params.envelope.requestId, reportId: params.reportId, error: loggableError(error) });
      await step.do("record-failure", DATABASE_STEP, () => failReport(params, STEP_KEPT_FAILING));
      throw error;
    }
  }
}
