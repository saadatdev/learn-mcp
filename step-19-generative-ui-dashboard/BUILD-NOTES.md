# Step 19 build notes (for the tester)

The build phase of step 19, the intent-driven generative dashboard, is done. These notes say what was built, what it must enforce, the edge cases worth testing, what is left for you, and the exact commands. Nothing has been committed, pushed or deployed.

## Setup that already exists

| Resource | Name | ID / detail |
| --- | --- | --- |
| Worker (not deployed yet) | `learn-mcp-step-19` | https://learn-mcp-step-19.saadat-mcp.workers.dev/mcp once deployed |
| D1 (sign-in) | `learn-mcp-step-19-auth` | `2774014a-616e-47ed-99a9-4620f9ac9002`, migrations 0001 and 0002 applied **local and remote** |
| KV (settings cache) | `learn-mcp-step-19-cache` | `149aae43810e4a75972d04d0821dfc24` |
| Queues | `learn-mcp-step-19-order-imports` (+ `-dlq`), `learn-mcp-step-19-events` (+ `-dlq`) | created |
| Hyperdrive (shared) | `learn-mcp-step-19` | `a55f85e4c99d4326882feb94a607b582`: verify-full, CA `3a148502-…`, caching off, user `mcp_connector`, branch `step-19` |
| Hyperdrive (enterprise) | `learn-mcp-step-19-enterprise` | `7820b51ff08b4ec590bc7dd72be86e31`: same settings, enterprise `step-19` |
| Neon shared | `stockroom-shared-3` | branches `step-19`, `step-19-dev` (copies of step 18): 15 migrations, nothing new to apply |
| Neon enterprise | `stockroom-enterprise-3` (new, was empty) | branches `step-19`, `step-19-dev`: all 15 migrations applied (pgvector included) |
| `mcp_connector` | all four branches | password set from `.env.neon`; checked: logs in, no BYPASSRLS, not superuser, no CREATEROLE |
| Workflow, Durable Objects, metrics dataset | `learn-mcp-step-19-sales-report`, `UserState`, `EventHub`, `learn_mcp_step_19_tool_calls` | created by the first deploy / first write |

**One environment.** Step 18's staging column is gone: `environments.ts` has only `production`, `environmentFor("staging")` throws, and `release`, `smoke` and `evals` point at production. `package.json` scripts are now `deploy`, `build:production`, `versions:upload`, `auth:migrate:local|remote` (no `:staging`/`:production` variants).

`.dev.vars` (BETTER_AUTH_SECRET, CONFIRM_SECRET, BETTER_AUTH_URL) and `.env.neon` (test pair B) were used as they were, never printed or changed. `.dev.vars` has no `ANTHROPIC_API_KEY`, `EVAL_MCP_URL`, `EVAL_MCP_TOKEN` or `SMOKE_MCP_TOKEN` yet: the evals and the signed-in smoke checks need them.

## What was built

### The tool: `show_dashboard` (`src/tools/show-dashboard.ts`)

Read-only (`readOnlyHint: true`, idempotent, closed world), scope `stockroom:read`, in `UNTRUSTED_TEXT_TOOLS`, opens the `dashboard` widget. Input (`dashboardInputSchema`, `src/contracts/dashboard.ts`):

- `period`: `this_month | last_month | this_quarter | last_quarter | this_year | last_year | last_30_days | last_90_days | all_time` (default `this_year`), **or** `from` + `to` (both required, YYYY-MM-DD; they override `period`).
- `compareTo`: `previous_period` (default) | `same_period_last_year` | `none`.
- `title` (optional, ≤80, plain text) and `panels`: 1 to 6 of `kpis`, `chart`, `table`, `report`, `draft`, `imports`, `order_form` (a discriminated union of strict objects). `kpis`, `report`, `draft`, `imports`, `order_form` at most once each.

The handler resolves the period (`src/dashboard/period.ts`), checks whether the company has any sales, builds each panel in order (`src/dashboard/panels.ts`) and returns `dashboardOutputSchema`: `{ title, period, comparison, compareTo, companyHasSalesData, layout (the input echoed with defaults), panels[] }`, plus a text summary (`describeDashboard`, `src/contracts/dashboard-text.ts`).

Every panel result has `{ type, index, title, status: ok|empty|not_allowed|unavailable, message, data }`; only `ok` carries data.

### Files

