import { z } from "zod";
import { type TenantQuery, lookupBillingCompany, forTenant } from "../db/client";
import { log } from "../observability/log";
import { SERVICE } from "../security/service-identity";
import { companyRoute } from "../tenant/context";
import { type PlanId, forgetPlan } from "./plans";
import { planForPrice, verifyStripeSignature, webhookSecret } from "./stripe";

// Step 20: POST /billing/stripe/webhook, where Stripe tells the server that a
// payment succeeded or a subscription changed. It is the ONLY code that
// changes a company's plan. In order:
//
//  1. Verify Stripe's signature on the RAW body (the exact bytes Stripe signed),
//     with the endpoint's secret, inside a 5-minute window. Anything else: 400.
//  2. Parse the event. Test mode only: a live-mode event is ignored.
//  3. Find the company from what THIS server recorded: the Checkout session (or
//     the subscription it led to) in billing_checkout_sessions, through the one
//     narrow lookup in src/db/client.ts. Never from the event's metadata,
//     client_reference_id or anything else a client could have set. Exactly one
//     company must match, in the database the tenant router uses for it.
//  4. In ONE transaction for that company (forTenant: app.tenant_id set,
//     row-level security on), take the company's billing lock, then:
//       - an event ID already in billing_events changes nothing (Stripe
//         delivers at least once, and retries);
//       - a plan-changing event created BEFORE the last change applied is
//         older news that arrived late: recorded as stale, ignored;
//       - otherwise apply it and record the event.
//  5. Clear the company's cached plan, and answer 200.
//
// Stripe retries anything that isn't 2xx, so only a failure worth retrying
// (the database was unreachable) answers 500. An event this server can't
// place (no recorded session) answers 200 and is logged: retrying won't help.

/** Bigger bodies aren't Stripe events this server handles. */
const MAX_BODY_BYTES = 256 * 1024;

const eventSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/),
  type: z.string().min(1).max(100),
  created: z.number().int().positive(),
  livemode: z.boolean(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
export type StripeEvent = z.infer<typeof eventSchema>;

/** What happened to an event: the webhook's answer, the log line and what the tests check. */
export type WebhookOutcome =
  | "applied"
  | "duplicate"
  | "stale"
  | "ignored"
  | "unhandled_type"
  | "unknown_reference"
  | "ambiguous_reference"
  | "live_mode_ignored"
  | "company_gone";

/** The event types that move a plan. Others are acknowledged and ignored. */
const HANDLED = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.expired",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);

const str = (value: unknown, pattern: RegExp): string | null => (typeof value === "string" && pattern.test(value) ? value : null);
/** Stripe sends an ID, or the object itself when expanded. */
const idOf = (value: unknown, pattern: RegExp): string | null =>
  str(value, pattern) ?? (typeof value === "object" && value !== null ? str((value as { id?: unknown }).id, pattern) : null);

const SESSION = /^cs_[A-Za-z0-9_]{1,250}$/;
const SUBSCRIPTION = /^sub_[A-Za-z0-9]{1,250}$/;
const CUSTOMER = /^cus_[A-Za-z0-9]{1,250}$/;

/** The Stripe object the event is about, which this server recorded: a Checkout session or a subscription. */
function referenceOf(event: StripeEvent): string | null {
  const object = event.data.object;
  return event.type.startsWith("checkout.session.") ? str(object.id, SESSION) : str(object.id, SUBSCRIPTION);
}

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

/** Handle one webhook request. */
export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "POST only." });
  const secret = webhookSecret();
  if (!secret) return json(503, { error: "Billing isn't configured on this server (no STRIPE_WEBHOOK_SECRET)." });

  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return json(413, { error: "Too large." });
  // The raw text, exactly as sent: the signature covers these bytes.
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, { error: "Too large." });

  const signature = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), secret);
  if (!signature.ok) {
    log.warn({ event: "stripe_webhook_refused", reason: signature.reason });
    return json(400, { error: "Invalid signature." });
  }

  let parsed: ReturnType<typeof eventSchema.safeParse>;
  try {
    parsed = eventSchema.safeParse(JSON.parse(raw));
  } catch {
    return json(400, { error: "Not JSON." });
  }
  if (!parsed.success) return json(400, { error: "Not a Stripe event." });

  try {
    const result = await processStripeEvent(parsed.data);
    log.info({ event: "stripe_webhook", stripeEvent: parsed.data.id, type: parsed.data.type, outcome: result.outcome, orgId: result.orgId ?? null });
    return json(200, { received: true, outcome: result.outcome });
  } catch (error) {
    log.error({ event: "stripe_webhook_failed", stripeEvent: parsed.data.id, type: parsed.data.type, message: error instanceof Error ? error.message : "unknown" });
    // Worth retrying: Stripe will send it again, and the event ID makes the retry safe.
    return json(500, { error: "Couldn't process the event now; Stripe will retry." });
  }
}

