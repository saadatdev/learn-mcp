import { env } from "cloudflare:workers";
import type { InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { companyName } from "../auth/directory";
import { log } from "../observability/log";
import { confirmDestructive, sealBillingLink } from "../security/confirm";
import { companyUsage } from "../state/user-state-client";
import type { TenantContext } from "../tenant/context";
import { type ToolError, toolError } from "../tools/errors";
import { type CompanyPlan, type PaidPlan, type PlanLimits, currentPlan, priceLabel, upgradesFrom } from "./plans";
import { BILLING_NOT_CONFIGURED, billingConfigured } from "./stripe";

// Step 20: the plan check on every tool call, and what a report costs.
//
//   guard.ts ──► refuseIfOverPlan(tenant, tool) ──► the company's plan (KV, then Neon)
//                                                └► CompanyUsage org:<orgId>: consume 1 call
//
// The server decides, on every call, whether this company's plan allows it.
// Never the model, never the widget: hiding a button is not a control. A
// refused call does nothing and says what happened, when the allowance resets,
// and what an admin can do (BILLING.md).

/** Tools that must work when the company is over its limit, so it can see its plan and upgrade. They aren't counted. */
export const PLAN_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan"]);

/** A report that uses at least this share of the month's report allowance asks the user to confirm first. */
export const CONFIRM_REPORT_SHARE = 0.25;

/** "YYYY-MM" for the month a call counts in (UTC). */
export function usageMonth(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** When this month's allowance resets: 00:00 UTC on the first of next month, ISO. */
export function resetsAt(now = Date.now()): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

/** "December 2026": the month a call counts in. */
export function monthLabel(now = Date.now()): string {
  return new Date(now).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** "1 January 2027". */
export function dayLabel(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

// ---------------------------------------------------------------- where upgrade links may appear

export type UpgradeLinks = "all" | "not_chatgpt" | "none";

function upgradeLinksSetting(): UpgradeLinks {
  const value = (env as unknown as Record<string, string | undefined>).UPGRADE_LINKS;
  return value === "not_chatgpt" || value === "none" ? value : "all";
}

/** Is the app holding this token ChatGPT? Its client ID is a CIMD URL on an OpenAI host. */
export function isChatGpt(clientId: string): boolean {
  try {
    const host = new URL(clientId).hostname.toLowerCase();
    return ["chatgpt.com", "openai.com"].some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/**
 * May this app show plans, upgrade offers and checkout links? A listed ChatGPT
 * plugin may not (OpenAI's plugin guidelines, commerce and monetization), so a
 * ChatGPT listing runs with UPGRADE_LINKS=not_chatgpt: the limits still apply,
 * the messages just don't sell anything (DISTRIBUTION.md).
 */
export function mayOfferUpgrades(tenant: Pick<TenantContext, "clientId">): boolean {
  const setting = upgradeLinksSetting();
  return setting === "all" || (setting === "not_chatgpt" && !isChatGpt(tenant.clientId));
}

// ---------------------------------------------------------------- links

/** The Worker's public origin (BETTER_AUTH_URL), where the /billing/ pages live. */
export function publicOrigin(): string {
  return ((env as unknown as Record<string, string | undefined>).BETTER_AUTH_URL ?? "").replace(/\/+$/, "");
}

/** A sealed link that starts Stripe Checkout for this admin, company and plan. Null if it can't be made. */
export async function checkoutLink(tenant: Pick<TenantContext, "orgId" | "userId">, plan: PaidPlan): Promise<string | null> {
  const token = await sealBillingLink({ p: "checkout", o: tenant.orgId, u: tenant.userId, plan });
  return token ? `${publicOrigin()}/billing/checkout?t=${token}` : null;
}

/** A sealed link to Stripe's billing portal (change or cancel the subscription). Null if it can't be made. */
export async function portalLink(tenant: Pick<TenantContext, "orgId" | "userId">): Promise<string | null> {
  const token = await sealBillingLink({ p: "portal", o: tenant.orgId, u: tenant.userId });
  return token ? `${publicOrigin()}/billing/portal?t=${token}` : null;
}

/** What the caller can do about the plan, in one sentence (never a checkout inside the chat). */
export async function upgradeAdvice(tenant: TenantContext, plan: CompanyPlan): Promise<{ text: string; url: string | null; plan: PaidPlan | null }> {
  if (!mayOfferUpgrades(tenant)) return { text: "A company admin can tell you what the company's plan includes.", url: null, plan: null };
  const next = upgradesFrom(plan)[0];
  if (!next) return { text: `The company is already on the largest plan (${plan.plan.name}); contact Stockroom for a custom limit.`, url: null, plan: null };
  const nextPlan = next.planId as PaidPlan;
  const offer = `The ${next.name} plan (${priceLabel(next)}) allows ${next.monthlyToolCalls.toLocaleString("en-US")} tool calls and ${next.monthlyReportMonths} report-months a month`;
  if (tenant.role !== "admin") {
    const company = (await companyName(tenant.orgId)) ?? "your company";
    return { text: `${offer}. Only an owner or admin of ${company} can upgrade: ask one of them (they can use upgrade_plan or get_my_plan).`, url: null, plan: nextPlan };
  }
  if (!billingConfigured(nextPlan)) return { text: `${offer}. ${BILLING_NOT_CONFIGURED}`, url: null, plan: nextPlan };
  const url = await checkoutLink(tenant, nextPlan);
  return {
    text: url
      ? `${offer}. To upgrade, call upgrade_plan with plan "${nextPlan}", or open this link in the browser (Stripe Checkout, outside the chat; it works for 30 minutes and only for you): ${url}`
      : `${offer}. To upgrade, call upgrade_plan with plan "${nextPlan}".`,
    url,
    plan: nextPlan,
  };
}

// ---------------------------------------------------------------- the check on every call

/** The error a call over the plan's limit gets, with the reason in _meta for the audit line and the widget. */
async function overLimit(tenant: TenantContext, plan: CompanyPlan, what: string, used: number, limit: number, tool: string): Promise<ToolError> {
  const resets = resetsAt();
  const advice = await upgradeAdvice(tenant, plan);
  log.info({ event: "plan_limit_reached", tool, orgId: tenant.orgId, requestId: tenant.requestId, plan: plan.plan.planId, meter: what, used, limit });
  const planName = mayOfferUpgrades(tenant) ? `the ${plan.plan.name} plan` : "its plan";
  return {
    ...toolError(
      `Monthly limit reached: your company has used ${used.toLocaleString("en-US")} of the ${limit.toLocaleString("en-US")} ${what} ` +
        `${planName} allows in ${monthLabel()}. Nothing was done by this ${tool} call. ` +
        `The allowance resets on ${dayLabel(resets)} (00:00 UTC); calling again before then gets this same answer. ${advice.text}`,
    ),
    _meta: {
      "stockroom/rateLimited": { bucket: "plan", retryAfterMs: Date.parse(resets) - Date.now() },
      "stockroom/planLimit": { plan: plan.plan.planId, meter: what, used, limit, resetsAt: resets, upgradeUrl: advice.url },
    },
  };
}

/**
 * Count one tool call against the company's monthly plan, or return the
 * refusal. guard.ts calls it for every tool except PLAN_EXEMPT_TOOLS, after
 * the per-user rate limit and before the tool runs.
 */
export async function refuseIfOverPlan(tenant: TenantContext, tool: string): Promise<ToolError | null> {
  if (PLAN_EXEMPT_TOOLS.has(tool)) return null;
  let plan: CompanyPlan;
  try {
    plan = await currentPlan(tenant);
  } catch (error) {
    log.error({ event: "plan_check_failed", tool, orgId: tenant.orgId, requestId: tenant.requestId, message: error instanceof Error ? error.message : "unknown" });
    return toolError("Your company's plan couldn't be checked just now, so nothing was done. Try again in a moment.", "internal");
  }
  const { stub } = companyUsage(tenant);
  const answer = await stub.consume(tenant.orgId, usageMonth(), "calls", 1, plan.plan.monthlyToolCalls);
  if (!answer.ok) return toolError("Your company's usage couldn't be counted, so nothing was done. Reconnect this server and try again.", "internal");
  if (answer.allowed) return null;
  return overLimit(tenant, plan, "tool calls", answer.used, answer.limit, tool);
}

/** This month's usage for the caller's company (get_my_plan). */
export async function usageThisMonth(tenant: Pick<TenantContext, "orgId">): Promise<{ calls: number; reportMonths: number }> {
  const { stub } = companyUsage(tenant);
  const answer = await stub.usage(tenant.orgId, usageMonth());
  if (!answer.ok) throw new Error("CompanyUsage refused the company.");
  return { calls: answer.calls, reportMonths: answer.reportMonths };
}

// ---------------------------------------------------------------- what a report costs

/**
 * Will a report of this many months ask the user to confirm its cost? Then
 * that one question also covers a long period (generate_sales_report asks
 * about periods over 12 months), so the user is asked once, not twice.
 */
export async function reportNeedsCostConfirmation(tenant: TenantContext, months: number): Promise<boolean> {
  const { plan } = await currentPlan(tenant);
  return plan.monthlyReportMonths > 0 && months / plan.monthlyReportMonths >= CONFIRM_REPORT_SHARE;
}

export type ReportCharge =
  | { ok: true; plan: PlanLimits; months: number; refund: () => Promise<void> }
  | { ok: false; result: ToolError | InputRequiredResult };

/**
 * Step 20: check and take what a sales report costs, BEFORE it starts:
 *
 *  1. the plan allows a report this long (maxReportMonths);
 *  2. the months fit in what is left of this month's report allowance;
 *  3. a report that uses CONFIRM_REPORT_SHARE or more of the monthly allowance
 *     asks the user first, with step 16's sealed confirmation (a form-mode
 *     elicitation stating the share, or the two-call confirmationToken);
 *  4. the months are taken from the company's CompanyUsage object in one
 *     atomic step, so two reports started at once can't both fit in the last
 *     few months; refund() gives them back if the report then fails to start.
 *
 * Call it after the role check and input validation, right before starting.
 */
export async function chargeForReport(
  ctx: ServerContext,
  tenant: TenantContext,
  tool: string,
  args: Record<string, unknown>,
  months: number,
): Promise<ReportCharge> {
  const plan = await currentPlan(tenant);
  const limits = plan.plan;
  if (months > limits.maxReportMonths) {
    const advice = await upgradeAdvice(tenant, plan);
    return {
      ok: false,
      result: toolError(
        `A ${months}-month report is longer than ${mayOfferUpgrades(tenant) ? `the ${limits.name} plan` : "the company's plan"} allows ` +
          `(at most ${limits.maxReportMonths} months). Nothing was started. Choose a shorter period. ${advice.text}`,
      ),
    };
  }

  const month = usageMonth();
  const used = (await usageThisMonth(tenant)).reportMonths;
  const limit = limits.monthlyReportMonths;
  if (used + months > limit) {
    const base = await overLimit(tenant, plan, "report-months", used, limit, tool);
    const left = Math.max(0, limit - used);
    return {
      ok: false,
      result: {
        ...base,
        content: [{ type: "text" as const, text: `This ${months}-month report needs ${months} report-months and only ${left} are left this month. ${base.content[0]!.text}` }],
      },
    };
  }

  if (months / limit >= CONFIRM_REPORT_SHARE) {
    const share = Math.round((months / limit) * 100);
    const confirmed = await confirmDestructive(ctx, tenant, {
      tool,
      args,
      action:
        `This ${months}-month sales report uses ${months} of the ${limit} report-months ${mayOfferUpgrades(tenant) ? `in the ${limits.name} plan` : "in the company's plan"} ` +
        `this month (${share}%), leaving ${limit - used - months} until ${dayLabel(resetsAt())}. It can't be given back once it starts.`,
      word: "REPORT",
    });
    if (!confirmed.ok) return { ok: false, result: confirmed.result };
  }

  const { stub } = companyUsage(tenant);
  const taken = await stub.consume(tenant.orgId, month, "report_months", months, limit);
  if (!taken.ok) return { ok: false, result: toolError("Your company's usage couldn't be counted, so nothing was started. Try again.", "internal") };
  if (!taken.allowed) {
    // Another report took the last months between the check above and now.
    return { ok: false, result: await overLimit(tenant, plan, "report-months", taken.used, limit, tool) };
  }
  return {
    ok: true,
    plan: limits,
    months,
    refund: async () => {
      await stub.refund(tenant.orgId, month, "report_months", months);
    },
  };
}

/** Does the plan include background bulk imports? The refusal if not. */
export async function refuseUnlessImportsAllowed(tenant: TenantContext): Promise<ToolError | null> {
  const plan = await currentPlan(tenant);
  if (plan.plan.bulkImports) return null;
  const advice = await upgradeAdvice(tenant, plan);
  return toolError(
    `Bulk imports aren't included in ${mayOfferUpgrades(tenant) ? `the ${plan.plan.name} plan` : "the company's plan"}. Nothing was imported. ` +
      `Use create_order for single orders. ${advice.text}`,
  );
}
