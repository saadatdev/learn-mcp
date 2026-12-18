import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type PlanId, forgetPlan, readPlan } from "../src/billing/plans";
import { billingConfigured, billingSetup, signLikeStripe, verifyStripeSignature } from "../src/billing/stripe";
import { type StripeEvent, processStripeEvent } from "../src/billing/webhook";
import { logLine } from "../src/observability/log";
import { type TestCompany, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { call, claimsOf } from "./oauth";
import { type TestDatabase, readAsOwner } from "./owner-db";

// Step 20: Stripe webhook, signature verification, replay/out-of-order safety,
// server-side checkout record lookup (ignoring forged metadata), and live-key
// refusal.

const vars = env as unknown as Record<string, string | undefined>;
const TEST_SECRET = "sk_test_0123456789abcdef0123456789";
const TEST_WEBHOOK_SECRET = "whsec_0123456789abcdef0123456789";
const TEST_PRICE_PRO = "price_testpro001";
const TEST_PRICE_TEAM = "price_testteam001";

const uid = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

async function withStripeEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const keys = Object.keys(overrides);
  const saved = Object.fromEntries(keys.map((k) => [k, vars[k]]));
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

const ALL_TEST_STRIPE = {
  STRIPE_SECRET_KEY: TEST_SECRET,
  STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
  STRIPE_PRICE_PRO: TEST_PRICE_PRO,
  STRIPE_PRICE_TEAM: TEST_PRICE_TEAM,
};

async function setCompanyPlan(orgId: string, planId: PlanId, database: TestDatabase = "shared", status: "active" | "past_due" | "canceled" = "active"): Promise<void> {
  await inOwnerTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.company_plans (org_id, plan_id, status, updated_by)
       VALUES ($1, $2, $3, 'test')
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = EXCLUDED.status, stripe_event_at = NULL`,
      [orgId, planId, status],
    );
  }, database);
  await forgetPlan(orgId);
}

async function recordCheckoutSession(orgId: string, sessionId: string, planId: "pro" | "team", createdBy: string, database: TestDatabase = "shared"): Promise<void> {
  await inOwnerTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.billing_checkout_sessions (org_id, session_id, plan_id, created_by)
       VALUES ($1, $2, $3, $4)`,
      [orgId, sessionId, planId, createdBy],
    );
  }, database);
}

function checkoutCompletedEvent(opts: {
  id?: string;
  sessionId: string;
  subscriptionId: string;
  customerId?: string;
  created?: number;
  livemode?: boolean;
  metadata?: Record<string, string>;
  clientReferenceId?: string;
  paymentStatus?: string;
  mode?: string;
}): StripeEvent {
  return {
    id: opts.id ?? uid("evt"),
    type: "checkout.session.completed",
    created: opts.created ?? Math.floor(Date.now() / 1000),
    livemode: opts.livemode ?? false,
    data: {
      object: {
        id: opts.sessionId,
        mode: opts.mode ?? "subscription",
        payment_status: opts.paymentStatus ?? "paid",
        subscription: opts.subscriptionId,
        customer: opts.customerId ?? uid("cus"),
        ...(opts.metadata ? { metadata: opts.metadata } : {}),
        ...(opts.clientReferenceId ? { client_reference_id: opts.clientReferenceId } : {}),
      },
    },
  };
}

function subscriptionEvent(opts: {
  id?: string;
  type: "customer.subscription.updated" | "customer.subscription.deleted";
  subscriptionId: string;
  customerId?: string;
  priceId?: string;
  status?: string;
  created: number;
  periodEnd?: number;
  livemode?: boolean;
}): StripeEvent {
  return {
    id: opts.id ?? uid("evt"),
    type: opts.type,
    created: opts.created,
    livemode: opts.livemode ?? false,
    data: {
      object: {
        id: opts.subscriptionId,
        customer: opts.customerId ?? uid("cus"),
        status: opts.status ?? (opts.type === "customer.subscription.deleted" ? "canceled" : "active"),
        current_period_end: opts.periodEnd ?? opts.created + 30 * 86400,
        ...(opts.priceId ? { items: { data: [{ price: { id: opts.priceId } }] } } : {}),
      },
    },
  };
}

