# Build notes for the tester (step 20)

Step 20 is **built**; its **new tests are not written yet**: that is your job. This file says what was built, what each new rule is, where to aim the tests, and what was checked. Nothing was committed, pushed or deployed.

## Resources (all new, all `learn-mcp-step-20-*`)

| Resource | Name | ID |
|---|---|---|
| Worker | `learn-mcp-step-20` (production only, not deployed) | — |
| D1 (auth) | `learn-mcp-step-20-auth` | `1d58329b-5416-412e-960f-cd0fa5469569` (migrations 0001, 0002 applied locally and remotely) |
| KV (cache) | `learn-mcp-step-20-cache` | `30f87aadd0034b98822f30a0622449a9` |
| Hyperdrive (shared) | `learn-mcp-step-20` | `75abb777e6794df99992fdd0b7257c0f` (mcp_connector, verify-full, CA `3a148502-…`, caching off) |
| Hyperdrive (enterprise) | `learn-mcp-step-20-enterprise` | `4161c72cbb7a44c496ce65ed156f2684` (same settings) |
| Queues | `learn-mcp-step-20-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq` | created |
| Workflow, Durable Objects (`UserState`, `EventHub`, new `CompanyUsage`), metrics dataset `learn_mcp_step_20_tool_calls` | — | created by the first deploy / first write |
| Neon | `step-20` and `step-20-dev` in `stockroom-shared-3` and `stockroom-enterprise-3` | all four at migrations 0001–0016; `mcp_connector` password set on all four from `.env.neon` (no BYPASSRLS, not superuser) |

`compatibilityDate` is `2026-12-12`: the build ran at 04:30 local, still 12 December in UTC, and the test runtime rejects a date ahead of UTC.

## What was built

| Piece | Files |
|---|---|
| Plans in Neon (free, pro, team) + company plan + checkout sessions + processed Stripe events | `db/migrations/0016_billing.sql` |
| Plan read (KV-cached per company, Neon in background work) | `src/billing/plans.ts` |
| Per-company monthly counter, atomic check-and-add | `src/state/company-usage.ts` (`CompanyUsage`, named `org:<orgId>` in `src/state/user-state-client.ts`) |
| Plan check on every tool call | `src/security/guard.ts` → `refuseIfOverPlan` in `src/billing/meter.ts` |
| Report cost (longest report, remaining allowance, ≥ 25 % confirmation, atomic take, refund) | `chargeForReport` in `src/billing/meter.ts`; used by `start_sales_report`, `generate_sales_report` |
| Bulk imports need a paid plan | `bulk_import_orders` → `refuseUnlessImportsAllowed` |
| Downgrade stops queued work | plan re-read in the same transaction: `withImport` (`src/imports/consumer.ts`), `withReport` (`src/reports/steps.ts`) |
| Stripe REST (no SDK), signature check, test-mode-only keys | `src/billing/stripe.ts` |
| Webhook | `src/billing/webhook.ts` (`POST /billing/stripe/webhook`) |
| Checkout and billing-portal pages | `src/billing/routes.ts` (`/billing/checkout`, `/billing/portal`, `/billing/done`, `/billing/cancelled`) |
| Sealed billing links, URL-mode elicitation | `sealBillingLink`, `openBillingLink`, `askToOpenUrl` in `src/security/confirm.ts`; `clientSupportsUrlElicitation` in `src/tasks/protocol.ts` |
| Narrow webhook lookup | `lookupBillingCompany` in `src/db/client.ts` + RLS policy `stripe_lookup` |
| Tools `get_my_plan`, `upgrade_plan` | `src/tools/billing.ts`, contract `src/contracts/plan.ts` |
| PlanUsage widget | `widgets/plan-usage.tsx` (opens links with `app.openLink`; no checkout inside) |
| Docs | `BILLING.md`, `DISTRIBUTION.md`; `ARCHITECTURE.md` (proposals 12–14), `CHANGELOG.md` 0.20.0, `RELEASE.md`, `.dev.vars.example` |

## The rules to prove (aim the new tests here)

