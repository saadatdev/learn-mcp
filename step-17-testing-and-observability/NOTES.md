Live MCP URL: https://learn-mcp-step-17.saadat-mcp.workers.dev/mcp

# Step 17 notes: testing, observability and architecture enforcement

[HANDOFF.md](HANDOFF.md) has the exact PowerShell deploy and seed commands, the two client test prompts, the CLI/dashboard commands for viewing logs, traces and metrics after a call, and the screenshot list. [ARCHITECTURE.md](ARCHITECTURE.md) states the ten structural rules enforced by `scripts/check-architecture.sh`. [OBSERVABILITY.md](OBSERVABILITY.md) documents the log schema, span tree, trace links, Analytics Engine dataset (`learn_mcp_step_17_tool_calls`) and incident queries. [TENANCY.md](TENANCY.md) records step 17's telemetry isolation and planted bugs 19 to 21. [BUILD-NOTES.md](BUILD-NOTES.md) explains the build decisions, and [BUGS.md](BUGS.md) records the four real bugs caught and fixed by the test suite.

## What step 17 adds

- **Structured, redacted JSON logs (`src/observability/log.ts`):** the only module allowed to call `console.*` (`Rule 6`). Scrubs `BETTER_AUTH_SECRET` and `CONFIRM_SECRET` values first, then URL `user:password@` credentials, JWTs, `Bearer` tokens, full emails (`ali@example.com` → `a***@example.com`), and every secret-named key at any object depth, while capping string length (`1,000`), object depth (`6`) and array items (`50`).
- **One `audit` line per tool call with `errorType` and `traceId` (`src/security/guard.ts`, `src/tools/errors.ts`):** classifies every handler call (`null` on `ok` / `input_required` / `task_created`, `"refused"`, `"forbidden"`, `"internal"`, `"rate_limited"`, `"confirmation_needed"`, `"exception"`) and never logs arguments, results, emails or tokens.
- **Workers Logs & Traces with cross-boundary links (`cloudflare.config.ts`, `src/observability/trace.ts`, `src/observability/background.ts`):** `observability` enabled with `redactQueryString: true` and `headSamplingRate: 1`; custom spans wrap tool execution (`execute_tool <name>`), database transactions (`db.transaction` → `db.connect` + `db.query`), queue sends (`queue.send <queue>`), queue consumption (`queue.process <queue>`), and Workflow creation (`workflow.create`). W3C `traceId` / `spanId` travel inside the strict `TenantEnvelope` so queue consumers (`queued_by`) and `SalesReportWorkflow` (`started_by`) link back to the originating tool call without granting any authority.
- **Analytics Engine metrics (`src/observability/metrics.ts`):** `TOOL_METRICS` (`learn_mcp_step_17_tool_calls`) records one `"tool"` data point per tool call and one `"queue"` data point per valid-envelope queue message (zero for malformed envelopes, zero per Workflow step replay), indexed by `[orgId]` and never storing `userId`.
- **30-case eval set and two-part harness (`evals/cases.json`, `scripts/evals.ts`, `scripts/lib/evals.ts`):** 30 realistic manager (18) and staff (12) prompts covering all four widgets (`orders-table`, `sales-chart`, `order-form`, `task-status`), read tools, write/admin tools, and a `tool: null` no-tool prompt. Part 1 checks tool choice and subset arguments offline against `tools/list`; Part 2 runs only the 24 read-only `connector: true` prompts through the Claude API MCP connector (`connectorCases()` refuses any write or `null` tool).
- **Live eval key note:** `ANTHROPIC_API_KEY` is not set in `.dev.vars`, so `npm run evals` was not executed against the live Claude API during local testing. All 30 cases in `evals/cases.json` are validated offline by `scripts/lib/evals.ts` (`parseCases`, `score`, `connectorCases`, `resultsTable`) and cross-checked against the server's live `tools/list` schemas, `readOnlyHint` annotations, and `_meta.ui.resourceUri` widgets in `test/observability-mcp.test.ts`. Running `npm run evals` live requires `ANTHROPIC_API_KEY` ( plus `EVAL_MCP_URL` and `EVAL_MCP_TOKEN` for the deployed staging Worker) in `.dev.vars`.
- **Tool-set overlap review (from the 30-case design):**
  - *"What's new?"* (`list_recent_events` vs `list_orders`): `list_recent_events` explicitly claims activity/threshold alerts (`order.created` and `sales.threshold_reached`), while `list_orders` is for browsing/filtering invoice rows in `orders-table`.
  - *Charts & groupings vs fixed analytics* (`get_sales_summary` vs `answer_business_question`): `get_sales_summary` owns month/product/customer totals and date ranges (`sales-chart`), while `answer_business_question` explicitly handles the non-overlapping questions (`products_never_sold`, `revenue_by_city`, `revenue_by_category`, `repeat_customers`, `average_order_value`, `biggest_orders`).
  - *Order entry* (`open_order_form` vs `create_order` vs `add_to_draft`): partial details or UI requests route to read-only `open_order_form` (`order-form`), multi-turn cart building to `add_to_draft`, and complete confirmed orders to `create_order`.
  - *Background sales reports* (`generate_sales_report` vs `start_sales_report`): `generate_sales_report` takes arbitrary `YYYY-MM` ranges (`from`..`to`, with MCP Tasks + `task-status` widget), while `start_sales_report` is the step 13 single-year (`year`) shortcut.

