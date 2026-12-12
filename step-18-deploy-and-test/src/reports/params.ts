import { z } from "zod";
import { TENANT_ID, type Role } from "../tenant/context";
import { type TenantEnvelope, tenantEnvelopeSchema } from "../tenant/keys";

// What a sales-report run is given, and who may do what with it (step 13).

// The Workflow's name is <Worker name>-sales-report, declared per environment in
// cloudflare.config.ts (environments.ts). The code reaches it only through the
// SALES_REPORTS binding (src/reports/runs.ts), so it never needs the name.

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

// ---------------------------------------------------------------- step 14: periods and confirmation

/** The longest period one report may cover (generate_sales_report). */
export const MAX_PERIOD_MONTHS = 36;
/** A report of more months than this needs the requester's confirmation before it reads anything. */
export const CONFIRM_ABOVE_MONTHS = 12;

/** The event the Workflow waits for while a report is 'confirming'; tasks/update sends it. */
export const CONFIRM_EVENT = "period-confirmation";
/**
 * How long a report waits for its requester's confirmation. Short on purpose:
 * the person is usually right there in the chat. If no answer comes, the
 * report ends as expired and nothing was read.
 */
export const CONFIRM_TIMEOUT = "1 day";

/**
 * The key of the one input request a report task ever makes. The Tasks
 * extension requires a key never to be reused within a task, and a task asks
 * this question at most once, so a fixed key is unique for the task's life.
 */
export const CONFIRM_INPUT_KEY = "confirm_period";

/** "YYYY-MM-01": the first day of a month, how a period's bounds are stored. */
const MONTH_START = /^\d{4}-(0[1-9]|1[0-2])-01$/;

/** A run of whole months: start is the first day of the first month, end the first day AFTER the last month. */
export const periodSchema = z
  .strictObject({ start: z.string().regex(MONTH_START), end: z.string().regex(MONTH_START) })
  .refine(({ start, end }) => {
    const months = monthsIn({ start, end });
    return months >= 1 && months <= MAX_PERIOD_MONTHS && Number(start.slice(0, 4)) >= FIRST_YEAR;
  }, "A period is 1 to 36 whole months, from 2000 on.");
export type Period = z.infer<typeof periodSchema>;

/** How many months a period covers. */
export function monthsIn(period: Period): number {
  const [sy, sm] = period.start.split("-").map(Number) as [number, number];
  const [ey, em] = period.end.split("-").map(Number) as [number, number];
  return (ey - sy) * 12 + (em - sm);
}

/** "YYYY-MM" plus n months, as "YYYY-MM-01". */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const total = y * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}-01`;
}

/** The period from the first to the last month given ("YYYY-MM", both included). */
export function periodFromMonths(from: string, to: string): Period {
  return { start: `${from}-01`, end: addMonths(to, 1) };
}

/** The period a run covers: its own, or (a step 13 run) its calendar year. */
export function periodOf(params: Pick<ReportParams, "year" | "period">): Period {
  return params.period ?? { start: `${params.year}-01-01`, end: `${params.year + 1}-01-01` };
}

/** The confirmation tasks/update hands the Workflow: who answered, in which request, and the answer. */
export const confirmationSchema = z.strictObject({
  userId: z.string().regex(TENANT_ID),
  requestId: z.string().min(1).max(100),
  confirmed: z.boolean(),
});
export type Confirmation = z.infer<typeof confirmationSchema>;

/**
 * The run's params: who it is for (the tenant envelope), which report and
 * which year. Step 14 adds two optional fields: the period (when it isn't one
 * calendar year) and confirm (wait for the requester's yes before reading).
 * Nothing else: strictObject refuses any other field.
 */
export const reportParamsSchema = z.strictObject({
  v: z.literal(1),
  envelope: tenantEnvelopeSchema,
  reportId: z.uuid(),
  year: z.number().int().min(FIRST_YEAR).max(2100),
  period: periodSchema.optional(),
  confirm: z.boolean().optional(),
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

/** The params for a new run over `period` (step 14), confirming first if `confirm`. Its year is the year the period starts in. */
export function periodReportParams(envelope: TenantEnvelope, reportId: string, period: Period, confirm: boolean): ReportParams {
  return { v: 1, envelope, reportId, year: Number(period.start.slice(0, 4)), period, ...(confirm ? { confirm: true } : {}) };
}

// The stages a report goes through live in src/contracts/sales-report.ts, which
// the TaskStatus widget shares; re-exported here for the Workflow and the tools.
export { STAGES, type Stage } from "../contracts/sales-report";
import type { Stage } from "../contracts/sales-report";

/** Stages after which nothing more happens to a report. */
export const FINAL_STAGES: readonly Stage[] = ["published", "refused", "expired", "cancelled", "failed"];

export const isFinal = (stage: Stage): boolean => FINAL_STAGES.includes(stage);