These are what README prompt 5 asks for, plus the edges I'd test first.

**Prompt 5 (required by the step):**

1. **A member can't upgrade.** `upgrade_plan` as a member → refused (`refuseUnlessAdmin`). The admin check runs **before** the billing-configured check, so a member gets the role refusal even with no Stripe keys. Also the sealed link: open `/billing/checkout?t=…` made for an admin who has since been demoted → the POST refuses (it re-reads the role in D1).
2. **A session recorded for company A can't change company B's plan**, even when metadata or `client_reference_id` name B. Call `processStripeEvent(event)` (exported) with a `checkout.session.completed` whose `id` is a session row of A and whose `metadata`/`client_reference_id` say B: A changes, B doesn't. A session ID recorded in **no** company → `unknown_reference`; the same ID in two companies (insert as owner) → `ambiguous_reference`, nothing changes.
3. **The same event twice changes the plan once** (`billing_events` primary key + the advisory lock). Second delivery → outcome `duplicate`. All outcomes are in `WebhookOutcome` (`src/billing/webhook.ts`).
4. **An older event after a newer one doesn't undo it** (`event.created < company_plans.stripe_event_at` → `stale`). E.g. `customer.subscription.updated` (team, created T2) then (pro, created T1).
5. **Twenty calls at once can't pass the limit.** Give a company a plan row with a tiny limit (insert a custom plan as owner, or put it on `free` and pre-fill the counter with `CompanyUsage.consume`), fire 20 calls in parallel, count `allowed`. The DO processes one `consume` at a time (sync KV storage), so exactly `limit - used` succeed.
6. **A cancellation stops queued work.** Start an import (team plan), then set the company to free/canceled as owner (or deliver `customer.subscription.deleted`), then run the consumer: the import is `refused` with "no longer includes bulk imports". Same for a report longer than the new plan's `maxReportMonths` (start a 24-month report on pro, downgrade to free, run `beginReport`/`readPage`).

**Also worth testing:**