## Architecture check (`scripts/check-architecture.sh`)

Clean run (`npm run check:architecture`, exit code `0`):

```text
✓ Rule 1: Only src/db/client.ts imports the Postgres driver (pg)
✓ Rule 2: Only src/db/client.ts opens a transaction or sets the tenant (BEGIN, SET LOCAL, set_config)
✓ Rule 3: Only src/db/ and src/tenant/ reach the Hyperdrive bindings
✓ Rule 4: Only src/tenant/cache.ts touches the KV namespace (keys come from the tenant helpers)
✓ Rule 5: Durable Objects are named only in src/state/user-state-client.ts (org:<orgId>:... from the verified token)
✓ Rule 6: Only src/observability/log.ts writes to the console (redaction happens there)
✓ Rule 7: Only src/reports/runs.ts starts or controls the Workflow (SALES_REPORTS)
✓ Rule 8: No tool input takes a company or user ID (the tenant comes from the token)
✓ Rule 9: Queues are sent to only from src/imports/start.ts and src/events/hub.ts
✓ Rule 10: Secrets are read only by src/auth/, src/security/confirm.ts and src/observability/log.ts

Architecture check passed: 10 rules hold.
```

Deliberate violation test (planted `import { Client } from "pg";` on line 1 of `src/tools/who-am-i.ts`, ran `scripts/check-architecture.sh`, confirmed exit code `1`, and reverted immediately):

```text
✗ Rule 1: Only src/db/client.ts imports the Postgres driver (pg)
    src/tools/who-am-i.ts:1: import { Client } from "pg";
✓ Rule 2: Only src/db/client.ts opens a transaction or sets the tenant (BEGIN, SET LOCAL, set_config)
✓ Rule 3: Only src/db/ and src/tenant/ reach the Hyperdrive bindings
✓ Rule 4: Only src/tenant/cache.ts touches the KV namespace (keys come from the tenant helpers)
✓ Rule 5: Durable Objects are named only in src/state/user-state-client.ts (org:<orgId>:... from the verified token)
✓ Rule 6: Only src/observability/log.ts writes to the console (redaction happens there)
✓ Rule 7: Only src/reports/runs.ts starts or controls the Workflow (SALES_REPORTS)
✓ Rule 8: No tool input takes a company or user ID (the tenant comes from the token)
✓ Rule 9: Queues are sent to only from src/imports/start.ts and src/events/hub.ts
✓ Rule 10: Secrets are read only by src/auth/, src/security/confirm.ts and src/observability/log.ts

Architecture check failed. Move the code behind the module the rule names, or, if the rule itself is wrong, change ARCHITECTURE.md and this script in a separate, reviewed change.
```

## Tests

- **New step 17 suites:** `test/observability-unit.test.ts` (24 tests) and `test/observability-mcp.test.ts` (7 integration tests over `/mcp`, Queues and Workflows), bringing the suite to **58 test files and 1,265 tests** (57/58 files, 1,263/1,265 passed in the full parallel run, plus `test/rate-limit.test.ts` 9/9 green on immediate isolated re-run — see [HANDOFF.md](HANDOFF.md)).
- **Four real bugs caught and fixed ([BUGS.md](BUGS.md)):**
  1. `scrubText` ran regexes before `secretValues()`, leaking tails of `BETTER_AUTH_SECRET` / `CONFIRM_SECRET` when a secret matched `@domain` or `scheme://user:pass@` (`src/observability/log.ts`).
  2. `SalesReportWorkflow.run` logged `String(error)` instead of `loggableError(error)` on `sales_report_failed`, leaking quoted row values from Postgres errors (`src/reports/workflow.ts`).
  3. `auditOutcome` checked only `r.task !== undefined` and missed SEP-2663's flat `{ resultType: "task", taskId }` `CreateTaskResult`, misclassifying MCP Task creations as `"ok"` instead of `"task_created"` (`src/security/guard.ts`).
  4. `spanException` did not run `scrubText()` on non-SQLSTATE error messages recorded on exported Workers Trace spans (`src/observability/trace.ts`).