| File | What it does |
| --- | --- |
| `src/contracts/dashboard.ts` | Pure Zod: the panel library, input and output schemas, limits (`MAX_PANELS 6`, `MAX_CHART_ROWS 24`, `MAX_TABLE_ROWS 20`), `WIDGET_PERIODS` (the six period buttons) |
| `src/contracts/dashboard-text.ts` | Pure: the text answer, and `describeChangedView` (what the widget tells the model after a period change) |
| `src/dashboard/period.ts` | Pure: `resolvePeriod`, `comparisonPeriod`, `labelFor`, `PeriodError` (UTC throughout) |
| `src/dashboard/panels.ts` | One builder per panel type, each reusing the single-purpose tools' helpers; per-panel access rules; error isolation |
| `src/tools/show-dashboard.ts` | The tool: handler (`showDashboardHandler(tenant, today?)`, `today` injectable for tests) and registration |
| `widgets/dashboard.tsx` | The dashboard screen: draws panels from the library, period buttons, `updateModelContext` |
| `widgets/library/` | The widget library (README prompt 3): `Panel`, `KpiCards`, `BarChart`, `DataTable`, `OrderForm` (+ `tellModelSaved`), `ReportSummary`, and a README of their props |
| `widgets/shared/chart.ts`, `format.ts` | New pure helpers: `scaleBars`, `percent`, `change`, `cell` (`bars`, `describeChart`, `money`, … unchanged) |
| `widgets/shared/styles.css` | Dashboard grid, panels, KPI cards, `.sr-only` |
| `src/skills/monthly-sales-review/` | Skill 1.1.0: step 3 now calls `show_dashboard` once; new `references/dashboard-layouts.md` |
| `DASHBOARD.md` | The design (README prompt 2): brief, flow, panel library, **ten intents mapped to tools, skills and screens**, the rules |

Changed: `order-form.tsx`, `sales-chart.tsx` and `task-status.tsx` now use the library (they look and behave as before); `list_orders` and `get_sales_summary` descriptions point to `show_dashboard` for combined views; `show_dashboard`'s description points back to them for one view on its own; `scripts/build-widgets.ts` builds `dashboard` and scans `widgets/library/` for raw-HTML sinks; `src/server.ts` registers the tool (version `0.19.0`).

## Rules it must enforce (what to prove)

1. **Approved parts only.** Unknown panel types, unknown fields (strict objects), titles with `<`, `>` or control characters, 0 or 7+ panels, and duplicate single panels are all refused by Zod (input validation error, no handler run).
2. **No company or user in the input.** `{ orgId: … }` or any other extra key is refused. Each panel reads only the caller's company: `kpis`, `chart`, `table` via `forTenant`; `draft` from the caller's own `org:<orgId>:user:<userId>` Durable Object; `report` via `findReport` (own reports; admin sees all in the company); `imports` via `importStatus` (own newest import).
3. **Per-panel permission, on the server.**
   - `imports`: role `admin` only (role re-read from D1 per request); a member gets `not_allowed`, `data: null`.
   - `order_form`: needs `stockroom:write` in the token **and** `orderWriterRole` (checked now); otherwise `not_allowed`, `data: null`. Submitting the form calls `create_order`, which checks both again.
   - The tool itself needs only `stockroom:read`; a read-only token still gets every other panel.
4. **Totals on the server.** KPI `value`, `previous`, `change` ((value−previous)/previous, `null` without a comparison or when previous is 0); chart rows are one number per bar; table `share` is row revenue / period revenue (3 decimals). Table columns are fixed per source; `top_customers` shows the name label only, never an email.
5. **Isolation of failures.** A panel that throws becomes `unavailable` with `message: "This panel couldn't be loaded (reference xxxxxxxx). Try again."` and logs `dashboard_panel_error` with the same reference; the other panels still return.
6. **Text is text.** Widget and library sources contain no raw-HTML sink (the build refuses; `hardening.test.ts` now also scans the dashboard and library files).
7. **The model hears period changes.** The widget calls `show_dashboard` with the same `layout`, `title` and `compareTo` and a new `period`, then `updateModelContext` with `describeChangedView` (failures of that call are ignored on purpose).

## Edge cases (checked by hand in a throwaway run, not yet as tests)

I ran every panel type for a seeded shared and a seeded enterprise company, and the refusals below, then deleted the script. Seen:

- `all_time` has no comparison (`comparison: null`, all `change: null`).
- `last_year` with `same_period_last_year` on the demo data: previous is 0, so `change` is `null` (no division by zero).
- Custom whole months compare with whole months: `2025-01-01..2025-03-31` is labelled **Q1 2025** and compared with **Q4 2024** (fixed during the build; it used to compare with 2024-10-03..2024-12-31). Other custom ranges compare with the same number of days before.
- `previous_period` for presets: `last_month` on 2026-12-12 → November vs October (whole months); `this_month` on the 31st compares with the whole of the shorter month; `this_quarter`/`this_year` "so far" compare to the same day.
- A comparison that would start before 2000-01-01 is dropped (`comparison: null`).
- `from` without `to` → recoverable error ("Give both from and to …"); a future `from` → "… is in the future"; `from` after `to` → error. These are tool errors (`isError: true`), not input validation errors.
- A ranking chart with `metric: "units"` is the top N **by revenue**, shown largest first **by units** (fixed during the build; the description says so).
- A `customer` or `product` filter on a `top_products`/`top_customers` table → that panel `unavailable` ("filters only apply to the orders table"), the rest fine.
- A company with no orders: `companyHasSalesData: false`, sales panels `empty`, text says the sales tables are empty.
- Empty draft / no imports / no reports → `empty` with a message saying what to do.
- `order_form` with no customers or products → `empty`.