let companyA: TestCompany & { userId: string };
let companyB: TestCompany & { userId: string };
let enterpriseE: TestCompany & { userId: string };

beforeAll(async () => {
  const [a, b, e] = await Promise.all([userWithCompany(false), userWithCompany(false), userWithEnterpriseCompany(false)]);
  companyA = { ...a, userId: String(claimsOf(a.token).sub) };
  companyB = { ...b, userId: String(claimsOf(b.token).sub) };
  enterpriseE = { ...e, userId: String(claimsOf(e.token).sub) };
}, 120_000);

describe("Stripe signature verification and HTTP webhook boundary", () => {
  it("accepts a valid signature, rejects missing/malformed/wrong-secret/tampered/stale signatures, and accepts any matching v1", async () => {
    const body = JSON.stringify({ id: uid("evt"), type: "invoice.paid" });
    const now = 1_800_000_000;
    const valid = await signLikeStripe(body, TEST_WEBHOOK_SECRET, now);

    expect(await verifyStripeSignature(body, valid, TEST_WEBHOOK_SECRET, now)).toEqual({ ok: true });
    expect(await verifyStripeSignature(body, null, TEST_WEBHOOK_SECRET, now)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyStripeSignature(body, "not-a-header", TEST_WEBHOOK_SECRET, now)).toEqual({ ok: false, reason: "malformed" });
    expect(await verifyStripeSignature(body, `t=${now},v1=short`, TEST_WEBHOOK_SECRET, now)).toEqual({ ok: false, reason: "malformed" });
    expect(await verifyStripeSignature(body, valid, "whsec_wrong_secret_0000000000", now)).toEqual({ ok: false, reason: "mismatch" });
    // Modifying the raw body by one byte invalidates the signature.
    expect(await verifyStripeSignature(`${body} `, valid, TEST_WEBHOOK_SECRET, now)).toEqual({ ok: false, reason: "mismatch" });
    // Timestamp outside the 300s window is refused.
    expect(await verifyStripeSignature(body, valid, TEST_WEBHOOK_SECRET, now + 301)).toEqual({ ok: false, reason: "too_old" });
    expect(await verifyStripeSignature(body, valid, TEST_WEBHOOK_SECRET, now - 301)).toEqual({ ok: false, reason: "too_old" });
    // Multiple v1 entries (during secret rotation): accepted if any one matches.
    const wrongSig = "0".repeat(64);
    const v1 = valid.split("v1=")[1]!;
    expect(await verifyStripeSignature(body, `t=${now},v1=${wrongSig},v1=${v1}`, TEST_WEBHOOK_SECRET, now)).toEqual({ ok: true });
  });

  it("POST /billing/stripe/webhook enforces method, secret presence, signature, and JSON shape", async () => {
    // GET is 405
    const getRes = await call("/billing/stripe/webhook", { method: "GET" });
    expect(getRes.status).toBe(405);

    // Without STRIPE_WEBHOOK_SECRET -> 503
    await withStripeEnv({ STRIPE_WEBHOOK_SECRET: undefined }, async () => {
      const res = await call("/billing/stripe/webhook", { method: "POST", body: "{}" });
      expect(res.status).toBe(503);
    });

    await withStripeEnv(ALL_TEST_STRIPE, async () => {
      const event = checkoutCompletedEvent({ sessionId: uid("cs_test"), subscriptionId: uid("sub") });
      const raw = JSON.stringify(event);
      const sig = await signLikeStripe(raw, TEST_WEBHOOK_SECRET);

      // Missing signature -> 400
      const noSig = await call("/billing/stripe/webhook", { method: "POST", body: raw });
      expect(noSig.status).toBe(400);

      // Tampered body (1 byte added) -> 400
      const tampered = await call("/billing/stripe/webhook", {
        method: "POST",
        headers: { "stripe-signature": sig },
        body: `${raw} `,
      });
      expect(tampered.status).toBe(400);

      // Valid signature, unrecorded session -> 200 unknown_reference
      const ok = await call("/billing/stripe/webhook", {
        method: "POST",
        headers: { "stripe-signature": sig },
        body: raw,
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ received: true, outcome: "unknown_reference" });

      // Valid signature, non-JSON body -> 400
      const badJsonSig = await signLikeStripe("not-json", TEST_WEBHOOK_SECRET);
      const badJson = await call("/billing/stripe/webhook", {
        method: "POST",
        headers: { "stripe-signature": badJsonSig },
        body: "not-json",
      });
      expect(badJson.status).toBe(400);
    });
  });
});