- Webhook signature: missing header, malformed, wrong secret, body changed by one byte, timestamp older than 300 s, several `v1` entries where one is right (accepted). `signLikeStripe` in `src/billing/stripe.ts` makes valid headers for tests. The webhook needs `STRIPE_WEBHOOK_SECRET`: set it per test (it is read from `env` at call time), or call `processStripeEvent` directly to skip the signature.
- `livemode: true` events are ignored; unhandled event types are ignored; a subscription event for a subscription ID the company never recorded is ignored.
- Checkout completion uses the plan **recorded with the session** (`billing_checkout_sessions.plan_id`), never a price or metadata in the event.
- `past_due` keeps the plan (status shown in `get_my_plan`); `deleted`/`canceled`/`unpaid`/`incomplete_expired` → free.
- Exempt tools: `get_my_plan` and `upgrade_plan` work when the company is over its limit, and don't count.
- Per-company counting: company A at its limit, company B unaffected (tenant isolation checklist item). DO name is `org:<orgId>` from the token; `CompanyUsage` also refuses a call whose `orgId` differs from the one it first stored.
- Report cost: on `free` (24/month) a 12-month report is 50 % → confirmation (form elicitation in a client with forms, `confirmationToken` otherwise); a 13-month report is refused (max 12); a third year report in the month is refused (36 > 24). A failed Workflow start refunds the months (see the existing "Workflows create() fails" tests: the months should come back).
- `generate_sales_report`: when the cost confirmation fires it replaces the long-period confirmation (the user is asked once).
- Sealed billing links: expired (30 min), tampered, a link for company A opened by… anyone (it carries A and the admin; the POST re-checks that admin's current role in A), a `portal` token used on `/billing/checkout`.
- `UPGRADE_LINKS=not_chatgpt` with a ChatGPT client ID (`https://chatgpt.com/...` CIMD URL): `upgrade_plan` isn't listed, `get_my_plan` has no plan name/price/links, the limit message has no upgrade text. `none` hides them for everyone.
- Live key ignored: `STRIPE_SECRET_KEY=sk_live_…` → billing not configured.
- Logs: Stripe secret values are scrubbed (`secretValues` in `log.ts`).

## Test configuration (already in place)

- `vitest.config.ts` sets `DEFAULT_PLAN: "team"`: a company with no `company_plans` row is on Team in tests, because the copied tests reuse a few companies for thousands of calls and 36-month reports. **Billing tests should give their companies an explicit plan row** (owner SQL: `INSERT INTO company_plans (org_id, plan_id, status, updated_by) VALUES (...)`), and clear the KV plan cache (`forgetPlan(orgId)`) after changing it directly.
- No Stripe values are set in tests, so billing is "not configured" unless a test sets them.
- Durable Object storage is per test run in Miniflare, so monthly counts start at zero each run.

## Changes to copied tests (expectations only)

- Tool counts 33 → 35 (`hardening`, `scopes`, `security-unit`); `tool-list` names list gains `get_my_plan`, `upgrade_plan`.
- `widgets.test.ts`: `plan-usage` → `get_my_plan`.
- `data-matrix.test.ts`: three new business tables with write probes; `billing_checkout_sessions` expects the extra `stripe_lookup` policy (SELECT only).
- `roles.test.ts`: grants for the four new tables.
- `environments.test.ts`: checks no step 18 **or step 19** name or ID is reused.
- `sales-reports.test.ts`, `report-tasks.test.ts`: the report handlers now take the request context (a stub is passed).
- `rate-limit.test.ts`: `upgrade_plan` is a write tool (not read-only), so it is in the list of tools that must pass the per-user write limit; it now does (`limitWrites`).
- `security-unit.test.ts`: the new service identity `service:stripe-webhook`.
- `company-tools.test.ts` and `tenancy/cross-tenant.test.ts`: KV now also holds `org:<orgId>:plan` (the cached plan), so the allowed key shapes are `settings` or `plan`.
- `widget-pages.test.ts`: six widget pages, with `plan-usage`.

## How to turn billing on (for the learner)

See [BILLING.md, Turning billing on](BILLING.md#turning-billing-on). In short: create two test-mode prices and a webhook endpoint `<origin>/billing/stripe/webhook` for the five events listed there, then add `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM` to `.dev.vars` and, for the deployed Worker, run in your own terminal:

```
npx cf workers secrets update STRIPE_SECRET_KEY --worker learn-mcp-step-20
npx cf workers secrets update STRIPE_WEBHOOK_SECRET --worker learn-mcp-step-20
npx cf workers secrets update STRIPE_PRICE_PRO --worker learn-mcp-step-20
npx cf workers secrets update STRIPE_PRICE_TEAM --worker learn-mcp-step-20
```

## Checks run

Run on 2026-12-13 (local), against test pair C from `.env.neon`:

| Check | Result |
|---|---|
| `npm run typecheck` (build, `cf workers types`, `tsc`, `tsc -p widgets`) | passes; six widgets built, `plan-usage` 886 KB (218 KB gzipped) |
| `npm run check:architecture` | passes, 10 rules |
| `npm test` (full suite) | **60 files, 1,288 tests, all passed** (about 6 minutes) |
| `npm run db:migrate:all` | `0016_billing.sql` applied on all four branches; 0001–0015 already there |
| `npm run db:connector -- dev` / `-- step` | connector passwords set on all four; logged in as `mcp_connector` with no BYPASSRLS |
| `npm run auth:migrate:local` / `:remote` | D1 0001 and 0002 applied |

None of the new billing behaviour has a test yet beyond what the copied suite touches (every call now passes the plan check on the Team default plan). The webhook, checkout pages, limits, cost confirmation and downgrade checks are **built and typechecked but not yet tested**.

## Not done (by the brief)

- New billing tests and the tenant-isolation record for step 20 (prompt 5): for the tester.
- No deploy, no commit, no push, no CI workflow, no NOTES.md / HANDOFF / TENANCY test sections.
- Prompt 7 (deploy and test in Claude and ChatGPT) needs a deploy.
