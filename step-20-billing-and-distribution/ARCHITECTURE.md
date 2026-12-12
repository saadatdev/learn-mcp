# Architecture: Stockroom sales server (step 20)

> **Status: proposed.** Every rule below describes what the code does today, and `scripts/check-architecture.sh` checks all ten. Read each rule and decide whether to keep, change or drop it, then change **Decision** from *proposed* to *kept* (or edit the rule). Once a rule is decided, an agent may *propose* a change to it, but a rule and the code it governs never change in the same commit.

Coding agents write most changes to this server, and nobody reads every line. These boundaries are what a reviewer checks instead. They keep the parts that must be right in **one place each**, where the tests aim hardest: tenant isolation in the database module, redaction in the log module, naming in the tenant helpers.

## The shape of the server

```
src/index.ts            fetch: auth routes, auth pages, /mcp (protectMcp), /billing/* (step 20) · queue: imports and events
src/auth/               Better Auth on D1, token checks (protectMcp), the sign-in pages
src/tenant/             who the request is for (context.ts), KV cache, names and envelopes (keys.ts)
src/db/                 the ONLY database access: client.ts (forTenant), router.ts (shared or dedicated)
src/security/           scopes, call limits, confirmations (CONFIRM_SECRET), the audit/tool-call line (guard.ts)
src/tools/              one file per tool: validate input, call a domain module, shape the result
src/sales/ search/ company/ contracts/   domain logic and SQL, run through forTenant
src/state/              Durable Objects (UserState, EventHub, CompanyUsage) and the only place their names are built
src/billing/            step 20: plans (plans.ts), the per-call plan check (meter.ts), Stripe (stripe.ts), the webhook and /billing pages
src/imports/ events/ reports/ tasks/     queues, the Workflow and MCP Tasks
src/observability/      log.ts (the only console writer), trace.ts (spans), metrics.ts, background.ts
src/environment.ts      which environment this is (STAGE) and the only place resource names are built
src/ui/ skills/         widget pages and skills (built from widgets/ and skills/; generated files)
```

## Rules

| # | Rule | Why | Decision |
|---|---|---|---|
| 1 | Only `src/db/client.ts` imports the Postgres driver (`pg`). Tools, resources and widgets never do. | One module owns connections, so no tool can open a connection that skips row-level security. | proposed |
| 2 | Only `src/db/client.ts` opens a transaction or sets the tenant (`BEGIN`, `SET LOCAL`, `set_config`). Everything else runs SQL through `forTenant` (its `query` and `catalog` helpers). | The company is set per transaction in one helper; a second copy is where a leak would start. | proposed |
| 3 | Only `src/db/` and `src/tenant/` reach the Hyperdrive bindings. | Which database a company uses (shared or dedicated) is decided by the tenant router, never by a tool. | proposed |
| 4 | Only `src/tenant/cache.ts` touches the KV namespace, with keys built from the verified company (`org:<orgId>:...`). | A key built anywhere else could forget the company. | proposed |
| 5 | Durable Object names are built only in `src/state/user-state-client.ts`, from the verified company and user IDs. | Same reason as rule 4, for per-user state. | proposed |
| 6 | Only `src/observability/log.ts` writes to the console. | All logs pass through one redactor: no secrets, tokens, emails or arguments reach Workers Logs. | proposed |
| 7 | Only `src/reports/runs.ts` starts or controls the Workflow (`env.SALES_REPORTS`). | A run is created only after its row exists under row-level security. | proposed |
| 8 | No tool input schema has a company or user ID field (`orgId`, `userId`, `companyId`, `tenantId` and their snake_case forms). | The tenant comes only from the verified token. | proposed |
| 9 | Queues are sent to only from `src/imports/start.ts` and `src/events/hub.ts`. | Every message carries the tenant envelope those two build. | proposed |
| 10 | `BETTER_AUTH_SECRET` and `CONFIRM_SECRET` are read only by `src/auth/`, `src/security/confirm.ts` and `src/observability/log.ts` (which reads them only to scrub them from logs). | Fewer readers, fewer places a secret can leak. | proposed |

## Proposed in step 18, not yet a rule

| # | Proposal | Why |
|---|---|---|
| 11 | Queue names, the server name and other per-environment resource names are built only in `src/environment.ts` (from `RESOURCE_PREFIX`), and the IDs only in `environments.ts`. | A name typed by hand in a module is where staging would end up reading production's queue. Today the tests check it (`test/environments.test.ts`, `test/environment-queues.test.ts`); decide whether to keep it, and add it to `scripts/check-architecture.sh` in a later change, not in the same one. |

## Proposed in step 20, not yet a rule

| # | Proposal | Why |
|---|---|---|
| 12 | The Stripe values (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*`) are read only by `src/billing/stripe.ts`, and by `src/observability/log.ts` only to scrub them. | Rule 10 for the Stripe keys: one reader, one place a test-mode-only check lives. Today it holds (a search for `STRIPE_` outside those two files finds only comments); add it to rule 10 in `scripts/check-architecture.sh` in a later, reviewed change. |
| 13 | A company's plan changes only in `src/billing/webhook.ts` (no other module writes `company_plans`). | The plan is what the server sells; nothing the model, a user or a widget sends may change it. Checkable with a search for `company_plans` in INSERT or UPDATE statements. |
| 14 | Every tool call passes `refuseIfOverPlan` in `guard.ts`, except the tools in `PLAN_EXEMPT_TOOLS`. | Like the scope check: a new tool can't skip the plan. Covered today by the shape of `guard.ts`; a test that registers a tool and checks it is counted would make it a rule. |

Rule 2 already covers step 20's narrow webhook lookup: `app.billing_lookup` is set with `set_config`, so only `src/db/client.ts` (`lookupBillingCompany`) can set it.

## Rules a search can't check

These stay true through review and the tests, not the script:

- Every tool call passes through `guard.ts` (scope, call limit, audit line, span). *Covered by the hardening tests.*
- Background work re-checks the user's membership and role before each consequential action. *Covered by the removal and demotion tests from steps 12 to 16.*
- Span attributes and log fields carry IDs and categories only, never arguments, results or personal data. *Covered by the logging tests.*

## Checking it

```bash
npm run check:architecture     # bash scripts/check-architecture.sh
```

It prints ✓ or ✗ per rule, with file and line for every violation. Exit code 1 means a rule is broken. Exit code 2 means the check couldn't run (a folder is missing or a search failed), so a broken check never passes silently. Its top comment lists what a text search can't catch.
