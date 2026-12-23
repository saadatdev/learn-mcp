Live MCP URL: https://learn-mcp-step-20.saadat-mcp.workers.dev/mcp

# Step 20 notes: billing and distribution

[BILLING.md](BILLING.md) explains the plans, Stripe setup and limits, [DISTRIBUTION.md](DISTRIBUTION.md) has the completed directory checklist for Claude and ChatGPT, and [BUILD-NOTES.md](BUILD-NOTES.md) records what was built and how to test it.

## What step 20 adds

| Plan | Price | Calls a month | Report-months a month | Longest report | Bulk imports |
|---|---|---|---|---|---|
| Free | $0 | 1,000 | 24 | 12 months | no |
| Pro | $49 | 20,000 | 96 | 24 months | yes |
| Team | $149 | 100,000 | 360 | 36 months | yes |

- **Plans** live in Neon; a company's plan is cached in KV, and Free is the default.
- **Limits** are counted per company (not per user) in a `CompanyUsage` Durable Object named `org:<orgId>`, and checked on every tool call except `get_my_plan` and `upgrade_plan`. A report that would use 25% or more of the month's report allowance asks the user to confirm first. If a downgrade stops allowing a queued import or report, it stops at its next step with the reason recorded.
- **Stripe:** checkout links are created only on the server, only for an owner or admin, and open outside the chat. The webhook verifies Stripe's signature, finds the company only from the checkout session recorded on the server, applies each event once, and never lets an older event undo a newer one. Only test-mode keys are accepted.
- **Tools:** `get_my_plan` (with a plan-and-usage widget) and `upgrade_plan`.
- **ChatGPT listing rules:** the setting `UPGRADE_LINKS=not_chatgpt` keeps the limits but hides plans, prices and upgrade links from ChatGPT users.

## Deploy and what I saw

