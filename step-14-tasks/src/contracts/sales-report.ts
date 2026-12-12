import { z } from "zod";

// The shape of a sales report as get_report_status returns it (step 13), kept
// here, with no Worker imports, so the TaskStatus widget (step 14) checks the
// tool's result with the very same Zod schema the server declares as the
// tool's outputSchema. One schema: the TypeScript type, the runtime check and
// the JSON Schema the model sees.

/** The stages a report goes through (the reports table's own check lists the same; 'confirming' is step 14's). */
export const STAGES = ["starting", "confirming", "reading", "awaiting_approval", "published", "refused", "expired", "cancelled", "failed"] as const;
export type Stage = (typeof STAGES)[number];

/** A Workflow instance's own status, as Cloudflare reports it. */
export const RUN_STATUSES = ["queued", "running", "paused", "errored", "terminated", "complete", "waiting", "waitingForPause", "rollingBack", "unknown"] as const;

const tally = { orders: z.number().int(), units: z.number().int(), revenue: z.number() };

export const summarySchema = z.object({
  year: z.number().int(),
  from: z.string().optional().describe("First month covered, YYYY-MM."),
  to: z.string().optional().describe("Last month covered, YYYY-MM."),
  ...tally,
  months: z.array(z.object({ month: z.string().describe("YYYY-MM"), ...tally })),
  topProducts: z.array(z.object({ name: z.string(), ...tally })),
  topCustomers: z.array(z.object({ name: z.string(), city: z.string(), ...tally })),
  productsWithSales: z.number().int(),
  customersWithSales: z.number().int(),
});

export const statusOutput = z.object({
  reportId: z.string(),
  year: z.number().int(),
  from: z.string().describe("First month the report covers, YYYY-MM."),
  to: z.string().describe("Last month the report covers, YYYY-MM."),
  stage: z.enum(STAGES),
  finished: z.boolean().describe("True once nothing more will happen to this report (published, refused, expired, cancelled or failed)."),
  step: z.string().describe("What the run is doing now, in words."),
  runStatus: z.enum(RUN_STATUSES).nullable().describe("The background job's own status, if it could be read."),
  pagesRead: z.number().int(),
  ordersRead: z.number().int(),
  startedByYou: z.boolean(),
  approvedByYou: z.boolean(),
  reason: z.string().nullable().describe("Why the report was refused, expired, cancelled or failed, if it was."),
  summary: summarySchema.nullable().describe("The report, once it is awaiting approval or published."),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  nextStep: z.string(),
});
export type StatusOutput = z.infer<typeof statusOutput>;

/** What generate_sales_report returns to a client without the Tasks extension (and what opens the TaskStatus widget). */
export const generateOutput = z.object({
  reportId: z.uuid().describe("Pass this to get_report_status, approve_report or cancel_sales_report."),
  from: z.string().describe("First month, YYYY-MM."),
  to: z.string().describe("Last month, YYYY-MM."),
  months: z.number().int(),
  stage: z.literal("starting"),
  nextStep: z.string(),
});
export type GenerateOutput = z.infer<typeof generateOutput>;