**Not exercised by me:** a member calling `imports`, a read-only token or a member without an order-writing role calling `order_form`, a removed user mid-call, the cross-tenant suite for `show_dashboard`, an enterprise company's `draft`/`report`, a widget period change in a real host, and the order form inside the dashboard in a real host.

## Things to know

- **Panels run one after another**, each in its own `forTenant` transaction (plus one for "has any sales"), so a 6-panel dashboard makes about 7 round trips through Hyperdrive. Fine for the demo data; watch latency.
- **`active_customers`** counts customers with at least one order in the period.
- **`report` panel** shows the newest report the caller can see; to start one, the model uses `generate_sales_report`. `finished` is true for `published`, `refused`, `expired`, `cancelled`, `failed`.
- **The order form in the dashboard** has no prefill (use `open_order_form` for that) and resets when the user changes the period.
- **The `title` round-trips**: the widget sends the dashboard's title back on a period change, so the default title ("Sales dashboard") or the model's title stays.
- **The skill test rule**: `test/skills.test.ts` requires every `` `snake_case` `` in the shared skill's files to be a read-only tool, so panel and period values in the skill are written in quotes, not code spans.
- **`TENANCY.md`** still describes step 18's two environments in its step 18 sections; I left it alone (its step 19 sections are yours).
- **`test/ci-workflow.test.ts` was deleted** from step 19: it read `.github/workflows/step-18-tests.yml`. Recreate it with step 19's workflow (template: `step-18-deploy-and-test/test/ci-workflow.test.ts`).

### Existing tests I changed (expectations the new code changes)

- `test/tool-list.test.ts`: `show_dashboard` in the tool list, its read-only annotations, and minimal arguments `{ panels: [{ type: "kpis" }] }`.
- `test/widgets.test.ts`: `dashboard → show_dashboard` in `TOOL_FOR`.
- `test/widget-pages.test.ts`: five widget pages.
- `test/scopes.test.ts`, `test/security-unit.test.ts`, `test/hardening.test.ts`: 32 → 33 tools.
- `test/hardening.test.ts`: the raw-HTML check also scans `widgets/dashboard.tsx` and `widgets/library/*.tsx` (the order form's code moved there).
- `test/skills.test.ts`: the skill now has `references/dashboard-layouts.md`.
- `test/events-unit.test.ts`: the own-host case is `LEARN-MCP-STEP-19` (it still said 18).
- From the environment change (earlier in the build): `test/environments.test.ts` rewritten for one environment; `test/environment-queues.test.ts` uses literal step 18 queue names; `test/smoke.test.ts`, `test/database-setup.ts`, `test/neon-env.ts`, `test/cimd-fetch.test.ts` renamed to step 19.

## Left for you

- **README prompt 5:** the eval script of 20 dashboard prompts (start from the ten intents in `DASHBOARD.md`; `scripts/evals.ts` and `evals/` are step 17's harness), and the manual runs in Claude and ChatGPT.
- **The step's new tests:** `show_dashboard` (every panel type, both tiers), `period.ts` and `dashboard-text.ts` unit tests, the per-panel permissions (member + `imports`, read-only token or member + `order_form`, removed user), cross-tenant tests in `test/tenancy/`, widget data passing `dashboardOutputSchema`, and the library helpers (`scaleBars`, `cell`, `change`, `percent`).
- **The isolation and planted-bug record**, and the HANDOFF / NOTES / TENANCY sections for these tests.
- **The CI workflow** (and recreating `test/ci-workflow.test.ts`).
- **TEST-PLAN.md rows** for the dashboard in each host.
- **Deploy and secrets, by hand:** the first deploy, `BETTER_AUTH_SECRET` and `CONFIRM_SECRET` on the Worker (`npx cf workers secrets update <NAME> --worker learn-mcp-step-19`, in your own terminal), then `npm run smoke`.
- **README prompt 6:** the reflection in NOTES.md (the learner's).

## Commands

Run from `step-19-generative-ui-dashboard/`.

```powershell
npm install
npm run typecheck            # builds skills + widgets, cf workers types, tsc, tsc -p widgets
npm run check:architecture   # 10 rules
npm test                     # full suite against .env.neon's TEST pair (about 9 minutes)
npx vitest run test/tool-list.test.ts test/widgets.test.ts   # a subset
npm run dev                  # local Worker on the step-19-dev branches
# deploy (by hand, when ready):
npm run deploy
npm run smoke
npm run evals -- --min-pass-rate 0.9   # needs ANTHROPIC_API_KEY, EVAL_MCP_URL, EVAL_MCP_TOKEN in .dev.vars
```

## Results at the end of the build

Run on 2026-12-13 against `.env.neon`'s test pair B, after the last code change:

- `npm run typecheck`: exit 0 (skills and widgets built, Worker and widgets typecheck clean). The widget pages are 886 to 913 KB each (about 220 KB gzipped); the dashboard's is 913 KB.
- `npm run check:architecture`: all 10 rules hold.
- `npm test`: **60 files, 1278 tests, all passed** (about 6 minutes). No new tests for step 19 yet: these are the copied suite with the expectation updates listed above.