- **Deploy:** `npm run auth:migrate:remote`, then `npm run deploy -- --secrets-file ..\..\_command-center\step20.secrets` (outside the repo, deleted afterwards). `GET /mcp` without a token → 401. No Stripe keys are set, so billing runs in its "not configured" mode.
- **Users:** user 1 in Claude (shared tier), user 2 in ChatGPT (enterprise tier), both seeded with `db:seed` + `embed`.
- **`get_my_plan`** ([claude-plan.png](claude-plan.png), [chatgpt-plan.png](chatgpt-plan.png)): both clients showed the plan-and-usage widget: **Free plan, December 2026, resets 2027-01-01**, tool calls 0 of 1,000, report-months 0 of 24, "Reports up to 12 months" and "No bulk imports", with the Pro ($49) and Team ($149) options. ChatGPT also showed the notice that billing isn't configured yet and the plan's limits still apply.
- **"Upgrade us to the Pro plan"** ([claude.png](claude.png), [chatgpt.png](chatgpt.png)): `upgrade_plan` refused cleanly in both clients: billing isn't configured (no Stripe test-mode keys), the company stays on Free, and nothing changed. Claude explained that with keys set it would return a Stripe Checkout link to open outside the chat, and that the plan only changes once Stripe confirms the payment.
- **Usage limit reached** ([claude-limit.png](claude-limit.png), [chatgpt-limit.png](chatgpt-limit.png)): I asked both clients for "a sales report for January 2025 to June 2026" (18 months; the Free plan allows reports of at most 12). **Claude:** `generate_sales_report` came back refused (marked Failed) and nothing was started; Claude then opened `get_my_plan`, which shows Free, 0 of 24 report-months used and the "Reports up to 12 months" limit, with Pro and Team as the upgrade path. **ChatGPT:** before running anything it asked me to confirm, because an 18-month report is a costly action (more than 25% of the month's report allowance); the screenshot shows that confirmation step, not the refusal that followed. No usage was counted in either client.
- **After a test-mode upgrade:** not shown. Stripe isn't available for accounts in Pakistan, so I couldn't run a test-mode Checkout; the webhook path (signature check, plan change, duplicates, out-of-order events, cancellation) is covered by `test/billing-webhook.test.ts` instead.
- **Small things I noticed:** the widget's usage labels were missing a space ("tool calls0 of 1,000"; fixed by the tester with a regression test, see BUGS.md, live after the redeploy), and ChatGPT showed the prices because `UPGRADE_LINKS=not_chatgpt` is not turned on in this deploy; before listing in the ChatGPT directory it must be set.
- **Tests:** **63 files, 1,314 tests pass** (`npm run typecheck` + `npm test` against test pair C). Added 26 new tests across `test/billing-webhook.test.ts` (11), `test/billing-plans.test.ts` (9), `test/billing-upgrade.test.ts` (5), and `test/widget-pages.test.ts` (+1, fixing the missing space on `PlanUsage` labels in `BUGS.md`). Two planted-bug checks (recorded in `TENANCY.md`, rows 23–24) were caught and reverted: counting usage per user instead of per company (4 red in `test/billing-plans.test.ts`) and trusting `metadata.orgId` in the webhook (2 red in `test/billing-webhook.test.ts`).

## Why these plans and limits

| Plan | Price | Tool calls a month | Report-months a month | Longest report | Bulk imports |
| --- | --- | --- | --- | --- | --- |
| Free | free | 1,000 | 24 | 12 months | no |
| Pro | $49/month | 20,000 | 96 | 24 months | yes |
| Team | $149/month | 100,000 | 360 | 36 months | yes |

The plans are rows in Neon (`billing_plans`), so a price change is data, not a deploy. Most of a call's cost is Workers requests and CPU, a few Neon queries through Hyperdrive and one Durable Object request for the counter; a report is the expensive thing, because a Workflow reads every order in the period, so reports are metered in **report-months**, not calls. Free is sized as a real trial (a few dozen questions a day, two year-long reports a month), Pro covers a small distributor's daily use with margin for Stripe's fee, and Team's report allowance is where Neon compute starts to matter, so it costs three times Pro. These are planning numbers for a teaching server, not a quote ([BILLING.md](BILLING.md)).

## Design decisions and trade-offs

- **Count per company, in one Durable Object.** `CompanyUsage` named `org:<orgId>` checks and adds in one step, so twenty calls at the same moment can't slip past the limit, and one company's use never counts against another's. A per-user counter would let a company multiply its plan by adding users.
- **Check before the tool runs.** `refuseIfOverPlan` sits in the guard, after the scope check and the per-user rate limit and before every tool except `get_my_plan` and `upgrade_plan`, so a company over its limit can still see its plan and upgrade. A report's cost is taken before it starts and given back if it fails to start.
- **The webhook trusts nothing in the request.** Stripe's signature is verified; the company comes from the checkout session the server recorded when it created the link, never from the event's metadata; duplicate and out-of-order events are ignored by event time.
- **A narrow lookup instead of a privileged function.** The webhook has no signed-in user, so row-level security hides every checkout record. Rather than a `SECURITY DEFINER` function (the role tests forbid those), `billing_checkout_sessions` has a second policy that allows SELECT of only the row whose session ID the webhook already holds.
- **ChatGPT listing rules.** With `UPGRADE_LINKS=not_chatgpt` the limits still apply in ChatGPT, but plans, prices and upgrade links are hidden there, as its directory rules ask. That's why ChatGPT's upgrade answer differs from Claude's.
- **Checkout opens outside the chat.** Links are created only on the server, only for an owner or admin, and open in the browser (URL-mode elicitation, or a link as the fallback), so card details never pass through the model.

## Distribution

[DISTRIBUTION.md](DISTRIBUTION.md) has the completed checklists for Claude's Connectors Directory and ChatGPT's directory, listing drafts for both, a reviewer test account plan, draft privacy policy and terms, and what's still missing before a real submission (a custom domain, a support address, and live Stripe once I have a supported account).

## Reflection

- **What I learned:** a price only means something if the server enforces it, so usage is counted per company in one Durable Object, and the Stripe webhook trusts nothing in the request (signature, server-side checkout record, replays, out-of-order events).
- **What was hard and how I got past it:** Stripe isn't available for accounts in Pakistan, so I couldn't run a real test-mode checkout; I built billing to work and say "billing isn't configured" without keys, and proved the webhook and limits with signed test events and 26 billing tests instead.
- **What I'll learn next on my own:** setting up Stripe test mode through a supported account (with my US partner) to show a real upgrade, and preparing the directory listings for Claude and ChatGPT from DISTRIBUTION.md.
