Live MCP URL: https://learn-mcp-step-13.saadat-mcp.workers.dev/mcp

# Step 13 notes: durable year-end sales reports with Cloudflare Workflows

**Tooling:** step 13 moved from Wrangler (`wrangler.jsonc`) to the Cloudflare CLI (`cf@1.1.0`), `cloudflare.config.ts`, and `@cloudflare/vite-plugin@2.0.3` (step 12 stays on Wrangler untouched).

[HANDOFF.md](HANDOFF.md) records what was built, the exact PowerShell deploy and testing steps, and the client prompts. [TENANCY.md](TENANCY.md) has the isolation record, including step 13's section and planted-bug checks.

## Databases and resources

| What | Name / ID | Notes |
|---|---|---|
| Worker | `learn-mcp-step-13` | built with Vite (`vite.config.ts`), configured in `cloudflare.config.ts`, deployed via `cf deploy` |
| Workflow | `learn-mcp-step-13-sales-report` → class `SalesReportWorkflow`, binding `SALES_REPORTS` | `limits: { steps: 300 }`; one instance per report run, keyed by `reportId` |
| Queues (from step 12) | `learn-mcp-step-13-order-imports` → `ORDER_IMPORTS`; `learn-mcp-step-13-order-imports-dlq` | step 13's own queue names so step 12's consumers are never touched |
| Durable Object (from step 11) | `exports.UserState` (SQLite storage) | accessed via `exports.UserState` under `cf`, replacing the old `USER_STATE` binding |
| D1 (sign-in, tenant registry) | `learn-mcp-step-13-auth` (`8016a3cc-d051-452b-947d-d63949dbebc4`) → `AUTH_DB` | migrations in `migrations/`, applied via `cf d1 migrations apply ... --dir migrations` |
| Shared business database | Neon `stockroom-shared-2`, branch `step-13` (`ep-long-surf-bi5lpt8x`); dev `step-13-dev` (`ep-ancient-dawn-bij3alx9`) | all 13 migrations applied; `mcp_connector` verified with `bypassrls=false` |
| Dedicated (enterprise) database | Neon `stockroom-enterprise`, branch `step-13` (`ep-patient-block-bib95szn`); dev `step-13-dev` (`ep-patient-mode-bi867cpu`) | all 13 migrations applied; `mcp_connector` verified with `bypassrls=false` |
| Hyperdrive | `learn-mcp-step-13` (`0e7774c5…`) → `HYPERDRIVE`; `learn-mcp-step-13-enterprise` (`ec6f9780…`) → `HYPERDRIVE_ENTERPRISE` | `mcp_connector`, `sslmode: verify-full` with Neon's CA (`3a148502…`), query caching disabled |
| KV (settings cache) | `13ac0f20d44b46f4874e0e5b22974695` → `CACHE` | keys `org:<orgId>:settings` only |

**New migration:** `0013_sales_reports.sql` creates `public.reports` (`PRIMARY KEY (org_id, report_id)`), CHECK constraints on `stage`, forced row-level security (`tenant_isolation`), column-level `UPDATE` grants on progress/result columns only, and revokes `TRUNCATE`. Applied to `step-13` and `step-13-dev` in both Neon projects.

## Durable execution in plain English

A year-end report has to scan every order for a calendar year, aggregate monthly and top-10 totals, and then wait — possibly hours or days — for a company admin to review and approve it before publishing. A normal Worker request would time out in seconds, and a plain queue consumer can't pause for a human decision across days. **Cloudflare Workflows** solves both:

- **`step.do(name, config, fn)`** saves each step's return value durably. If the Worker restarts, crashes, or redeploys midway, Workflows replays from the saved results and resumes at the first unfinished step instead of re-reading earlier pages. Step names are fixed or sequentially numbered (`read-orders-page-1`, `read-orders-page-2`, …), never built from timestamps or random data, so replay matches the same saved step every time.
- **Automatic retries:** every database step uses `DATABASE_STEP` (`retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }`, `timeout: "30 seconds"`). A transient Neon blip retries just that one step; if all retries fail, `record-failure` marks the report `failed` with fixed safe text (never leaking raw database error details).
- **`step.waitForEvent("wait-for-approval", { type: "report-approval", timeout: "7 days" })`** pauses the Workflow until `approve_report` sends the event. **While waiting, the instance consumes zero CPU and stays hibernated** — waiting a week costs nothing. If no admin approves within 7 days, `waitForEvent` throws and `expire-report` marks the run `expired`.

