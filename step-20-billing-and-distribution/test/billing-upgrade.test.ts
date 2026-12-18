import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { auth } from "../src/auth/auth";
import { checkoutLink, isChatGpt, mayOfferUpgrades, portalLink, refuseIfOverPlan, usageMonth } from "../src/billing/meter";
import { type PlanId, forgetPlan } from "../src/billing/plans";
import { handleBillingRequest } from "../src/billing/routes";
import { BILLING_NOT_CONFIGURED } from "../src/billing/stripe";
import { type PlanOutput, describePlan } from "../src/contracts/plan";
import { sealBillingLink } from "../src/security/confirm";
import { createServer } from "../src/server";
import { companyUsage } from "../src/state/user-state-client";
import type { TenantContext } from "../src/tenant/context";
import { myPlan } from "../src/tools/billing";
import { type TestCompany, callOk, inOwnerTransaction, userWithCompany } from "./companies";
import { type RpcReply, type ToolReply, callTool, eraWithCapabilities, listTools, rpc, textOf } from "./mcp";
import { call, claimsOf, connect } from "./oauth";
import { readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// Step 20: upgrade_plan (admin only, billing-not-configured, URL-mode
// elicitation and link fallback), /billing/checkout & /billing/portal routes,
// and UPGRADE_LINKS=not_chatgpt / none.

const vars = env as unknown as Record<string, string | undefined>;
const URL_ERA = eraWithCapabilities({ elicitation: { url: {} } });

const ALL_TEST_STRIPE = {
  STRIPE_SECRET_KEY: "sk_test_0123456789abcdef0123456789",
  STRIPE_WEBHOOK_SECRET: "whsec_0123456789abcdef0123456789",
  STRIPE_PRICE_PRO: "price_testpro001",
  STRIPE_PRICE_TEAM: "price_testteam001",
};

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(overrides).map((k) => [k, vars[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete vars[k];
    else vars[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete vars[k];
      else vars[k] = v;
    }
  }
}

async function setPlan(orgId: string, planId: PlanId): Promise<void> {
  await inOwnerTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.company_plans (org_id, plan_id, status, updated_by)
       VALUES ($1, $2, 'active', 'test')
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active'`,
      [orgId, planId],
    );
  });
  await forgetPlan(orgId);
}

type Member = TestCompany & { userId: string; email: string };

async function joinCompany(company: TestCompany, role: "admin" | "member"): Promise<Member> {
  const email = `upg-${crypto.randomUUID()}@example.com`;
  const first = await connect({ email });
  await auth.api.addMember({ body: { userId: first.userId, role, organizationId: company.orgId } });
  const here = await connect({ email, existing: true, chooseCompany: company.orgId });
  return { token: here.accessToken, ...sharedTenant(company.orgId), userId: here.userId, email };
}

function tamper(sealed: string): string {
  const last = sealed.at(-2) === "A" ? "B" : "A";
  return `${sealed.slice(0, -2)}${last}${sealed.at(-1)}`;
}

