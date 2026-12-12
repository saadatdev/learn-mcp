# Step 17 build notes (for the tester)

This is step 17's build phase: the code for README prompts 1, 4 (harness only), 5 and 6. Left for you (section 6): the step's **new** tests (prompt 3), the 30 eval cases and the manual pass (prompt 4), the decisions on ARCHITECTURE.md's rules and the NOTES entry (prompt 6), the CI workflow and the deploy (prompt 7), and the HANDOFF, NOTES and TENANCY sections.

Nothing here is committed, pushed or deployed.

## 1. Setup already done

| What | Name | ID |
| --- | --- | --- |
| Worker (on deploy) | `learn-mcp-step-17` (server version 0.17.0) | `compatibilityDate` 2026-12-12 |
| D1 (auth), migrations applied local and remote | `learn-mcp-step-17-auth` | `fc1ee71a-cf46-4e5c-877a-8c20bd6268bb` |
| KV (settings cache) | `learn-mcp-step-17-cache` | `6a187017bb314858adc24796ee4463fb` |
| Hyperdrive, shared (verify-full, CA `3a148502-…`, caching off) | `learn-mcp-step-17` → `stockroom-shared-3` / `step-17` | `4db2adaa99234bd5849e7aa68eab3240` |
| Hyperdrive, enterprise (same settings) | `learn-mcp-step-17-enterprise` → `stockroom-enterprise-2` / `step-17` | `18ec69ec9f814a64bf2ce410cc9dbb31` |
| Queues | `learn-mcp-step-17-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq` | |
| Workflow, Durable Objects (`UserState`, `EventHub`) | `learn-mcp-step-17-sales-report` | created on first deploy |
| **New:** Analytics Engine dataset (binding `TOOL_METRICS`) | `learn_mcp_step_17_tool_calls` (underscores, so SQL needs no quotes) | created on its first write after deploy |
| **New:** Workers Logs and traces | `observability` in `cloudflare.config.ts`: logs and traces on, sampling 1, invocation logs on, query strings redacted | on deploy |
| Neon | `stockroom-shared-3` (new, was empty): all 15 migrations (pgvector included) applied to `step-17` and `step-17-dev`. `stockroom-enterprise-2` `step-17` / `step-17-dev`: already had all 15. `mcp_connector` passwords set on all 4 branches from `.env.neon` (no BYPASSRLS, no superuser, no createrole) | |

`.dev.vars` and `.env.neon` were used as they were: not read, printed or changed. No new migration in this step.