### Steps in `SalesReportWorkflow` (`src/reports/workflow.ts`)

| Step name | What it does | Why it is safe to run twice (idempotent) |
|---|---|---|
| `check-starter` | Re-checks starter membership in D1, locks row, moves `starting` → `reading` | `UPDATE_PROGRESS_SQL` sets `pages_read = 0, orders_read = 0` only from `starting`/`reading` |
| `read-orders-page-<n>` | Keyset-pages up to `PAGE_SIZE = 200` orders for the year, returns running page totals + next cursor | Read-only order scan; progress is `SET` to exact page/order counts, never incremented |
| `compute-totals` | Pure arithmetic (`computeReport`) over saved page totals: 12 months + top 10 products & customers | Deterministic pure function; result cached by Workflows |
| `save-report` | Resolves product/customer names, writes JSON `summary`, moves stage → `awaiting_approval` | `SAVE_REPORT_SQL` updates the one `(org_id, report_id)` row only from `starting`/`reading` |
| `wait-for-approval` | Pauses for `report-approval` event (up to 7 days, zero CPU) | Workflows caches the received event payload once delivered |
| `expire-report` | Runs only if `wait-for-approval` times out; marks `expired` | `SET_STAGE_SQL` only updates non-final stages; never resurrects a cancelled or published run |
| `publish-report` | Re-checks **both** starter membership and approver `admin` role in D1, then sets `published` | `PUBLISH_REPORT_SQL` updates only when `stage = 'awaiting_approval'`; second call sees final stage and stops |
| `record-failure` | Catch block when a step exhausts retries; sets `failed` with fixed user-facing text | `SET_STAGE_SQL` only updates non-final stages |

### Limits & pricing notes

- `cloudflare.config.ts` sets `limits: { steps: 300 }` on `SalesReportWorkflow` (`MAX_PAGES = 250` × `PAGE_SIZE = 200` = up to **50,000 orders/year**, plus 7 lifecycle steps and headroom).
- Each step returns only compact running totals (`PageTotals`), never raw order rows, keeping step state well inside Workflows' per-step storage limit.
- Workflows bills on active CPU time and step transitions, not wall-clock wait duration — a report waiting days at `step.waitForEvent` uses zero CPU.

## Tools added (`src/tools/sales-reports.ts`)

| Tool | Who | Annotations | Behaviour |
|---|---|---|---|
| `start_sales_report` | Any current member | `readOnly: false, destructive: false, idempotent: false` | Rejects future years, inserts `starting` row in Neon, creates Workflow instance (`id = reportId`), returns `reportId` immediately |
| `get_report_status` | Starter or company admin | `readOnly: true, destructive: false, idempotent: true` | Shows stage, progress, `finished`, `reason`, and `summary` once `awaiting_approval` or `published`; omits `reportId` for newest visible report |
| `approve_report` | Company admins only | `readOnly: false, destructive: false, idempotent: true` | Re-checks admin role in D1, sends `report-approval` event to the waiting Workflow; calling again on a published report is a no-op |
| `cancel_sales_report` | Starter or company admin | `readOnly: false, destructive: true, idempotent: true` | Marks non-final row `cancelled` in Neon first, then terminates the Workflow instance |

## Watching runs & testing retries

- **List live Workflow runs:** `npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report`
- **Inspect one run's steps & status:** `npx cf workflows instances get <reportId> --workflow-name learn-mcp-step-13-sales-report`
- **Retries in automated tests:** `test/sales-reports.test.ts` uses `introspectWorkflow(env.SALES_REPORTS)` from `cloudflare:test` with `disableRetryDelays()` + `mockStepError({ name: "read-orders-page-1" }, ..., 2)` to verify transient retries recover automatically, and an unbounded `mockStepError` to verify permanent failure records safe fixed text without leaking database internals.

## Tenant isolation & authority at run time

