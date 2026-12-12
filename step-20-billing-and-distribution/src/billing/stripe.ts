import { env } from "cloudflare:workers";
import type { PaidPlan, PlanId } from "./plans";

// Step 20: the only module that talks to Stripe and the only one that reads
// the Stripe secrets. No SDK: three REST calls (create a Checkout session,
// expire one, create a billing-portal session) and the webhook signature
// check, with fetch and Web Crypto, so the Worker gains no dependency.
//
// Billing is OPTIONAL. Until these values are set, the server runs every plan
// and limit as usual, and anything that would take payment answers "billing
// isn't configured on this server" instead (BUILD-NOTES.md, "Turning billing on"):
//
//   STRIPE_SECRET_KEY      sk_test_... or rk_test_... (TEST MODE ONLY: a live key is ignored)
//   STRIPE_WEBHOOK_SECRET  whsec_...  (the webhook endpoint's signing secret)
//   STRIPE_PRICE_PRO       price_...  (the Pro plan's monthly test price)
//   STRIPE_PRICE_TEAM      price_...  (the Team plan's monthly test price)
//
// They are NOT declared with bindings.secret() in cloudflare.config.ts on
// purpose: cf treats a declared secret as required, and this server must
// deploy and run without them. Set them like any secret: locally in .dev.vars,
// deployed with `npx cf workers secrets update <NAME>` (you run it, and paste
// the value at its prompt).

const API = "https://api.stripe.com/v1";
/** Stripe's default tolerance: a signed event older than this is refused (a replay). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

type StripeVars = {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
};
const vars = (): StripeVars => env as unknown as StripeVars;

/** A test-mode secret or restricted key. A live key never configures this step's server. */
const TEST_KEY = /^(sk|rk)_test_[A-Za-z0-9]{10,}$/;
const PRICE = /^price_[A-Za-z0-9]{6,}$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/=_-]{10,}$/;

function secretKey(): string | null {
  const key = vars().STRIPE_SECRET_KEY?.trim();
  return key && TEST_KEY.test(key) ? key : null;
}

/** The webhook signing secret, or null when the webhook isn't configured. */
export function webhookSecret(): string | null {
  const secret = vars().STRIPE_WEBHOOK_SECRET?.trim();
  return secret && WEBHOOK_SECRET.test(secret) ? secret : null;
}

/** The Stripe price for a paid plan, or null when it isn't set. */
export function priceFor(plan: PaidPlan): string | null {
  const price = (plan === "pro" ? vars().STRIPE_PRICE_PRO : vars().STRIPE_PRICE_TEAM)?.trim();
  return price && PRICE.test(price) ? price : null;
}

/** Which plan a Stripe price is, or null for a price this server didn't set up. */
export function planForPrice(priceId: unknown): PlanId | null {
  if (typeof priceId !== "string") return null;
  if (priceId === priceFor("pro")) return "pro";
  if (priceId === priceFor("team")) return "team";
  return null;
}

/** What is set up, without revealing any value. */
export type BillingSetup = { checkout: boolean; webhook: boolean; liveKeyIgnored: boolean };

export function billingSetup(): BillingSetup {
  const raw = vars().STRIPE_SECRET_KEY?.trim() ?? "";
  return {
    checkout: secretKey() !== null && (priceFor("pro") !== null || priceFor("team") !== null),
    webhook: webhookSecret() !== null,
    liveKeyIgnored: /^(sk|rk)_live_/.test(raw),
  };
}

/** Billing works end to end only with a key, a price AND the webhook (without it, a payment would never change the plan). */
export function billingConfigured(plan?: PaidPlan): boolean {
  const setup = billingSetup();
  return setup.checkout && setup.webhook && (plan === undefined || priceFor(plan) !== null);
}

/** What every "not configured" answer says, so the model and the user get the same wording everywhere. */
export const BILLING_NOT_CONFIGURED =
  "Billing isn't configured on this server yet, so plans can't be bought or changed here. The plan's limits still apply. " +
  "Whoever runs this server can turn billing on by adding the Stripe test-mode keys (see BILLING.md).";

// ---------------------------------------------------------------- the REST calls

export class StripeError extends Error {
  override name = "StripeError";
}