/**
 * Steps 2 to 4 for an event whose signature is already verified. Exported for
 * the tests, which call it directly with crafted events (the billing attack
 * tests: another company's metadata, repeats, late and out-of-order events).
 */
export async function processStripeEvent(event: StripeEvent): Promise<{ outcome: WebhookOutcome; orgId?: string }> {
  if (event.livemode) return { outcome: "live_mode_ignored" };
  if (!HANDLED.has(event.type)) return { outcome: "unhandled_type" };
  const reference = referenceOf(event);
  if (!reference) return { outcome: "ignored" };

  const matches = await lookupBillingCompany(reference);
  if (matches.length === 0) return { outcome: "unknown_reference" };
  const orgIds = new Set(matches.map((m) => m.orgId));
  if (orgIds.size !== 1 || matches.length !== 1) {
    log.error({ event: "stripe_reference_ambiguous", stripeEvent: event.id, companies: orgIds.size, rows: matches.length });
    return { outcome: "ambiguous_reference" };
  }
  const match = matches[0]!;
  // The company must still exist, and still be routed to the database the record was found in.
  const route = await companyRoute(match.orgId);
  if (!route || route.database !== match.database) {
    log.error({ event: "stripe_company_route_mismatch", stripeEvent: event.id, orgId: match.orgId });
    return { outcome: "company_gone", orgId: match.orgId };
  }

  const outcome = await forTenant({ ...route, requestId: event.id }, (query) => applyEvent(query, event, reference), { write: true });
  if (outcome === "applied") await forgetPlan(match.orgId);
  return { outcome, orgId: match.orgId };
}

type PlanRow = { plan_id: PlanId; stripe_subscription_id: string | null; stripe_event_at: Date | string | null };
type SessionRow = { plan_id: PlanId; status: "open" | "completed" | "expired" };

const LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('billing:' || $1::text))";
const SEEN_SQL = "SELECT 1 AS seen FROM public.billing_events AS e WHERE e.org_id = $1 AND e.event_id = $2";
const RECORD_SQL = `
  INSERT INTO public.billing_events (org_id, event_id, type, event_created, outcome)
  VALUES ($1, $2, $3, to_timestamp($4), $5)`;
const PLAN_ROW_SQL = `
  SELECT cp.plan_id, cp.stripe_subscription_id, cp.stripe_event_at
    FROM public.company_plans AS cp
   WHERE cp.org_id = $1
     FOR UPDATE`;
const SESSION_SQL = `
  SELECT s.plan_id, s.status
    FROM public.billing_checkout_sessions AS s
   WHERE s.org_id = $1 AND s.session_id = $2
     FOR UPDATE`;
const COMPLETE_SESSION_SQL = `
  UPDATE public.billing_checkout_sessions AS s
     SET status = 'completed', stripe_subscription_id = $3, completed_at = now()
   WHERE s.org_id = $1 AND s.session_id = $2`;
const EXPIRE_SESSION_SQL = `
  UPDATE public.billing_checkout_sessions AS s
     SET status = 'expired'
   WHERE s.org_id = $1 AND s.session_id = $2 AND s.status = 'open'`;
const SET_PLAN_SQL = `
  INSERT INTO public.company_plans AS cp
         (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, current_period_end, stripe_event_at, updated_at, updated_by)
  VALUES ($1, $2, $3, $4, $5, to_timestamp($6), to_timestamp($7), now(), $8)
  ON CONFLICT (org_id) DO UPDATE
     SET plan_id = EXCLUDED.plan_id,
         status = EXCLUDED.status,
         stripe_customer_id = coalesce(EXCLUDED.stripe_customer_id, cp.stripe_customer_id),
         stripe_subscription_id = EXCLUDED.stripe_subscription_id,
         current_period_end = coalesce(EXCLUDED.current_period_end, cp.current_period_end),
         stripe_event_at = EXCLUDED.stripe_event_at,
         updated_at = now(),
         updated_by = EXCLUDED.updated_by`;

