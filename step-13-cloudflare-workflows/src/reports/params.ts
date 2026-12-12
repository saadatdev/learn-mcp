import { z } from "zod";
import { TENANT_ID, type Role } from "../tenant/context";
import { type TenantEnvelope, tenantEnvelopeSchema } from "../tenant/keys";

// What a sales-report run is given, and who may do what with it (step 13).

/** The Workflow's name, as declared in cloudflare.config.ts. It carries the step number, like the queues. */
export const SALES_REPORT_WORKFLOW = "learn-mcp-step-13-sales-report";

/**
 * Who may start a report: any current member. Reading the company's sales is
 * open to members everywhere else in the server, so building a summary of
 * them is too. The member's right is re-checked before every step.
 */
export const REPORT_STARTERS: readonly Role[] = ["admin", "member"];

/**
 * Who may approve (publish) a report: admins only. Checked by approve_report
 * when the approval is given AND again by the publish step just before it
 * publishes, because the approver may have been demoted or removed meanwhile.
 */
export const REPORT_APPROVERS: readonly Role[] = ["admin"];

/** The event the publish step waits for; approve_report sends it. */
export const APPROVAL_EVENT = "report-approval";

/**
 * How long a finished report waits for approval before the run ends as
 * expired. A waiting instance uses no CPU, so a week costs nothing; it is a
 * limit so that a forgotten report doesn't sit in "awaiting approval" forever.
 */
export const APPROVAL_TIMEOUT = "7 days";

/** Orders read per page: one page is one step, and its saved result stays a few KB. */
export const PAGE_SIZE = 200;
/** At most this many pages (50,000 orders a year); beyond that the run fails with a clear reason. */
export const MAX_PAGES = 250;

/** The earliest year a report can cover (orders start in 2000, by the orders table's own check). */
export const FIRST_YEAR = 2000;

/** The run's params: who it is for (the tenant envelope), which report and which year. Nothing else. */
export const reportParamsSchema = z.strictObject({
  v: z.literal(1),
  envelope: tenantEnvelopeSchema,
  reportId: z.uuid(),
  year: z.number().int().min(FIRST_YEAR).max(2100),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** The approval event's payload: who approved, in which request. No role: the publish step reads it again. */
export const approvalSchema = z.strictObject({
  approverId: z.string().regex(TENANT_ID),
  requestId: z.string().min(1).max(100),
});
export type Approval = z.infer<typeof approvalSchema>;

/** The params for a new run of `year`'s report, started by the request in `envelope`. */
export function reportParams(envelope: TenantEnvelope, reportId: string, year: number): ReportParams {
  return { v: 1, envelope, reportId, year };
}

/** The stages a report goes through (the reports table's own check lists the same). */
export const STAGES = ["starting", "reading", "awaiting_approval", "published", "refused", "expired", "cancelled", "failed"] as const;
export type Stage = (typeof STAGES)[number];

/** Stages after which nothing more happens to a report. */
export const FINAL_STAGES: readonly Stage[] = ["published", "refused", "expired", "cancelled", "failed"];

export const isFinal = (stage: Stage): boolean => FINAL_STAGES.includes(stage);