describe("upgrade_plan: admin only, billing-not-configured, and link outside the chat", () => {
  it("refuses a non-admin member even when Stripe keys are not configured, and tells an admin billing isn't configured", async () => {
    const admin = await userWithCompany(false);
    const member = await joinCompany(admin, "member");
    await setPlan(admin.orgId, "free");

    // Member gets the admin-only refusal BEFORE the billing-configured check
    const memberReply = await callTool("upgrade_plan", { plan: "pro" }, { token: member.token });
    expect(memberReply.result?.isError).toBe(true);
    expect(textOf(memberReply)).toMatch(/only admins of .* can change the company's plan/i);
    expect(textOf(memberReply)).not.toMatch(/Billing isn't configured/);

    // Admin without Stripe keys gets BILLING_NOT_CONFIGURED
    const adminReply = await callTool("upgrade_plan", { plan: "pro" }, { token: admin.token });
    expect(adminReply.result?.isError).toBe(true);
    expect(textOf(adminReply)).toBe(BILLING_NOT_CONFIGURED);
  });

  it("uses URL-mode elicitation when supported, plain link fallback otherwise, and never changes the plan itself", async () => {
    const admin = await userWithCompany(false);
    await setPlan(admin.orgId, "free");

    await withEnv(ALL_TEST_STRIPE, async () => {
      // 1. Client WITHOUT URL-mode elicitation -> plain link opening outside the chat
      const linkReply = await callOk<{ plan: string; checkoutUrl: string | null; status: string; nextStep: string }>(
        "upgrade_plan",
        { plan: "pro" },
        admin,
      );
      expect(linkReply.data.status).toBe("link");
      expect(linkReply.data.checkoutUrl).toMatch(/^http:\/\/localhost\/billing\/checkout\?t=/);
      expect(linkReply.data.nextStep).toMatch(/Never ask for card details/i);
      expect(linkReply.data.nextStep).toMatch(/plan has NOT changed yet/i);

      // 2. Client WITH URL-mode elicitation -> input_required with URL request (not a form)
      const ask = await callTool("upgrade_plan", { plan: "pro" }, { token: admin.token, era: URL_ERA, confirm: false });
      const askResult = ask.result as Record<string, unknown>;
      expect(askResult.resultType).toBe("input_required");
      const requestState = askResult.requestState as string;
      const inputRequests = askResult.inputRequests as Record<string, Record<string, unknown>>;
      const checkoutReq = JSON.stringify(inputRequests.checkout);
      expect(checkoutReq).toContain('"mode":"url"');
      expect(checkoutReq).toMatch(/http:\/\/localhost\/billing\/checkout\?t=/);
      expect(checkoutReq).not.toContain("requestedSchema");

      // Answering "accept" reports status = "opened" and warns the plan hasn't changed yet
      const accepted = (await rpc(
        "tools/call",
        { name: "upgrade_plan", arguments: { plan: "pro" }, requestState, inputResponses: { checkout: { action: "accept" } } },
        { era: URL_ERA, name: "upgrade_plan", token: admin.token },
      )) as RpcReply<ToolReply["result"]>;
      expect(accepted.result?.isError).toBeFalsy();
      expect(accepted.result?.structuredContent).toMatchObject({ plan: "pro", checkoutUrl: null, status: "opened" });
      expect(textOf(accepted as ToolReply)).toMatch(/plan has NOT changed yet/);

      // Answering "decline" reports status = "not_opened"
      const ask2 = await callTool("upgrade_plan", { plan: "pro" }, { token: admin.token, era: URL_ERA, confirm: false });
      const state2 = (ask2.result as Record<string, unknown>).requestState as string;
      const declined = (await rpc(
        "tools/call",
        { name: "upgrade_plan", arguments: { plan: "pro" }, requestState: state2, inputResponses: { checkout: { action: "decline" } } },
        { era: URL_ERA, name: "upgrade_plan", token: admin.token },
      )) as RpcReply<ToolReply["result"]>;
      expect(declined.result?.structuredContent).toMatchObject({ plan: "pro", checkoutUrl: null, status: "not_opened" });

      // Still on Free because Stripe's webhook hasn't arrived
      expect((await callOk<PlanOutput>("get_my_plan", {}, admin)).data.plan.id).toBe("free");

      // Already on Pro -> upgrading to Pro is refused cleanly
      await setPlan(admin.orgId, "pro");
      const samePlan = await callTool("upgrade_plan", { plan: "pro" }, { token: admin.token });
      expect(samePlan.result?.isError).toBe(true);
      expect(textOf(samePlan)).toMatch(/already on the Pro plan/i);
    });
  });
});

describe("sealed billing links and /billing/checkout route", () => {
  it("shows confirmation on GET, creates & records Checkout Session on POST, and enforces role, expiry, tamper, and purpose", async () => {
    const owner = await userWithCompany(false);
    const secondAdmin = await joinCompany(owner, "admin");
    await setPlan(owner.orgId, "free");

    const ownerUserId = String(claimsOf(owner.token).sub);
    const ownerLink = await checkoutLink({ orgId: owner.orgId, userId: ownerUserId }, "pro");
    const admin2Link = await checkoutLink({ orgId: owner.orgId, userId: secondAdmin.userId }, "pro");
    const pLink = await portalLink({ orgId: owner.orgId, userId: ownerUserId });
    expect(ownerLink).toBeTruthy();
    expect(admin2Link).toBeTruthy();
    expect(pLink).toBeTruthy();

    const ownerToken = new URL(ownerLink!).searchParams.get("t")!;
    const admin2Token = new URL(admin2Link!).searchParams.get("t")!;
    const portalToken = new URL(pLink!).searchParams.get("t")!;

    // Without Stripe keys -> 503
    const noKeys = await call(`/billing/checkout?t=${encodeURIComponent(ownerToken)}`);
    expect(noKeys.status).toBe(503);

    await withEnv(ALL_TEST_STRIPE, async () => {
      // Tampered token -> 400
      const badTamper = await call(`/billing/checkout?t=${encodeURIComponent(tamper(ownerToken))}`);
      expect(badTamper.status).toBe(400);

      // Portal token used on /billing/checkout -> 400
      const wrongPurpose = await call(`/billing/checkout?t=${encodeURIComponent(portalToken)}`);
      expect(wrongPurpose.status).toBe(400);

      // Expired token -> 400 with "expired" message
      const expiredToken = (await sealBillingLink({ p: "checkout", o: owner.orgId, u: ownerUserId, plan: "pro" }, Date.now() - 31 * 60 * 1000))!;
      const expiredRes = await call(`/billing/checkout?t=${encodeURIComponent(expiredToken)}`);
      expect(expiredRes.status).toBe(400);
      expect(await expiredRes.text()).toMatch(/expired/i);

      // GET shows confirmation page with POST form and does NOT call Stripe
      const fakeSessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const fakeStripeUrl = `https://checkout.stripe.com/c/pay/${fakeSessionId}`;
      const fetchStub = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ id: fakeSessionId, url: fakeStripeUrl }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchStub);
      try {
        const getPage = await handleBillingRequest(new Request(`http://localhost/billing/checkout?t=${encodeURIComponent(ownerToken)}`));
        expect(getPage.status).toBe(200);
        const html = await getPage.text();
        expect(html).toContain('<form method="post" action="/billing/checkout">');
        expect(html).toContain("Continue to Stripe Checkout");
        expect(fetchStub).not.toHaveBeenCalled();

        // POST creates Stripe Checkout session, records it in Neon, and 303 redirects to Stripe
        const postRes = await handleBillingRequest(
          new Request("http://localhost/billing/checkout", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ t: ownerToken }).toString(),
          }),
        );
        expect(postRes.status).toBe(303);
        expect(postRes.headers.get("location")).toBe(fakeStripeUrl);
        expect(fetchStub).toHaveBeenCalledTimes(1);

        // Session was recorded in Neon against owner's company BEFORE redirecting
        const rows = await readAsOwner(owner.orgId, (q) =>
          q<{ session_id: string; plan_id: string; created_by: string; status: string }>(
            "SELECT session_id, plan_id, created_by, status FROM public.billing_checkout_sessions WHERE org_id = $1 AND session_id = $2",
            [fakeSessionId],
          ),
        );
        expect(rows).toEqual([{ session_id: fakeSessionId, plan_id: "pro", created_by: ownerUserId, status: "open" }]);
      } finally {
        vi.unstubAllGlobals();
      }

      // Demoting secondAdmin to member makes their previously minted link return 403 on both GET and POST
      await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(owner.orgId, secondAdmin.userId).run();
      const demotedGet = await call(`/billing/checkout?t=${encodeURIComponent(admin2Token)}`);
      expect(demotedGet.status).toBe(403);
      const demotedPost = await call("/billing/checkout", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ t: admin2Token }).toString(),
      });
      expect(demotedPost.status).toBe(403);
    });
  });
});