describe("live keys and live-mode events are ignored, and Stripe secrets are scrubbed from logs", () => {
  it("ignores sk_live_ and rk_live_ keys so live keys never configure billing", async () => {
    for (const liveKey of ["sk_" + "live_0123456789abcdef0123456789", "rk_" + "live_0123456789abcdef0123456789"]) {
      await withStripeEnv({ ...ALL_TEST_STRIPE, STRIPE_SECRET_KEY: liveKey }, () => {
        expect(billingSetup()).toEqual({ checkout: false, webhook: true, liveKeyIgnored: true });
        expect(billingConfigured()).toBe(false);
        expect(billingConfigured("pro")).toBe(false);
      });
    }
    await withStripeEnv(ALL_TEST_STRIPE, () => {
      expect(billingSetup()).toEqual({ checkout: true, webhook: true, liveKeyIgnored: false });
      expect(billingConfigured("pro")).toBe(true);
      expect(billingConfigured("team")).toBe(true);
    });
  });

  it("ignores livemode: true events and unhandled event types", async () => {
    const sessionId = uid("cs_test");
    await setCompanyPlan(companyA.orgId, "free");
    await recordCheckoutSession(companyA.orgId, sessionId, "pro", companyA.userId);

    const liveEvent = checkoutCompletedEvent({ sessionId, subscriptionId: uid("sub"), livemode: true });
    expect(await processStripeEvent(liveEvent)).toEqual({ outcome: "live_mode_ignored" });
    expect((await readPlan(companyA)).plan.planId).toBe("free");

    const unhandled: StripeEvent = {
      id: uid("evt"),
      type: "invoice.payment_succeeded",
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: { object: { id: "in_123" } },
    };
    expect(await processStripeEvent(unhandled)).toEqual({ outcome: "unhandled_type" });
  });

  it("scrubs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET from log lines", async () => {
    await withStripeEnv(ALL_TEST_STRIPE, () => {
      const line = logLine({
        event: "stripe_test",
        detail: `failed with ${TEST_SECRET} and ${TEST_WEBHOOK_SECRET}`,
      });
      expect(line).not.toContain(TEST_SECRET);
      expect(line).not.toContain(TEST_WEBHOOK_SECRET);
      expect(line).toContain("[redacted-secret]");
    });
  });
});

