import { forTenant } from "../db/client";
import { log } from "../observability/log";
import { type BillingLink, openBillingLink } from "../security/confirm";
import { currentMembership } from "../tenant/context";
import { publicOrigin } from "./meter";
import { type PaidPlan, priceLabel, readPlan } from "./plans";
import { BILLING_NOT_CONFIGURED, StripeError, billingConfigured, billingSetup, createCheckoutSession, createPortalSession, expireCheckoutSession } from "./stripe";
import { handleStripeWebhook } from "./webhook";

// Step 20: the billing pages, opened in a BROWSER, outside the chat. Payment
// details are only ever typed on Stripe's own pages; nothing here takes them.
//
//   GET  /billing/checkout?t=<sealed>  "Continue to Stripe" page for one plan
//   POST /billing/checkout             re-check the admin, create the Checkout
//                                      session, RECORD it against the company,
//                                      then 303 to Stripe
//   GET  /billing/portal?t=<sealed>    "Manage billing" page
//   POST /billing/portal               303 to Stripe's customer portal
//   GET  /billing/done | /billing/cancelled   where Stripe sends the user back
//   POST /billing/stripe/webhook       Stripe's events (src/billing/webhook.ts)
//
// The sealed link (src/security/confirm.ts) names the company, the admin and
// the plan, and expires in 30 minutes. A GET only shows a page with a button:
// link previewers and prefetchers fetch with GET, and must not create
// sessions at Stripe. The POST re-checks, in D1, that the person is STILL an
// owner or admin of the company before anything is created, and records the
// session in the company's database BEFORE sending the user to Stripe, so the
// webhook can always find the company from its own record.

const PREFIX = "/billing/";

export function isBillingRequest(pathname: string): boolean {
  return pathname.startsWith(PREFIX);
}

/** Escape text for HTML. Every value put into a page goes through this. */
function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1f2328}" +
  "h1{font-size:1.4rem}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:0;background:#1f6feb;color:#fff;cursor:pointer}" +
  ".note{color:#57606a;font-size:.9rem}@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}.note{color:#8b949e}}";

/** A small page. `body` must already be escaped HTML. */
function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Stockroom</title><style>${STYLE}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // The link's token is in the URL: never send it on to another site.
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-frame-options": "DENY",
    },
  });
}

const BACK = "<p>Go back to the chat to carry on.</p>";

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

/** The sealed token, from the query (GET) or the form (POST). */
async function tokenOf(request: Request): Promise<string | null> {
  if (request.method === "GET") return new URL(request.url).searchParams.get("t");
  const type = request.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded")) return null;
  const form = new URLSearchParams((await request.text()).slice(0, 2_000));
  return form.get("t");
}

type Checked = { ok: true; link: BillingLink; route: { orgId: string; tier: "shared" | "enterprise"; database: string; requestId: string } } | { ok: false; response: Response };

/** Open the link, and check the person is STILL an owner or admin of that company (D1, now). */
async function checkLink(request: Request, purpose: BillingLink["p"]): Promise<Checked> {
  const opened = await openBillingLink(await tokenOf(request));
  if (!opened.ok || opened.link.p !== purpose) {
    const why = opened.ok ? "isn't a link for this page" : opened.reason === "expired" ? "has expired (links work for 30 minutes)" : "isn't valid";
    return { ok: false, response: page(400, "This link can't be used", `<p>This billing link ${esc(why)}. Nothing was charged.</p><p>Go back to the chat and ask for your plan again to get a fresh link.</p>`) };
  }
  const { link } = opened;
  const membership = await currentMembership(link.o, link.u);
  if (!membership || membership.role !== "admin") {
    log.warn({ event: "billing_link_forbidden", purpose, orgId: link.o });
    return {
      ok: false,
      response: page(403, "Only an owner or admin can do this", "<p>Only an owner or admin of the company can change its plan, and this account isn't one (any more). Nothing was charged.</p>" + BACK),
    };
  }
  return { ok: true, link, route: { orgId: link.o, tier: membership.tier, database: membership.database, requestId: crypto.randomUUID() } };
}

const INSERT_SESSION_SQL = `
  INSERT INTO public.billing_checkout_sessions (org_id, session_id, plan_id, created_by)
  VALUES ($1, $2, $3, $4)`;