/** The plan change an event asks for, or null when it changes no plan. */
type Change = { plan: PlanId; status: "active" | "past_due" | "canceled"; customer: string | null; subscription: string | null; periodEnd: number | null };

/** Stripe's period end, from the subscription or (newer API versions) its first item. */
function periodEndOf(object: Record<string, unknown>): number | null {
  const direct = object.current_period_end;
  if (typeof direct === "number") return direct;
  const items = (object.items as { data?: Array<Record<string, unknown>> } | undefined)?.data;
  const fromItem = items?.[0]?.current_period_end;
  return typeof fromItem === "number" ? fromItem : null;
}

/** Step 4, inside the company's transaction. */
async function applyEvent(query: TenantQuery, event: StripeEvent, reference: string): Promise<WebhookOutcome> {
  // One event at a time per company: two deliveries of the same event, or two
  // events racing, take turns here and see each other's writes.
  await query(LOCK_SQL);
  if ((await query(SEEN_SQL, [event.id])).length > 0) return "duplicate";

  const record = (outcome: "applied" | "stale" | "ignored") => query(RECORD_SQL, [event.id, event.type, event.created, outcome]).then(() => outcome);
  const [current] = await query<PlanRow>(PLAN_ROW_SQL);
  const lastChange = current?.stripe_event_at ? Math.floor(new Date(current.stripe_event_at).getTime() / 1000) : null;
  const object = event.data.object;

  // ---- Checkout sessions: recorded by this server, against this company.
  if (event.type.startsWith("checkout.session.")) {
    const [session] = await query<SessionRow>(SESSION_SQL, [reference]);
    if (!session) return record("ignored");
    if (event.type === "checkout.session.expired") {
      await query(EXPIRE_SESSION_SQL, [reference]);
      return record("ignored");
    }
    // completed, or async_payment_succeeded (a delayed payment that has now cleared).
    if (session.status !== "open") return record("ignored");
    const paid = object.payment_status === "paid" || object.payment_status === "no_payment_required";
    const subscription = idOf(object.subscription, SUBSCRIPTION);
    if (object.mode !== "subscription" || !paid || !subscription) return record("ignored");
    if (lastChange !== null && event.created < lastChange) return record("stale");
    await query(COMPLETE_SESSION_SQL, [reference, subscription]);
    // The plan is the one the SERVER recorded for this session, never one named in the event.
    await setPlan(query, event, { plan: session.plan_id, status: "active", customer: idOf(object.customer, CUSTOMER), subscription, periodEnd: null });
    return record("applied");
  }

  // ---- Subscriptions: found through the session that started them.
  if (!current || current.stripe_subscription_id !== reference) {
    // An older subscription of this company (it has bought a newer one since), or one
    // not yet linked: it must not change the plan the current subscription paid for.
    return record("ignored");
  }
  if (lastChange !== null && event.created < lastChange) return record("stale");

  const status = typeof object.status === "string" ? object.status : "";
  const ended = event.type === "customer.subscription.deleted" || ["canceled", "unpaid", "incomplete_expired"].includes(status);
  let change: Change;
  if (ended) {
    change = { plan: "free", status: "canceled", customer: idOf(object.customer, CUSTOMER), subscription: reference, periodEnd: periodEndOf(object) };
  } else {
    const items = (object.items as { data?: Array<{ price?: { id?: unknown } }> } | undefined)?.data;
    const plan = planForPrice(items?.[0]?.price?.id);
    if (!plan) return record("ignored"); // a price this server didn't set up
    change = {
      plan,
      status: status === "past_due" ? "past_due" : "active",
      customer: idOf(object.customer, CUSTOMER),
      subscription: reference,
      periodEnd: periodEndOf(object),
    };
  }
  await setPlan(query, event, change);
  return record("applied");
}

async function setPlan(query: TenantQuery, event: StripeEvent, change: Change): Promise<void> {
  await query(SET_PLAN_SQL, [change.plan, change.status, change.customer, change.subscription, change.periodEnd, event.created, SERVICE.stripeWebhook]);
}