describe("company lookup uses ONLY the server-side checkout record", () => {
  it("ignores forged metadata.orgId and client_reference_id naming company B, and uses the recorded plan_id", async () => {
    await setCompanyPlan(companyA.orgId, "free");
    await setCompanyPlan(companyB.orgId, "free");

    const sessionId = uid("cs_test");
    const subId = uid("sub");
    // Server recorded this session for company A, plan = pro.
    await recordCheckoutSession(companyA.orgId, sessionId, "pro", companyA.userId);

    // Event arrives with forged metadata and client_reference_id pointing at company B and plan "team".
    const event = checkoutCompletedEvent({
      sessionId,
      subscriptionId: subId,
      clientReferenceId: companyB.orgId,
      metadata: { orgId: companyB.orgId, org_id: companyB.orgId, plan: "team", plan_id: "team" },
    });
    const res = await processStripeEvent(event);
    expect(res).toEqual({ outcome: "applied", orgId: companyA.orgId });

    // A gets Pro (the recorded plan, NOT Team from metadata); B stays Free.
    expect((await readPlan(companyA)).plan.planId).toBe("pro");
    expect((await readPlan(companyB)).plan.planId).toBe("free");
  });

  it("routes an enterprise company's checkout session to the enterprise database without touching shared companies", async () => {
    await setCompanyPlan(companyA.orgId, "free", "shared");
    await setCompanyPlan(enterpriseE.orgId, "free", "enterprise");

    const sessionId = uid("cs_test");
    await recordCheckoutSession(enterpriseE.orgId, sessionId, "team", enterpriseE.userId, "enterprise");

    const event = checkoutCompletedEvent({
      sessionId,
      subscriptionId: uid("sub"),
      metadata: { orgId: companyA.orgId },
    });
    const res = await processStripeEvent(event);
    expect(res).toEqual({ outcome: "applied", orgId: enterpriseE.orgId });

    expect((await readPlan(enterpriseE)).plan.planId).toBe("team");
    expect((await readPlan(companyA)).plan.planId).toBe("free");
  });

  it("ignores an unrecorded session (unknown_reference) and an ambiguous session recorded in two companies", async () => {
    await setCompanyPlan(companyA.orgId, "free");
    await setCompanyPlan(companyB.orgId, "free");

    // Unknown session
    const unknown = await processStripeEvent(checkoutCompletedEvent({ sessionId: uid("cs_test"), subscriptionId: uid("sub") }));
    expect(unknown).toEqual({ outcome: "unknown_reference" });

    // Same session ID inserted in both A and B (as owner) -> ambiguous_reference, neither changes
    const dupSession = uid("cs_test");
    await recordCheckoutSession(companyA.orgId, dupSession, "pro", companyA.userId);
    await recordCheckoutSession(companyB.orgId, dupSession, "team", companyB.userId);
    const ambiguous = await processStripeEvent(checkoutCompletedEvent({ sessionId: dupSession, subscriptionId: uid("sub") }));
    expect(ambiguous).toEqual({ outcome: "ambiguous_reference" });

    expect((await readPlan(companyA)).plan.planId).toBe("free");
    expect((await readPlan(companyB)).plan.planId).toBe("free");
  });
});