**By hand, before deploying** (I can't set secrets): run `npx cf workers secrets update BETTER_AUTH_SECRET` and `npx cf workers secrets update CONFIRM_SECRET` in your own terminal, pasting each value at the prompt. For `npm run evals`, add `ANTHROPIC_API_KEY` (or run `ant auth login`), `EVAL_MCP_URL` and `EVAL_MCP_TOKEN` to `.dev.vars` (placeholders are in `.dev.vars.example`).

## 2. What was built

### New files

| File | What it does |
| --- | --- |
| `src/observability/log.ts` | The **only** module that calls `console.*`. `log.info/warn/error({ event, ...fields })` writes one JSON line through `redact()`. Exports `scrubText`, `redact` and `logLine` (pure, for tests). |
| `src/observability/trace.ts` | Custom spans through `cloudflare:workers` `tracing`. `inSpan(name, attrs, work)`, `recordCaughtError`, `annotateActiveSpan`, `currentTraceContext()` (undefined when untraced or the trace ID is all zeros), `linkToOrigin(origin, reason, span?)`, `tenantAttributes(tenant)`, and `TRACE_ID`/`SPAN_ID` regexes. Every function is a no-op without tracing and can never throw into a tool call. |
| `src/observability/metrics.ts` | `dataPoint(point)` (pure) and `recordMetric(point)`: one Analytics Engine point per tool call and queue message. blobs `[kind, name, outcome, errorType ?? "", tier ?? ""]`, doubles `[ms, 1]`, index `[orgId]`. Best effort: it never throws, and does nothing without the binding. |
| `src/observability/background.ts` | `envelopeOf(body)` (the strict envelope or undefined) and `inQueueMessageSpan(queue, message, work)`: one `queue.process <queue>` span per message, labelled with the envelope's IDs, linked to `envelope.trace`, plus a `queue` metric with `work`'s returned outcome (`"exception"` on a throw, which is rethrown). |
| `scripts/lib/evals.ts` | The pure part of the eval harness: `evalCaseSchema`/`parseCases` (strict; duplicate IDs fail), `widgetName(uri)`, `toServerTools(tools/list)`, `matches` (deep subset match, strings ignore case and surrounding spaces), `score`, `connectorCases` (only `connector: true` cases whose expected tools are all `readOnlyHint`), `readOnlyAllowlist`, `resultsTable`. |
| `scripts/evals.ts` | `npm run evals [-- --choice-only | --connector-only | --cases <file> | --limit <n>]`. It reads tools/list from `EVAL_MCP_URL` (2026-07-28 headers and `_meta`, all pages). Part 1 is choice-only: plain tool definitions, `claude-opus-5-5`, `tool_choice` auto, the first `tool_use` block read and nothing run. Part 2 uses the MCP connector (`mcp-client-2025-11-20`): an `mcp_toolset` with `default_config: {enabled:false}` and only read-only tools re-enabled, the first `mcp_tool_use` block read, and an `is_error` result fails the case. Each part writes `evals/results/api-{choice,connector}-<timestamp>.md`. Exit code 1 if any case fails. https URLs only. The token is never printed. |
| `evals/cases.example.json` | Three illustrative cases showing the format (tool, list of tools, `null`, args, widget, `connector`). **Not** the eval set. |
| `scripts/check-architecture.sh` | Ten grep rules over `src/` (generated files and comment lines skipped). Prints ✓/✗ per rule with file:line. Exit 0 = pass, 1 = rule broken, 2 = a folder is missing or a search failed. Its top comment lists what it can't catch. `npm run check:architecture`. |
| `ARCHITECTURE.md` | The module map and the ten rules, each marked **Decision: proposed** for the learner to decide (prompt 6), plus three rules a search can't check. |
| `OBSERVABILITY.md` | Where to look: log events, span tree and attributes, trace links, the metrics columns and two Analytics Engine SQL queries, a "when something breaks" runbook, and the `cf` commands. |

### Changed files

- **All 43 `console.X(JSON.stringify({...}))` calls in 22 files** are now `log.info/warn/error({...})`. The fields are unchanged. `security/confirm.ts`'s `console.info` became `log.info`, which goes to `console.log` (info level in Workers Logs).
- `src/security/guard.ts`: the audit line is the **tool-call log**. It adds `errorType` (`refused | forbidden | internal | rate_limited | confirmation_needed | exception | null`, from `auditErrorType(outcome, result)`) and `traceId` (string or null). The handler runs in an `execute_tool <tool>` span (`gen_ai.operation.name`, `gen_ai.tool.name`, `stockroom.scope`, tenant attributes). `stockroom.outcome` and `error.type` are set on it, and its status is error unless errorType is null or `confirmation_needed`. Every call also writes a `tool` metric.
- `src/tools/errors.ts`: `toolError(text, type = "refused")` tags results with a **non-enumerable** `Symbol.for("stockroom.errorType")`, so clients and `toEqual` never see it. `withErrorType`, `errorTypeOf`. `withToolErrors` logs `tool_error` through `log.error` and records the error on the span (`stockroom.error_reference`), and its result is typed `internal`. `admin-only.ts` and `list-company-members.ts` refusals are `forbidden`.
- `src/db/client.ts`: `forTenant` runs in a `db.transaction` span (`db.system.name`, mode, `stockroom.database`, tenant attributes, then `db.statements` and `db.transaction.outcome`), with `db.connect` and one `db.query` per statement through its `query` and `catalog` helpers (`db.operation.name` from the new exported `operationOf(sql)`, and `db.response.returned_rows`). BEGIN, SET LOCAL and set_config aren't spanned. No SQL text or parameters go on spans.
- `src/tenant/keys.ts`: `TenantEnvelope` has an optional `trace: {traceId, spanId}`, and the schema stays **strict**: hex regexes, and any extra key still fails. `envelopeFor()` adds `trace` only when the request is traced (so tests see the old shape). `tenantFromEnvelope()` strips it before resolving.
- `src/imports/start.ts`: `queue.send <queue>` span around `sendBatch`. `src/imports/consumer.ts` and `src/events/consumer.ts`: each message runs in `inQueueMessageSpan`, the retry path calls `recordCaughtError`, and ack/retry behaviour is unchanged.
- `src/events/hub.ts`: each relay send is a `queue.send` span, and the message's envelope carries `trace`.
- `src/reports/runs.ts`: `workflowSpan(op, reportId, work)` around `create` (the envelope inside the params carries the create span's trace), `send_event` (confirmation and approval) and `terminate`. `src/reports/workflow.ts`: `run()` labels its span with the run's IDs and links to `params.envelope.trace`.
- `src/index.ts`: the root span gets `http.route` (`/mcp`, `/api/auth/*`, `auth page` or `other`, never the URL) and, in the MCP factory, the tenant attributes.
- `cloudflare.config.ts`: `observability` (above) and the `TOOL_METRICS` binding. `package.json`: `evals` and `check:architecture` scripts, plus `@anthropic-ai/sdk` 1.20.0 (pinned devDependency). `.dev.vars.example`: three eval placeholders.
- `test/hardening.test.ts:141`: the exact audit-keys list now includes `errorType` and `traceId`. This is the only test change.

## 3. Rules to prove, with edge cases

### 3.1 Logs (prompt 5)
- **One audit line per tool call that reaches the handler**, with exactly the keys `at, clientId, errorType, event, ms, orgId, outcome, requestId, scope, tool, traceId, userId`. Expected `errorType` per case: `ok` → `null`; a domain refusal (`toolError`) → `refused`; an admin-only tool called by a member → `forbidden`; an unexpected throw caught by `withToolErrors` → `internal` (with a `tool_error` line and a reference); the call limit → `rate_limited`; a confirmation prompt (two-call or `input_required`) → `confirmation_needed`; a throw that escapes the handler → `exception`. `traceId` is `null` in tests (no tracing).
- **No audit line** for calls refused before the handler: invalid input (SDK validation), an unknown tool, a scope 403. This is by design (documented in guard.ts and OBSERVABILITY.md).
- **Redaction**, testable with `logLine()`/`redact()`/`scrubText()` and no console spying:
  - Keys matching `password`, `passwd`, `passphrase`, `pass`, `secret`, `token`, `authorization`/`authorisation`, `cookie`, `api_key`/`apiKey`/`api-key`, `connection_string`, `credential`, `signature` and `requestState` become `"[redacted]"` at any depth, case-insensitive. **`passed` and `bypass` are NOT redacted** (deliberately).
  - In text: `postgres://user:pw@host` → `postgres://[redacted]@host`; JWTs → `[redacted-jwt]`; `Bearer x` → `Bearer [redacted]`; `ali@example.com` → `a***@example.com`.
  - The values of `BETTER_AUTH_SECRET` and `CONFIRM_SECRET` (16 characters or more, from env) → `[redacted-secret]`. vitest.config.ts gives them test values, so this can be tested.
  - Limits: strings over 1,000 characters are cut with `…[n more]`; depth 6 → `"[too deep]"`; arrays over 50 → `"[n more]"`; Errors → `{name, message, stack}`, scrubbed; bigint → string.
- Postgres error codes still appear (`"code":"23505"`, `"57P01"`); emails never do (existing errors.test.ts and db.test.ts already check this).

### 3.2 Traces (prompt 5)
- Without tracing (tests), every helper is a no-op: `inSpan` still runs `work` with `span === undefined`, returns its value and rethrows its error unchanged. `currentTraceContext()` → `undefined`, and `envelopeFor()` has no `trace` key (tenant-context.test.ts:63 still passes).
- Envelope edge cases: an envelope **with** a valid `trace` parses; uppercase hex, the wrong length, or an extra key inside `trace` or beside it is rejected (strict). An import/event/report message with a forged `trace` changes nothing but a span link. `tenantFromEnvelope` ignores `trace`.
- `operationOf(sql)`: `"  select ..."` → `SELECT`, `"WITH x AS ..."` → `WITH`, `""` → `UNKNOWN`.
- Span attributes never hold arguments, SQL text, parameters, names or emails. A Postgres error records only `{name:"PostgresError", code}`, not its message.

### 3.3 Metrics (prompt 5)
- `dataPoint()` is pure: blobs order, `errorType` null/undefined → `""`, negative `ms` → 0, `doubles[1] === 1`, `indexes === [orgId]`, and **no user ID anywhere**.
- `recordMetric()` never throws, whether the binding is missing or `writeDataPoint` throws. Miniflare in the test pool may or may not provide `TOOL_METRICS`; don't depend on it.
- Queue metrics use the outcome returned by the handler: `processed`/`refused`/`bad_message`/`no_company`/`not_found`/`already_stopped`/`retry` for imports, and the delivery outcome, `abandoned` or `retry` for events. A message with an invalid envelope gets a span labelled `stockroom.envelope: invalid` and **no** metric (there's no company to index it by).
- The Workflow writes no metric: `run()` replays once per step, so a per-run point would be counted several times.

### 3.4 Eval harness (prompt 4)
- `parseCases`: unknown keys, a bad `id` (`^[a-z0-9][a-z0-9-]{0,39}$`), an empty prompt and duplicate IDs all fail.
- `score`: `tool: null` passes only when no tool is chosen; a list of tools accepts any of them; args are a subset match (an extra `limit` passes; `"Ayesha"` matches `"ayesha"` but **not** `"Ayesha Traders"`, so write expectations the model can actually match); widget compares names from `_meta.ui.resourceUri` (`ui://stockroom/orders-table.<hash>.html` → `orders-table`). Tool, args and widget must all be right to pass.
- `connectorCases`: a case expecting a write tool, or `tool: null`, is refused even when `connector: true`.
- Not unit-testable without credits: the two API calls. Run them with `npm run evals -- --cases evals/cases.example.json --limit 1` first.

### 3.5 Architecture check (prompt 6)
The output on the current code and a planted failure are in section 7. Edge cases to keep: exit 2 when `src/observability/` (or any of the nine checked folders) is missing, a comment that mentions `console.log` doesn't fail, and `*.generated.ts` (bundled widget code full of `console`) is skipped.

## 4. Things to know when writing tests

- Run tests one at a time per pair: the global setup wipes the test branches. This folder's `.env.neon` is **test pair A**.
- Spy on nothing for log content: call `logLine()` directly, or capture `console.log/warn/error` as the existing tests do (lines are still one JSON string per call).
- The error-type symbol is non-enumerable: `errorTypeOf(result)` reads it, while `toEqual` and the JSON a client gets never show it.
- `confirmation_needed` and `rate_limited` results are built by spreading `toolError(...)`, which drops the symbol, so guard.ts classifies them from `_meta`. Test them through the audit line, not `errorTypeOf`.

## 5. Commands

From `step-17-testing-and-observability/`:

```bash
npm install
npm run typecheck              # build (skills, widgets) + cf workers types + tsc (Worker, scripts, widgets)
npm test                       # everything (about 7 minutes)
npx vitest run test/hardening.test.ts
npm run check:architecture     # bash scripts/check-architecture.sh
npm run evals -- --cases evals/cases.example.json --limit 1   # needs the three .dev.vars entries; costs a little
```

## 6. Left for you

- **Prompt 2:** the test plan (sections 3.1 to 3.5 list what the new code must do).
- **Prompt 3:** the step's new unit and integration tests (logging, redaction, spans as no-ops, envelope `trace`, metrics, the eval library, two-user isolation over MCP).
- **Prompt 4:** `evals/cases.json` with the 30 cases (manager and staff), the API run (or the zero-cost manual-only route in the checklist), the tool-set review, and the manual pass in claude.ai, Claude Desktop and ChatGPT with results in `evals/`.
- **Prompt 6:** the learner decides each rule in `ARCHITECTURE.md` (they are all *proposed*), and the planted-failure output goes in `NOTES.md` (it's in section 7 here).
- **Prompt 7:** the CI workflow (tests and `npm run check:architecture`), the deploy, and the logs, trace and metrics for real calls (`npx cf observability tail --worker learn-mcp-step-17`, `npx cf o11y telemetry query`, `npx cf analytics-engine sql query`).
- The HANDOFF, NOTES and TENANCY sections for this step.

## 7. Results at the end of the build

Against test pair A (this folder's `.env.neon`), 2026-12-12/13, with no GitHub Actions run in progress:

- `npm run typecheck`: passed (Worker, scripts including `scripts/evals.ts`, widgets).
- `npm test`: **56 files, 1,234 tests, all passed** (570 s). The copied step 16 suite needed one expectation change (the audit keys at `test/hardening.test.ts:141`). The output also has about 50 `uncaught exception` lines (`NonRetryableError`, "Engine was never started", `instance.not_found`). They come from the Workflow tests that deliberately start invalid or missing runs in miniflare, and they fail no test.
- I tightened `SECRET_FIELD` in `log.ts` (`passw(or)?d` in place of `pass(word)?`) during that run. Afterwards `errors`, `db`, `hardening` and `tenant-context` were re-run: 4 files, 52 tests, all passed.
- A throwaway smoke script for `scripts/lib/evals.ts` (not kept) parsed `evals/cases.example.json`, scored a pass, a wrong-tool fail and a no-tool pass, chose the one connector case, and rendered the table. `npm run evals` itself was **not** run: it needs an API key and a deployed staging server.

### Architecture check (for NOTES.md, prompt 6)

On the current code: all 10 rules ✓, exit 0. With `import { Client } from "pg";`, a `z.object({ orgId: z.string() })` and a `console.log` planted in `src/tools/list-orders.ts` (then undone; the file was restored from a backup and the check passes again), exit 1:

```
✗ Rule 1: Only src/db/client.ts imports the Postgres driver (pg)
    src/tools/list-orders.ts:1: import { Client } from "pg";
✗ Rule 6: Only src/observability/log.ts writes to the console (redaction happens there)
    src/tools/list-orders.ts:183: console.log("debug", leak);
✗ Rule 8: No tool input takes a company or user ID (the tenant comes from the token)
    src/tools/list-orders.ts:182: const leak = z.object({ orgId: z.string() });
```

With `src/observability/` renamed away: `check-architecture: src/observability/ is missing, so its rules can't be checked. ...`, exit 2.