async function call<T>(method: "POST" | "GET", path: string, form: Record<string, string>, idempotencyKey?: string): Promise<T> {
  const key = secretKey();
  if (!key) throw new StripeError("Stripe isn't configured.");
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: method === "POST" ? new URLSearchParams(form).toString() : undefined,
  });
  const body = (await response.json().catch(() => ({}))) as T & { error?: { type?: string; code?: string; message?: string } };
  if (!response.ok) {
    // Stripe's error type and code only; its message can quote what we sent.
    throw new StripeError(`Stripe answered ${response.status} (${body.error?.type ?? "unknown"}${body.error?.code ? `/${body.error.code}` : ""}).`);
  }
  return body;
}

export type CheckoutRequest = {
  plan: PaidPlan;
  /** For Stripe's dashboard only (client_reference_id). The webhook NEVER reads it back: it uses the recorded session. */
  orgId: string;
  /** The company's Stripe customer, if it already has one, so one company keeps one customer. */
  customer: string | null;
  successUrl: string;
  cancelUrl: string;
};

/** Create a subscription Checkout session for one plan. Returns its ID and the Stripe page to send the user to. */
export async function createCheckoutSession(request: CheckoutRequest): Promise<{ id: string; url: string }> {
  const price = priceFor(request.plan);
  if (!price) throw new StripeError(`No Stripe price is set for the ${request.plan} plan.`);
  const form: Record<string, string> = {
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: request.successUrl,
    cancel_url: request.cancelUrl,
    client_reference_id: request.orgId,
    // An hour (Stripe allows 30 minutes to 24 hours), so an abandoned session doesn't linger.
    expires_at: String(Math.floor(Date.now() / 1000) + 60 * 60),
  };
  if (request.customer) form.customer = request.customer;
  const session = await call<{ id?: unknown; url?: unknown }>("POST", "/checkout/sessions", form, crypto.randomUUID());
  if (typeof session.id !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(session.id) || typeof session.url !== "string" || !session.url.startsWith("https://")) {
    throw new StripeError("Stripe returned a Checkout session without an ID or a URL.");
  }
  return { id: session.id, url: session.url };
}

/** Expire a Checkout session nobody can complete any more (it couldn't be recorded). */
export async function expireCheckoutSession(id: string): Promise<void> {
  await call("POST", `/checkout/sessions/${encodeURIComponent(id)}/expire`, {});
}

/** A Stripe customer-portal session: the company's admin manages or cancels the subscription there, on Stripe's page. */
export async function createPortalSession(customer: string, returnUrl: string): Promise<{ url: string }> {
  const session = await call<{ url?: unknown }>("POST", "/billing_portal/sessions", { customer, return_url: returnUrl });
  if (typeof session.url !== "string" || !session.url.startsWith("https://")) throw new StripeError("Stripe returned a portal session without a URL.");
  return { url: session.url };
}

// ---------------------------------------------------------------- the webhook signature

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two hex strings of the same length. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: "missing" | "malformed" | "too_old" | "mismatch" };

/**
 * Check a Stripe-Signature header against the RAW request body (the exact
 * bytes Stripe signed; parsing and re-serialising the JSON would change them).
 * Stripe signs `${t}.${body}` with HMAC-SHA256 and the endpoint's secret, and
 * may send several v1 signatures while a secret is being rolled: any match
 * passes. A timestamp outside the tolerance is refused, so a captured event
 * can't be replayed later.
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS,
): Promise<SignatureCheck> {
  if (!header) return { ok: false, reason: "missing" };
  const parts = header.split(",").map((part) => part.trim().split("=", 2) as [string, string | undefined]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k, v]) => k === "v1" && typeof v === "string" && /^[0-9a-f]{64}$/.test(v)).map(([, v]) => v as string);
  if (!Number.isInteger(timestamp) || signatures.length === 0) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: "too_old" };
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`)));
  return signatures.some((signature) => sameHex(signature, expected)) ? { ok: true } : { ok: false, reason: "mismatch" };
}

/** Sign a body the way Stripe does (for tests and for `stripe trigger`-free local checks). */
export async function signLikeStripe(rawBody: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `t=${timestamp},v1=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`)))}`;
}