describe("idempotency (replay), out-of-order events, and subscription lifecycle", () => {
  it("applies the same event ID once even when replayed or delivered twice", async () => {
    await setCompanyPlan(companyA.orgId, "free");
    const sessionId = uid("cs_test");
    const subId = uid("sub");
    await recordCheckoutSession(companyA.orgId, sessionId, "pro", companyA.userId);

    const event = checkoutCompletedEvent({ sessionId, subscriptionId: subId, created: 1_800_001_000 });
    const first = await processStripeEvent(event);
    const second = await processStripeEvent(event);

    expect(first).toEqual({ outcome: "applied", orgId: companyA.orgId });
    expect(second).toEqual({ outcome: "duplicate", orgId: companyA.orgId });

    const rows = await readAsOwner(companyA.orgId, (q) =>
      q<{ event_id: string; outcome: string }>("SELECT event_id, outcome FROM public.billing_events WHERE org_id = $1 AND event_id = $2", [event.id]),
    );
    expect(rows).toEqual([{ event_id: event.id, outcome: "applied" }]);
  });

  it("never lets an older event undo a newer one (stale), and handles past_due and cancellation", async () => {
    await withStripeEnv(ALL_TEST_STRIPE, async () => {
      await setCompanyPlan(companyA.orgId, "free");
      const sessionId = uid("cs_test");
      const subId = uid("sub");
      const cusId = uid("cus");
      await recordCheckoutSession(companyA.orgId, sessionId, "pro", companyA.userId);

      const t0 = 1_800_002_000;
      const t1 = t0 + 100;
      const t2 = t0 + 200;

      // 1. Checkout completes at t0 -> Pro
      expect(await processStripeEvent(checkoutCompletedEvent({ sessionId, subscriptionId: subId, customerId: cusId, created: t0 }))).toEqual({
        outcome: "applied",
        orgId: companyA.orgId,
      });
      expect((await readPlan(companyA)).plan.planId).toBe("pro");

      // 2. Newer subscription update arrives at t2 -> Team
      expect(
        await processStripeEvent(
          subscriptionEvent({ type: "customer.subscription.updated", subscriptionId: subId, customerId: cusId, priceId: TEST_PRICE_TEAM, status: "active", created: t2 }),
        ),
      ).toEqual({ outcome: "applied", orgId: companyA.orgId });
      expect((await readPlan(companyA)).plan.planId).toBe("team");

      // 3. Older subscription update (t1 < t2) arrives late trying to set Pro -> stale, stays Team!
      expect(
        await processStripeEvent(
          subscriptionEvent({ type: "customer.subscription.updated", subscriptionId: subId, customerId: cusId, priceId: TEST_PRICE_PRO, status: "active", created: t1 }),
        ),
      ).toEqual({ outcome: "stale", orgId: companyA.orgId });
      expect((await readPlan(companyA)).plan.planId).toBe("team");

      // 4. past_due keeps the Team plan and records status = past_due
      expect(
        await processStripeEvent(
          subscriptionEvent({ type: "customer.subscription.updated", subscriptionId: subId, customerId: cusId, priceId: TEST_PRICE_TEAM, status: "past_due", created: t2 + 50 }),
        ),
      ).toEqual({ outcome: "applied", orgId: companyA.orgId });
      const pastDue = await readPlan(companyA);
      expect(pastDue.plan.planId).toBe("team");
      expect(pastDue.status).toBe("past_due");

      // 5. Subscription deleted -> Free with status canceled
      expect(
        await processStripeEvent(
          subscriptionEvent({ type: "customer.subscription.deleted", subscriptionId: subId, customerId: cusId, created: t2 + 100 }),
        ),
      ).toEqual({ outcome: "applied", orgId: companyA.orgId });
      const afterCancel = await readPlan(companyA);
      expect(afterCancel.plan.planId).toBe("free");
      expect(afterCancel.status).toBe("canceled");

      // 6. Unrecorded subscription ID is ignored (unknown_reference)
      expect(
        await processStripeEvent(
          subscriptionEvent({ type: "customer.subscription.updated", subscriptionId: uid("sub"), priceId: TEST_PRICE_TEAM, created: t2 + 200 }),
        ),
      ).toEqual({ outcome: "unknown_reference" });
    });
  }, 60_000);

  it("marks an expired checkout session expired and ignores a later completed event for it", async () => {
    await setCompanyPlan(companyA.orgId, "free");
    const sessionId = uid("cs_test");
    await recordCheckoutSession(companyA.orgId, sessionId, "pro", companyA.userId);

    const expiredEvent: StripeEvent = {
      id: uid("evt"),
      type: "checkout.session.expired",
      created: 1_800_003_000,
      livemode: false,
      data: { object: { id: sessionId } },
    };
    expect(await processStripeEvent(expiredEvent)).toEqual({ outcome: "ignored", orgId: companyA.orgId });

    // A later completed event for the already-expired session is ignored.
    const lateCompleted = checkoutCompletedEvent({ sessionId, subscriptionId: uid("sub"), created: 1_800_003_100 });
    expect(await processStripeEvent(lateCompleted)).toEqual({ outcome: "ignored", orgId: companyA.orgId });
    expect((await readPlan(companyA)).plan.planId).toBe("free");
  });
});
