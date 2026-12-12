# Billing: plans, limits and Stripe (step 20)

How Stockroom charges for the sales server, and where each rule is enforced. The short version: **the server decides, on every call, whether the company's plan allows it**. The model, the chat and the widget never do; a hidden button is not a control. Payment happens only on Stripe's own pages, outside the chat, and a plan changes only when Stripe's signed webhook says so.

## The plans

Stored in Neon (`billing_plans`, migration `db/migrations/0016_billing.sql`), the same for every company.

| Plan | Price | Tool calls a month | Report-months a month | Longest report | Bulk imports |
|---|---|---|---|---|---|
| Free | $0 | 1,000 | 24 | 12 months | no |
| Pro | $49/month | 20,000 | 96 | 24 months | yes |
| Team | $149/month | 100,000 | 360 | 36 months | yes |

- **Tool calls** count every tool call, reads included, except `get_my_plan` and `upgrade_plan` (a company over its limit must still be able to see where it stands and upgrade).
- **Report-months** count the months a sales report covers: `start_sales_report` costs 12, `generate_sales_report` one per month in the period. A report that uses **a quarter or more** of the month's allowance asks the user to confirm first (step 16's sealed form, or the two-call `confirmationToken`), stating the share and what is left.
- **Longest report** and **bulk imports** are features: a free company can't start a 13-month report or a bulk import at all.
- Every count is per company and per calendar month in UTC. It resets at 00:00 UTC on the 1st.

### Why these limits (cost reasoning)

What a call costs us is mostly Workers requests and CPU, a few Neon queries through Hyperdrive, a Durable Object request (the counter), and Analytics Engine and log writes. A report is the expensive thing: a Workflow run that reads every order in the period, page by page, so its cost grows with the months it covers. That is why reports are metered by the month, separately from calls.

These are planning numbers for a teaching server, not a quote: check them against your own Cloudflare and Neon bills before you sell anything.