async function checkout(request: Request): Promise<Response> {
  const checked = await checkLink(request, "checkout");
  if (!checked.ok) return checked.response;
  const { link, route } = checked;
  const plan = link.plan as PaidPlan;
  if (!billingConfigured(plan)) return page(503, "Billing isn't set up", `<p>${esc(BILLING_NOT_CONFIGURED)}</p>${BACK}`);

  const current = await readPlan(route);
  const target = current.plans.find((p) => p.planId === plan)!;
  if (target.sortOrder <= current.plan.sortOrder) {
    return page(409, `Already on ${current.plan.name}`, `<p>The company is already on the ${esc(current.plan.name)} plan, so there is nothing to buy. To change or cancel it, use Manage billing.</p>${BACK}`);
  }

  if (request.method === "GET") {
    const token = new URL(request.url).searchParams.get("t") ?? "";
    return page(
      200,
      `Upgrade to ${target.name}`,
      `<p>${esc(target.name)}: ${esc(priceLabel(target))}, ${target.monthlyToolCalls.toLocaleString("en-US")} tool calls and ${target.monthlyReportMonths} report-months a month, reports up to ${target.maxReportMonths} months${target.bulkImports ? ", bulk imports" : ""}.</p>` +
        `<p>You'll pay on Stripe's own page (test mode: use a Stripe test card). Your plan changes as soon as Stripe confirms the payment.</p>` +
        `<form method="post" action="/billing/checkout"><input type="hidden" name="t" value="${esc(token)}"><button type="submit">Continue to Stripe Checkout</button></form>` +
        `<p class="note">This link works for 30 minutes, only for you.</p>`,
    );
  }

  let session: { id: string; url: string };
  try {
    session = await createCheckoutSession({
      plan,
      orgId: route.orgId,
      customer: current.stripeCustomerId,
      successUrl: `${publicOrigin()}/billing/done`,
      cancelUrl: `${publicOrigin()}/billing/cancelled`,
    });
  } catch (error) {
    log.error({ event: "checkout_create_failed", orgId: route.orgId, message: error instanceof StripeError ? error.message : "unknown" });
    return page(502, "Stripe couldn't start the checkout", `<p>Stripe didn't create the checkout page, so nothing was charged. Try again in a minute.</p>${BACK}`);
  }
  try {
    // Recorded against the company BEFORE the user reaches Stripe: the webhook finds the company only from this row.
    await forTenant(route, (query) => query(INSERT_SESSION_SQL, [session.id, plan, link.u]), { write: true });
  } catch (error) {
    // Unrecorded, the payment could never be matched to the company: close the session instead of sending the user there.
    log.error({ event: "checkout_record_failed", orgId: route.orgId, message: error instanceof Error ? error.message : "unknown" });
    await expireCheckoutSession(session.id).catch(() => {});
    return page(500, "The checkout couldn't be started", `<p>The server couldn't record this checkout, so it was cancelled before you paid anything. Try again in a minute.</p>${BACK}`);
  }
  log.info({ event: "checkout_started", orgId: route.orgId, plan });
  return redirect(session.url);
}

async function portal(request: Request): Promise<Response> {
  const checked = await checkLink(request, "portal");
  if (!checked.ok) return checked.response;
  if (!billingSetup().checkout) return page(503, "Billing isn't set up", `<p>${esc(BILLING_NOT_CONFIGURED)}</p>${BACK}`);
  const current = await readPlan(checked.route);
  if (!current.stripeCustomerId) return page(404, "No billing account yet", `<p>The company hasn't bought a plan, so there is no billing account to manage.</p>${BACK}`);
  if (request.method === "GET") {
    const token = new URL(request.url).searchParams.get("t") ?? "";
    return page(
      200,
      "Manage billing",
      `<p>Stripe's billing page shows the ${esc(current.plan.name)} subscription, its invoices and payment method, and lets you change or cancel it.</p>` +
        `<form method="post" action="/billing/portal"><input type="hidden" name="t" value="${esc(token)}"><button type="submit">Open Stripe billing</button></form>`,
    );
  }
  try {
    const { url } = await createPortalSession(current.stripeCustomerId, `${publicOrigin()}/billing/done`);
    return redirect(url);
  } catch (error) {
    log.error({ event: "portal_create_failed", orgId: checked.route.orgId, message: error instanceof Error ? error.message : "unknown" });
    return page(502, "Stripe couldn't open billing", `<p>Try again in a minute.</p>${BACK}`);
  }
}

/** Every /billing/ request. */
export async function handleBillingRequest(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  switch (pathname) {
    case "/billing/stripe/webhook":
      return handleStripeWebhook(request);
    case "/billing/checkout":
      return request.method === "GET" || request.method === "POST" ? checkout(request) : page(405, "Not allowed", "");
    case "/billing/portal":
      return request.method === "GET" || request.method === "POST" ? portal(request) : page(405, "Not allowed", "");
    case "/billing/done":
      return page(
        200,
        "Thank you",
        "<p>If you paid, Stripe is confirming it now. Your plan changes as soon as Stripe tells this server, usually within seconds; the chat doesn't decide it.</p>" +
          "<p>Go back to the chat and ask for your plan (get_my_plan) to see it.</p>",
      );
    case "/billing/cancelled":
      return page(200, "Checkout cancelled", `<p>Nothing was charged and the plan hasn't changed.</p>${BACK}`);
    default:
      return page(404, "Not found", "");
  }
}
