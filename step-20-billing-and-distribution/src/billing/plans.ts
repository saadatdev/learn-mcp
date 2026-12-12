import { env } from "cloudflare:workers";
import { z } from "zod";
import { type TenantQuery, type TenantRoute, forTenant } from "../db/client";
import { forget, readThrough } from "../tenant/cache";
import type { TenantContext } from "../tenant/context";

// Step 20: the plans, and which one a company is on (BILLING.md).
//
// The plans and their monthly limits are rows in Neon (billing_plans,
// migration 0016), the same for every company. A company's plan is its row in
// company_plans, which only the Stripe webhook changes (src/billing/webhook.ts).
// A company with no row is on the default plan: free, unless DEFAULT_PLAN says
// otherwise (only the test configuration does, see vitest.config.ts).
//
// Every tool call needs the plan (src/billing/meter.ts), so it is cached per
// company in Workers KV under org:<orgId>:plan for a few minutes. Neon stays the
// source of truth: the webhook clears the entry after every change, and
// background work (imports, reports) reads Neon directly, in the same
// transaction as the work it checks.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
/** The plans someone can buy. */
export const PAID_PLANS = ["pro", "team"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

export const planLimitsSchema = z.object({
  planId: z.enum(PLAN_IDS),
  name: z.string(),
  sortOrder: z.number().int(),
  monthlyPriceCents: z.number().int(),
  monthlyToolCalls: z.number().int(),
  monthlyReportMonths: z.number().int(),
  maxReportMonths: z.number().int(),
  bulkImports: z.boolean(),
});
export type PlanLimits = z.infer<typeof planLimitsSchema>;

export const PLAN_STATUSES = ["default", "active", "past_due", "canceled"] as const;

export const companyPlanSchema = z.object({
  /** The plan in force now. */
  plan: planLimitsSchema,
  /** default: no row (never paid); active, past_due, canceled: Stripe's subscription state. */
  status: z.enum(PLAN_STATUSES),
  /** When the paid period ends (ISO), or null. */
  currentPeriodEnd: z.string().nullable(),
  /** Whether the company has a Stripe customer (so an admin can open the billing portal). */
  hasStripeCustomer: z.boolean(),
  /** Every plan, cheapest first, for upgrade offers. */
  plans: z.array(planLimitsSchema),
});
export type CompanyPlan = z.infer<typeof companyPlanSchema>;

/** The plan a company with no company_plans row is on. */
export function defaultPlanId(): PlanId {
  const value = (env as unknown as Record<string, string | undefined>).DEFAULT_PLAN;
  return (PLAN_IDS as readonly string[]).includes(value ?? "") ? (value as PlanId) : "free";
}

/**
 * The plans catalog. Not company data (no org_id), so it needs no company
 * filter; but a TenantQuery always binds the company as $1, and Postgres
 * refuses a parameter the statement never uses, so it is named once, harmlessly.
 */
export const PLANS_SQL = `
  SELECT p.plan_id AS "planId", p.name, p.sort_order AS "sortOrder", p.monthly_price_cents AS "monthlyPriceCents",
         p.monthly_tool_calls AS "monthlyToolCalls", p.monthly_report_months AS "monthlyReportMonths",
         p.max_report_months AS "maxReportMonths", p.bulk_imports AS "bulkImports"
    FROM public.billing_plans AS p
   WHERE $1::text IS NOT NULL
   ORDER BY p.sort_order`;

/** The company's plan row, if it has one. */
export const COMPANY_PLAN_SQL = `
  SELECT cp.plan_id, cp.status, cp.current_period_end, cp.stripe_customer_id
    FROM public.company_plans AS cp
   WHERE cp.org_id = $1`;

type CompanyPlanRow = { plan_id: PlanId; status: "active" | "past_due" | "canceled"; current_period_end: Date | string | null; stripe_customer_id: string | null };

/** The company's plan and its Stripe customer, read inside a transaction that is already set to the company. */
export async function planInTransaction(query: TenantQuery): Promise<CompanyPlan & { stripeCustomerId: string | null }> {
  const plans = (await query<PlanLimits>(PLANS_SQL)).map((p) => planLimitsSchema.parse(p));
  const [row] = await query<CompanyPlanRow>(COMPANY_PLAN_SQL);
  const planId = row?.plan_id ?? defaultPlanId();
  const plan = plans.find((p) => p.planId === planId);
  if (!plan) throw new Error(`The plans table has no plan ${planId}. Run the billing migration (0016).`);
  const end = row?.current_period_end ?? null;
  return {
    plan,
    status: row?.status ?? "default",
    currentPeriodEnd: end === null ? null : new Date(end).toISOString(),
    hasStripeCustomer: Boolean(row?.stripe_customer_id),
    stripeCustomerId: row?.stripe_customer_id ?? null,
    plans,
  };
}

/** The company's plan from Neon (no cache), with its Stripe customer ID: for checkout and the billing portal. */
export async function readPlan(route: TenantRoute): Promise<CompanyPlan & { stripeCustomerId: string | null }> {
  return forTenant(route, (query) => planInTransaction(query));
}

/** The caller's company's plan, from the KV cache or Neon. Used on every tool call. */
export async function currentPlan(tenant: TenantContext): Promise<CompanyPlan> {
  const { value } = await readThrough(tenant, "plan", companyPlanSchema, async () => {
    const { stripeCustomerId: _notCached, ...plan } = await readPlan(tenant);
    return plan;
  });
  return value;
}

/** Clear the cached plan after the webhook changed it. */
export function forgetPlan(orgId: string): Promise<void> {
  return forget({ orgId }, "plan");
}

/** The plans above the company's current one, cheapest first. */
export function upgradesFrom(plan: CompanyPlan): PlanLimits[] {
  return plan.plans.filter((p) => p.sortOrder > plan.plan.sortOrder && p.planId !== "free");
}

/** "$49/month" (prices are in US cents). */
export function priceLabel(plan: PlanLimits): string {
  return plan.monthlyPriceCents === 0 ? "free" : `$${(plan.monthlyPriceCents / 100).toFixed(plan.monthlyPriceCents % 100 ? 2 : 0)}/month`;
}