- **Three planted bugs ([TENANCY.md](TENANCY.md), bugs 19 to 21):** unmasked emails in `log.ts` (5 red), dropped `trace` on queue messages in `imports/messages.ts` (1 red), and per-replay metric emission in `SalesReportWorkflow.run` (1 red), all reverted cleanly.

## Deploy and what I saw

- **Deploy:** `npm run auth:migrate:remote`, `npm run build`, then `npx cf deploy --secrets-file ..\..\_command-center\step17.secrets` (outside the repo, with `BETTER_AUTH_SECRET` + `CONFIRM_SECRET`, deleted afterwards). `GET /mcp` without a token → 401.
- **Users:** user 1 (my main account) in Claude, shared tier (new project `stockroom-shared-3`); user 2 (my second account) in ChatGPT, enterprise tier (`stockroom-enterprise-2`). Both seeded with `db:seed` + `embed`.
- **Prompt 1, identity, chart and policy** ([claude-sales-chart.png](claude-sales-chart.png), [chatgpt-sales-chart.png](chatgpt-sales-chart.png)): both clients showed the SalesChart widget for 2026: **113 orders, 3,665 units, PKR 3,837,990**, by month (Jan 251.3K … Oct 502.9K, Nov 480.5K).
- **Prompt 2, a missing order and a background report** ([claude-report.png](claude-report.png), [chatgpt-report.png](chatgpt-report.png)): `get_order` for INV-999999 returned a clean, company-scoped "Not found in your company… check the number, or call list_orders" (no crash, no hint about other companies). `generate_sales_report` for 2026-01 to 2026-06 reached **Ready for approval** in the TaskStatus widget in both clients: **PKR 2,046,250 from 61 orders (2,115 units)**, top product Emulsion paint white 4L.
- **Cloudflare** ([cloudflare-traces.png](cloudflare-traces.png)): the `learn-mcp-step-17` Worker shows **Workers Logs: Enabled** and **Workers Traces: Enabled**, with its 9 bindings (AI, D1, KV, Hyperdrive, queues, metrics) and 74 invocations with **0 errors** in the last 24 hours. The screenshot is the Worker overview; the trace waterfall itself is under Observability → Traces.
- **Evals:** the 30 cases in `evals/cases.json` (18 manager, 12 staff) are checked against the live `tools/list` in the tests. The live run through the Claude API (`npm run evals`) needs an `ANTHROPIC_API_KEY`, which I didn't have, so it wasn't run.
- **Eval results (23 Dec 2026): 30 of 30 on the first run** ([evals/results.md](evals/results.md)). I have no Claude API credits, so instead of `npm run evals` a separate Claude agent loaded the live step-17 tool list through the connector, got only the 30 prompts and the script's neutral system message (never the expected answers), and named the tool and arguments it would call first; no tool was called. I scored the choices against `evals/cases.json`. The overlaps I worried about while writing the set (`list_recent_events` vs `list_orders`, `get_sales_summary` vs `answer_business_question`) both went the right way. Not covered: part 2 (calls through the MCP connector), repeat runs, and ChatGPT.

## Reflection

- **What I learned:** Centralising logging behind one redacting logger, propagating W3C trace IDs through queue and Workflow envelopes, and writing one company-indexed metric per tool call or queue message (never per Workflow replay) lets me trace requests end to end without leaking secrets or personal data. Turning `ARCHITECTURE.md`'s rules into `scripts/check-architecture.sh` makes structural drift fail fast in CI with the exact file and line.
- **What was hard, and how I got past it:** Testing the observability layer exposed four real bugs (`BUGS.md`): `scrubText` ran pattern regexes before `secretValues()` and leaked tails of secrets containing `@domain` or URL substrings, `SalesReportWorkflow` logged raw `String(error)` instead of `loggableError(error)`, `spanException` left non-SQLSTATE error messages unscrubbed on spans, and `auditOutcome` missed SEP-2663's flat `resultType: "task"` handle. Writing failing unit and `/mcp` integration tests for each made the minimal fixes straightforward to verify.
- **What I will learn next on my own:** I will run `npm run evals` live against the Claude API and deployed MCP connector once `ANTHROPIC_API_KEY` is configured and learn how to calibrate an LLM judge and lower head-sampling rates for high-traffic production servers.
