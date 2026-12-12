import { z } from "zod";

// Step 20: what get_my_plan returns, shared by the tool and the PlanUsage
// widget (widgets/plan-usage.tsx). Pure Zod: no Worker or DOM APIs, so the
// widget bundle can import it.
//
// Every number is worked out on the server. The widget only draws them, and its
// upgrade and billing buttons open the server's own links (Stripe outside the
// chat) with the host's openLink. No checkout lives inside the widget.

export const METER_KINDS = ["calls", "report_months"] as const;

export const usageLineSchema = z.object({
  meter: z.enum(METER_KINDS),
  label: z.string().describe("What is counted, in words: tool calls, or report-months (months covered by sales reports)."),
  used: z.number().int(),
  limit: z.number().int(),
  remaining: z.number().int(),
});
export type UsageLine = z.infer<typeof usageLineSchema>;

export const upgradeSchema = z.object({
  plan: z.enum(["pro", "team"]),
  name: z.string(),
  price: z.string(),
  summary: z.string(),
  url: z
    .string()
    .nullable()
    .describe("A link that opens Stripe Checkout in the browser for this admin (30 minutes); null for members, or when billing isn't configured."),
});

export const planOutputSchema = z.object({
  company: z.string(),
  plan: z.object({
    id: z.enum(["free", "pro", "team"]),
    name: z.string(),
    price: z.string(),
    status: z.enum(["default", "active", "past_due", "canceled"]).describe("default: never paid. active, past_due, canceled: the Stripe subscription."),
  }),
  month: z.string().describe("The month the usage counts in, such as December 2026 (UTC)."),
  resetsAt: z.string().describe("When this month's allowance resets (ISO, 00:00 UTC on the 1st)."),
  usage: z.array(usageLineSchema),
  features: z.object({ maxReportMonths: z.number().int(), bulkImports: z.boolean() }),
  periodEnd: z.string().nullable().describe("When the paid period ends, for a paid plan."),
  billing: z.object({
    configured: z.boolean().describe("Whether this server can take payment (Stripe test mode)."),
    offersUpgrades: z.boolean().describe("False where plans may not be promoted (a ChatGPT directory listing)."),
    canManage: z.boolean().describe("Whether the caller is an owner or admin, who may change the plan."),
    upgrades: z.array(upgradeSchema),
    manageUrl: z.string().nullable().describe("Stripe's billing page (change or cancel), for an admin of a company that has paid."),
  }),
  note: z.string(),
});
export type PlanOutput = z.infer<typeof planOutputSchema>;

/** The answer in words, for the model and for hosts without widgets. */
export function describePlan(p: PlanOutput): string {
  const usage = p.usage.map((u) => `${u.used.toLocaleString("en-US")} of ${u.limit.toLocaleString("en-US")} ${u.label}`).join(", ");
  const status = p.plan.status === "past_due" ? " (payment past due)" : p.plan.status === "canceled" ? " (subscription cancelled)" : "";
  const head = p.billing.offersUpgrades
    ? `${p.company} is on the ${p.plan.name} plan (${p.plan.price})${status}.`
    : `${p.company}'s usage this month${status}:`;
  return `${head} In ${p.month} it has used ${usage}; the allowance resets on ${p.resetsAt.slice(0, 10)}. ${p.note}`.trim();
}