- **Free** is sized to be a real trial (a few dozen questions a day, two year reports a month) while staying inside what the free tiers absorb for a handful of companies.
- **Pro** covers a small distributor's daily use. At 20,000 calls a month, even several Workers, Durable Object and Neon requests per call stays a small fraction of $49 on the paid plans, leaving margin for Stripe's fee and support.
- **Team** is for a company with many users and long reports. Its report allowance (360 months, ten 36-month reports) is where Neon compute time starts to matter, which is why it costs three times Pro.
- **Bigger than Team**: the limit message says to contact Stockroom; a dedicated Neon database (step 7's enterprise tier) is priced by hand.

## Where each rule is enforced

```
tools/call ──► guard.ts: scope ─► per-user rate limit ─► refuseIfOverPlan ─► the tool
                                                          │
                                                          ├─ currentPlan(tenant): KV org:<orgId>:plan, else Neon
                                                          └─ CompanyUsage "org:<orgId>": consume(calls, 1, limit)
```

| Rule | Where | Notes |
|---|---|---|
| A call over the monthly limit does nothing | `src/security/guard.ts` → `refuseIfOverPlan` (`src/billing/meter.ts`) | Runs before every tool except the two exempt ones. The refusal is a recoverable tool error: what was used, when it resets, and what an admin can do (a sealed checkout link for an admin when billing is configured). `_meta["stockroom/rateLimited"].bucket = "plan"` for the audit line. |
| Usage is counted per company, atomically | `src/state/company-usage.ts` (Durable Object `CompanyUsage`, named `org:<orgId>` by `src/state/user-state-client.ts`) | `consume()` checks and adds in one step, so twenty calls at once can't pass the limit. It also refuses a stored company that doesn't match, so an object can't be reused for another company. Only this month and last month are kept. |
| A report's cost is checked and taken before it starts | `chargeForReport` in `src/billing/meter.ts`, called by `start_sales_report` and `generate_sales_report` | Longest-report check, remaining-allowance check, cost confirmation (≥ 25 %), then an atomic `consume`. Given back with `refund()` if the Workflow fails to start. |
| A downgrade stops queued work | `src/imports/consumer.ts` (`withImport`) and `src/reports/steps.ts` (`withReport`) | Each batch and each Workflow step reads the plan from Neon **in the same transaction** as its work (never the cache). An import stops if the plan no longer includes bulk imports; a report stops if it is now longer than the plan allows. The reason is recorded on the import or report. |
| Bulk imports are a paid feature | `bulk_import_orders` → `refuseUnlessImportsAllowed` | After the admin check, before anything is recorded or queued. |
| Only an owner or admin can buy | `upgrade_plan` (`refuseUnlessAdmin`), then again in `src/billing/routes.ts` | The link is sealed to one company, one admin and one plan for 30 minutes. When it is opened (in a browser, with no access token), the route re-reads the user's **current** role in D1 before it creates anything at Stripe. |
| A plan changes only through Stripe | `src/billing/webhook.ts` | See below. Nothing the model, the user or the widget sends can change `company_plans`. |

The plan is cached in KV for a few minutes under `org:<orgId>:plan`; the webhook clears it after every change, and background work never uses the cache.

## The Stripe flow

1. An admin calls `upgrade_plan` (or presses **Upgrade** in the PlanUsage widget, or opens the link in a limit message). The server makes a **sealed link** to `/billing/checkout?t=…` on this Worker.
   - A client with URL-mode elicitation gets `input_required` with `elicitUrl`: the host shows the link and the user chooses to open it. The answer (accept, decline, cancel) only says whether they opened it; **it is never proof of payment**.
   - Any other client gets the plain link to give the user. The widget opens it with the standard `app.openLink`.
2. `GET /billing/checkout` shows a short confirmation page (a button, so link previews and prefetchers can't start a checkout). `POST` re-checks the seal and expiry, the user's current admin role, the company's current plan (it must be an upgrade), and that billing is configured. Then it creates the Checkout Session at Stripe **on the server** (mode `subscription`, the plan's price, the company's existing Stripe customer if it has one, a 60-minute expiry) and records the session ID against the company in `billing_checkout_sessions` **before** redirecting to Stripe. If that record can't be written, the session is expired at Stripe and nothing is charged.
3. The user pays on Stripe's page. No card detail ever passes through the chat, a form, the widget or this server.
4. Stripe calls `POST /billing/stripe/webhook`. The handler:
   - verifies the `Stripe-Signature` header against the **raw** body (HMAC-SHA256, any `v1` signature, 5-minute tolerance), and refuses anything else with 400;
   - ignores live-mode events (this step is test mode only) and event types it doesn't handle;
   - finds the company **only from the stored record**: the session ID (checkout events) or the subscription ID (subscription events), through one narrow lookup (`lookupBillingCompany` in `src/db/client.ts`). Metadata and `client_reference_id` are never trusted. No record, or records in more than one company, and the event is ignored;
   - sets the tenant with the step 6 helper (`forTenant`) and, in one transaction under a per-company advisory lock: skips an event ID it has already processed (`billing_events`), skips an event **older** than the last one it applied (`company_plans.stripe_event_at`), and applies the change. A checkout completion sets the plan **recorded with the session** (not one named in the event); a subscription update maps the price back to a plan; a cancellation (or an unpaid or expired subscription) returns the company to Free; `past_due` keeps the plan and shows a warning;
   - clears the cached plan and answers 200. A database failure answers 500, so Stripe retries.

### The narrow lookup (why it isn't a SECURITY DEFINER function)

The webhook arrives with no signed-in user, so forced row-level security hides every checkout record. Rather than a function that bypasses row-level security (the role tests forbid those), `billing_checkout_sessions` has a second policy, `stripe_lookup`: **SELECT only**, and only the rows whose session or subscription ID equals `app.billing_lookup`. Only `src/db/client.ts` sets that setting, in a read-only transaction that returns `org_id` and nothing more. With neither setting, no row is visible.

## Handled Stripe events

Subscribe the webhook endpoint to exactly these:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.expired`
- `customer.subscription.updated`
- `customer.subscription.deleted`

## Turning billing on

Everything works without Stripe: the limits apply, `get_my_plan` shows usage, and the upgrade answers say "Billing isn't configured on this server yet". To turn it on (test mode only):

1. In the Stripe dashboard, **in test mode**, create two products with a monthly recurring price each: Pro ($49) and Team ($149). Copy the two `price_…` IDs.
2. Add a webhook endpoint `https://learn-mcp-step-20.<your-subdomain>.workers.dev/billing/stripe/webhook` with the five events above. Copy its signing secret (`whsec_…`).
3. Enable the customer portal (Settings → Billing → Customer portal) so admins can change or cancel.
4. Put the four values in `.dev.vars` for local use: `STRIPE_SECRET_KEY` (`sk_test_…` or a restricted `rk_test_…`), `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`. Locally, `stripe listen --forward-to localhost:8787/billing/stripe/webhook` prints its own `whsec_` to use instead.
5. For the deployed Worker, run each of these **in your own terminal** and paste the value at the prompt:

   ```
   npx cf workers secrets update STRIPE_SECRET_KEY --worker learn-mcp-step-20
   npx cf workers secrets update STRIPE_WEBHOOK_SECRET --worker learn-mcp-step-20
   npx cf workers secrets update STRIPE_PRICE_PRO --worker learn-mcp-step-20
   npx cf workers secrets update STRIPE_PRICE_TEAM --worker learn-mcp-step-20
   ```

They are deliberately **not** declared in `cloudflare.config.ts`, because the Cloudflare CLI treats a declared secret as required and would refuse to deploy without Stripe. A live key (`sk_live_…`) is ignored: this step never takes real money. The values are scrubbed from logs (`src/observability/log.ts`).

## Settings

| Variable | Values | What it does |
|---|---|---|
| `DEFAULT_PLAN` | `free` (production), `pro`, `team` | The plan of a company with no `company_plans` row. The test configuration uses `team` (`vitest.config.ts`), because the copied tests reuse a few companies for many calls. |
| `UPGRADE_LINKS` | `all` (default), `not_chatgpt`, `none` | Where plans, prices and upgrade links may be shown. `not_chatgpt` is for a ChatGPT directory listing (DISTRIBUTION.md): the limits still apply, but the plan isn't named or sold and `upgrade_plan` isn't listed for ChatGPT callers. |
