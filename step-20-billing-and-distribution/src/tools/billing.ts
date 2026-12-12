import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { companyName } from "../auth/directory";
import { checkoutLink, mayOfferUpgrades, monthLabel, portalLink, resetsAt, usageThisMonth } from "../billing/meter";
import { type PaidPlan, currentPlan, priceLabel, upgradesFrom } from "../billing/plans";
import { BILLING_NOT_CONFIGURED, billingConfigured, billingSetup } from "../billing/stripe";
import { type PlanOutput, describePlan, planOutputSchema } from "../contracts/plan";
import { askToOpenUrl } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { widgetMeta } from "../ui/widgets";
import { refuseUnlessAdmin } from "./admin-only";
import { toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";

// Step 20: the two billing tools.
//
//   get_my_plan    anyone: the company's plan, this month's usage against it,
//                  and (for an owner or admin) upgrade links that open Stripe
//                  Checkout in the browser. Opens the PlanUsage widget.
//   upgrade_plan   owners and admins: send the user to Stripe Checkout for a
//                  bigger plan, through a URL-mode elicitation (or the plain
//                  link for clients without it). It never changes the plan:
//                  only Stripe's signed webhook does (src/billing/webhook.ts).
//
// Neither is counted against the plan (src/billing/meter.ts), so a company
// over its limit can always see where it stands and upgrade. Neither takes a
// company or user: both come from the verified token.

/** The plan in words for a summary line ("1,000 tool calls and 24 report-months a month, ..."). */
function planSummary(p: { monthlyToolCalls: number; monthlyReportMonths: number; maxReportMonths: number; bulkImports: boolean }): string {
  return (
    `${p.monthlyToolCalls.toLocaleString("en-US")} tool calls and ${p.monthlyReportMonths} report-months a month, ` +
    `reports up to ${p.maxReportMonths} months${p.bulkImports ? ", bulk imports" : ", no bulk imports"}`
  );
}

/** get_my_plan's answer for one caller. Exported for the tests. */
export async function myPlan(tenant: TenantContext): Promise<PlanOutput> {
  const [plan, usage, company] = await Promise.all([currentPlan(tenant), usageThisMonth(tenant), companyName(tenant.orgId)]);
  const limits = plan.plan;
  const offers = mayOfferUpgrades(tenant);
  const admin = tenant.role === "admin";
  const configured = billingConfigured();

  const upgrades = offers
    ? await Promise.all(
        upgradesFrom(plan).map(async (p) => ({
          plan: p.planId as PaidPlan,
          name: p.name,
          price: priceLabel(p),
          summary: planSummary(p),
          url: admin && billingConfigured(p.planId as PaidPlan) ? await checkoutLink(tenant, p.planId as PaidPlan) : null,
        })),
      )
    : [];
  const manageUrl = offers && admin && plan.hasStripeCustomer && billingSetup().checkout ? await portalLink(tenant) : null;

  const note = !offers
    ? "A company admin can tell you more about the company's plan."
    : !configured
      ? BILLING_NOT_CONFIGURED
      : !admin
        ? "Only an owner or admin of the company can change its plan."
        : upgrades.length
          ? "To upgrade, call upgrade_plan, or open an upgrade link: Stripe Checkout opens in the browser, outside the chat. The plan changes only when Stripe confirms the payment."
          : "This is the largest plan. Use the billing link to change or cancel it.";

  return {
    company: company ?? "Your company",
    plan: offers
      ? { id: limits.planId, name: limits.name, price: priceLabel(limits), status: plan.status }
      : // A ChatGPT listing may not show or promote plans: the limits still show, the plan's name and price don't.
        { id: limits.planId, name: "Current plan", price: "", status: plan.status },
    month: monthLabel(),
    resetsAt: resetsAt(),
    usage: [
      { meter: "calls", label: "tool calls", used: usage.calls, limit: limits.monthlyToolCalls, remaining: Math.max(0, limits.monthlyToolCalls - usage.calls) },
      {
        meter: "report_months",
        label: "report-months",
        used: usage.reportMonths,
        limit: limits.monthlyReportMonths,
        remaining: Math.max(0, limits.monthlyReportMonths - usage.reportMonths),
      },
    ],
    features: { maxReportMonths: limits.maxReportMonths, bulkImports: limits.bulkImports },
    periodEnd: plan.currentPeriodEnd,
    billing: { configured, offersUpgrades: offers, canManage: admin, upgrades, manageUrl },
    note,
  };
}

export function registerGetMyPlan(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Show the company's plan and usage",
      description:
        "Show the signed-in company's plan and how much of this month's allowance it has used: tool calls (every call " +
        "counts, reads included) and report-months (the months covered by sales reports started this month), when the " +
        "allowance resets, the longest report the plan allows and whether it includes bulk imports. For an owner or admin " +
        "it also gives upgrade links that open Stripe Checkout in the browser, outside the chat. Use it when the user asks " +
        "about their plan, usage, limits or billing, after a 'Monthly limit reached' answer, or to check whether an upgrade " +
        "has gone through. It doesn't count against the allowance. Read-only.",
      inputSchema: z.object({}),
      outputSchema: planOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("plan-usage"),
    },
    withToolErrors("get_my_plan", "Nothing was changed. Try again in a moment.", async () => {
      const output = await myPlan(tenant);
      return { content: [{ type: "text" as const, text: describePlan(output) }], structuredContent: output };
    }),
  );
}