- **Tenant envelope on every run:** `{ orgId, userId, requestId }` travels in Workflow params (strict Zod schema — no role, no tier), and `reportId !== event.instanceId` is rejected with `NonRetryableError`.
- **Single Workflow boundary:** `test/for-tenant-only.test.ts` enforces that only `src/reports/runs.ts` may touch `env.SALES_REPORTS`, `.sendEvent()`, or `.terminate()`. Every lookup goes through `findReport()` (`forTenant()` + forced RLS + member/admin visibility) returning a branded `FoundReport` before any Workflow handle is opened.
- **Authority at run time:** every step re-checks starter membership in D1; `publishReport` also re-checks the approver's current `admin` role in D1 right before publishing. If an approver is demoted to `member` or removed between approval and publish (or the starter is removed), the report is marked `refused` and is never published.
- **Planted bugs** ([TENANCY.md](TENANCY.md)):
  - Bug 7 (removing same-company member filter in `seesAllRuns`): turned 1 test red in `test/sales-reports.test.ts` (Member 2 read Member 1's awaiting-approval report).
  - Bug 8 (bypassing `findReport` for a caller-supplied `reportId`): turned 1 test red in `test/sales-reports.test.ts` (Company C reached Company A's live Workflow status).
  - Bug 9 (skipping D1 approver re-check in `publishReport`): turned 2 tests red in `test/sales-reports.test.ts` (demoted and removed approvers both published instead of refusing).
- **Test suite:** `npm run typecheck` passes (Worker + widgets); `npm test` passes **48 files, 929 tests**.

## Deploy and what I saw

- **Deploy:** first step on the `cf` CLI. `npx cf auth login`, `npm run auth:migrate:remote`, then `npm run build` and `npx cf deploy --secrets-file ..\..\_command-center\step13.secrets` (secrets file outside the repo, deleted afterwards). `GET /mcp` without a token → **401**.
- **Users:** user 1 (my main account) in **Claude**, shared tier (Neon `stockroom-shared-2`, branch `step-13`); user 2 (my second account) in **ChatGPT**, enterprise tier (`stockroom-enterprise`, branch `step-13`, set with `tenant:set-tier` before its seed). Both seeded with `db:seed` + `embed`.
- **Run 1, start → awaiting approval** ([claude-start.png](claude-start.png), [chatgpt-start.png](chatgpt-start.png)): `start_sales_report` returned a report ID at once, and `get_report_status` reached **awaiting_approval** within seconds with the 2026 summary: **113 orders, 3,665 units, revenue 3,837,990.00, top product Emulsion paint white 4L, top customer Bilal Hardware Store**. Claude's report ID: `2aed6f23-9cd2-458d-8424-cdc88d51c871`.
- **Run 2, approve → published** ([claude.png](claude.png), [chatgpt.png](chatgpt.png)): `approve_report` sent the approval event to the waiting Workflow (ChatGPT asked for confirmation first), and `get_report_status` showed **published** with the same totals in both clients.
- Both companies show the same numbers because both were seeded with the same demo data; they are separate companies in separate Neon projects, and each run is visible only to the user who started it.
- **Small thing I noticed:** both clients said the report doesn't say which currency the revenue is in. Adding the company's currency (from `get_company_settings`) to the report would fix that.

## Reflection

- **What I learned:** A Cloudflare Workflow saves each step's result so a multi-page report survives crashes and redeploys without re-reading finished pages, and `step.waitForEvent` waits up to seven days for approval using zero CPU. Every run stays tied to the company and user who started it, and I still have to re-check in D1 right before publishing that the approver is an admin and the starter is a member.
- **What was hard, and how I got past it:** Moving from Wrangler to the `cf` CLI and `cloudflare.config.ts` changed how Durable Objects, D1 migrations and Workflow exports are wired (`exports.UserState` replaced the old `USER_STATE` binding), and in planted-bug testing bypassing `findReport()` let another company reach a live Workflow status. Enforcing that only `src/reports/runs.ts` touches `env.SALES_REPORTS` through a `FoundReport` row in Neon kept every run isolated.
- **What I will learn next on my own:** I will learn how to include the company's reporting currency from `get_company_settings` in the report output (which both Claude and ChatGPT noticed was missing) and add single sign-on from optional prompt 6.