describe("UPGRADE_LINKS=not_chatgpt and UPGRADE_LINKS=none", () => {
  it("identifies ChatGPT CIMD client IDs accurately", () => {
    expect(isChatGpt("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(isChatGpt("https://api.openai.com/client.json")).toBe(true);
    expect(isChatGpt("https://claude.ai/oauth/client.json")).toBe(false);
    expect(isChatGpt("test-client-id")).toBe(false);
  });

  it("UPGRADE_LINKS=not_chatgpt hides plans, prices, upgrade_plan and links for ChatGPT while keeping limits, and keeps them for non-ChatGPT", async () => {
    const admin = await userWithCompany(false);
    await setPlan(admin.orgId, "free");
    const userId = String(claimsOf(admin.token).sub);

    const chatGptTenant: TenantContext = {
      orgId: admin.orgId,
      userId,
      role: "admin",
      tier: "shared",
      database: admin.database,
      clientId: "https://chatgpt.com/connector_platform_oauth_redirect",
      requestId: "req-chatgpt",
    };
    const claudeTenant: TenantContext = {
      ...chatGptTenant,
      clientId: "https://claude.ai/oauth/client.json",
      requestId: "req-claude",
    };

    await withEnv({ ...ALL_TEST_STRIPE, UPGRADE_LINKS: "not_chatgpt" }, async () => {
      expect(mayOfferUpgrades(chatGptTenant)).toBe(false);
      expect(mayOfferUpgrades(claudeTenant)).toBe(true);

      // 1. upgrade_plan is NOT registered for ChatGPT, IS registered for Claude
      const scopes = ["stockroom:read", "stockroom:write", "stockroom:admin"];
      const chatGptServer = createServer({ tenant: chatGptTenant, scopes });
      const chatGptTools = Object.keys((chatGptServer as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
      expect(chatGptTools).not.toContain("upgrade_plan");
      expect(chatGptTools).toContain("get_my_plan");

      const claudeServer = createServer({ tenant: claudeTenant, scopes });
      const claudeTools = Object.keys((claudeServer as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
      expect(claudeTools).toContain("upgrade_plan");

      // Also verify over /mcp for the normal non-ChatGPT test client: upgrade_plan is listed
      const listed = await listTools(undefined, admin.token);
      expect(listed.some((t) => t.name === "upgrade_plan")).toBe(true);

      // 2. get_my_plan hides plan name, price, upgrades and links for ChatGPT
      const chatGptPlan = await myPlan(chatGptTenant);
      expect(chatGptPlan.plan).toMatchObject({ name: "Current plan", price: "" });
      expect(chatGptPlan.billing).toMatchObject({ offersUpgrades: false, upgrades: [], manageUrl: null });
      const chatGptText = describePlan(chatGptPlan);
      expect(chatGptText).not.toMatch(/\b(Free|Pro|Team)\b|\$49|\$149|\/billing\/|upgrade_plan/i);
      expect(chatGptText).toContain("0 of 1,000 tool calls");

      // Claude still sees plan name, price, upgrades and checkout links
      const claudePlan = await myPlan(claudeTenant);
      expect(claudePlan.plan).toMatchObject({ name: "Free", price: "free" });
      expect(claudePlan.billing.offersUpgrades).toBe(true);
      expect(claudePlan.billing.upgrades.length).toBe(2);
      expect(claudePlan.billing.upgrades[0]?.url).toMatch(/\/billing\/checkout\?t=/);

      // 3. Limits STILL apply for ChatGPT, with no plan name, price, upgrade wording or /billing/ link
      await companyUsage(admin).stub.consume(admin.orgId, usageMonth(), "calls", 1000, 1000);
      const refused = await refuseIfOverPlan(chatGptTenant, "list_orders");
      expect(refused).not.toBeNull();
      const refusedText = refused!.content[0]!.text;
      expect(refusedText).toMatch(/Monthly limit reached: your company has used 1,000 of the 1,000 tool calls/);
      expect(refusedText).not.toMatch(/\b(Free|Pro|Team)\b|\$49|\$149|\/billing\/|upgrade/i);
    });

    // UPGRADE_LINKS=none hides upgrades for everyone (including Claude) while keeping limits
    await withEnv({ ...ALL_TEST_STRIPE, UPGRADE_LINKS: "none" }, async () => {
      expect(mayOfferUpgrades(claudeTenant)).toBe(false);
      const claudePlan = await myPlan(claudeTenant);
      expect(claudePlan.plan).toMatchObject({ name: "Current plan", price: "" });
      expect(claudePlan.billing.offersUpgrades).toBe(false);
      expect(claudePlan.billing.upgrades).toEqual([]);
      const refused = await refuseIfOverPlan(claudeTenant, "list_orders");
      expect(refused).not.toBeNull();
      expect(refused!.content[0]!.text).not.toMatch(/\/billing\/|upgrade/i);
    });
  });
});