// ---------------------------------------------------------------- upgrade_plan

const upgradeInput = z.object({
  plan: z.enum(["pro", "team"]).describe("The plan to move to: pro or team. get_my_plan lists what each includes and costs."),
});
type UpgradeInput = z.infer<typeof upgradeInput>;

const upgradeOutput = z.object({
  plan: z.enum(["pro", "team"]),
  checkoutUrl: z.string().nullable().describe("The link that opens Stripe Checkout in the browser (30 minutes, only for this admin)."),
  status: z.enum(["link", "opened", "not_opened"]).describe("link: show the user the link. opened: they opened Stripe. not_opened: they declined."),
  nextStep: z.string(),
});

/** What the model must never claim: the plan changes only when Stripe's webhook says so. */
const ONLY_STRIPE =
  "The plan has NOT changed yet: it changes only when Stripe confirms the payment, usually within seconds of paying. " +
  "Don't tell the user it has changed; call get_my_plan to check.";

/** The handler for one caller. Exported for the tests. */
export function upgradePlanHandler(tenant: TenantContext) {
  return withToolErrors(
    "upgrade_plan",
    "Nothing was charged and the plan didn't change. Try again in a moment.",
    // Not read-only, so like every such tool it counts against the user's write limit (step 11).
    limitWrites(tenant, "upgrade_plan", async (args: UpgradeInput, ctx: ServerContext) => {
      const { plan } = args;
      const forbidden = await refuseUnlessAdmin(tenant, "upgrade_plan", "change the company's plan");
      if (forbidden) return forbidden;
      if (!billingConfigured(plan)) return toolError(BILLING_NOT_CONFIGURED);

      const current = await currentPlan(tenant);
      const target = current.plans.find((p) => p.planId === plan)!;
      if (target.sortOrder <= current.plan.sortOrder) {
        return toolError(
          `The company is already on the ${current.plan.name} plan, which ${target.sortOrder === current.plan.sortOrder ? "is" : "is bigger than"} ${target.name}. ` +
            "Nothing was changed. To change or cancel the subscription, use the billing link from get_my_plan.",
        );
      }
      const url = await checkoutLink(tenant, plan);
      if (!url) return toolError("The checkout link couldn't be made: this server isn't set up to seal links. Nothing was charged.", "internal");

      const company = (await companyName(tenant.orgId)) ?? "your company";
      const asked = await askToOpenUrl(ctx, tenant, {
        tool: "upgrade_plan",
        args,
        key: "checkout",
        message:
          `Upgrade ${company} to ${target.name} (${priceLabel(target)}: ${planSummary(target)}). ` +
          "This opens Stripe Checkout in your browser; you pay there, never in this chat. The plan changes once Stripe confirms the payment.",
        url,
      });
      if (asked.kind === "ask") return asked.result;
      if (asked.kind === "refused") return asked.result;

      if (asked.kind === "answered") {
        const opened = asked.action === "accept";
        const output = {
          plan,
          checkoutUrl: null,
          status: opened ? ("opened" as const) : ("not_opened" as const),
          nextStep: opened ? ONLY_STRIPE : "The user didn't open Stripe Checkout. Nothing was charged and the plan is unchanged.",
        };
        return { content: [{ type: "text" as const, text: output.nextStep }], structuredContent: output };
      }

      // A client without URL-mode elicitation: the plain link, opened by the user, outside the chat.
      const output = {
        plan,
        checkoutUrl: url,
        status: "link" as const,
        nextStep:
          `Give the user this link to upgrade ${company} to ${target.name} (${priceLabel(target)}). It opens Stripe Checkout in the ` +
          `browser, works for 30 minutes and only for them: ${url} . Never ask for card details in the chat. ${ONLY_STRIPE}`,
      };
      return { content: [{ type: "text" as const, text: output.nextStep }], structuredContent: output };
    }),
  );
}

export function registerUpgradePlan(server: McpServer, tenant: TenantContext): void {
  // A ChatGPT directory listing may not sell or promote a subscription
  // (DISTRIBUTION.md): with UPGRADE_LINKS=not_chatgpt the tool isn't offered there at all.
  if (!mayOfferUpgrades(tenant)) return;
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade of the signed-in company to the pro or team plan. Owners and admins only. It sends the user to " +
        "Stripe Checkout in the browser (through a URL request your client shows, or a link to give them): payment happens " +
        "only on Stripe's page, never in the chat, and you must never ask for card details. It does NOT change the plan " +
        "itself: the plan changes when Stripe confirms the payment, so check with get_my_plan afterwards. Use it when the " +
        "user asks to upgrade, or agrees to after a 'Monthly limit reached' answer. It doesn't count against the allowance.",
      inputSchema: upgradeInput,
      outputSchema: upgradeOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    upgradePlanHandler(tenant),
  );
}
