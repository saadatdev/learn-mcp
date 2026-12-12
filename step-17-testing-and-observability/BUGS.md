# Step 17: bugs found by the tests

Found while testing the step 17 build. Each entry names the test that shows it, what failed, and where. Every failing test stays in the suite as proof.

## 1. `scrubText` ran regex replacements before `secretValues()`, leaking tails of `BETTER_AUTH_SECRET` / `CONFIRM_SECRET` (high)

- **Test:** `test/observability-unit.test.ts` › `log redaction (src/observability/log.ts)` › `"scrubs BETTER_AUTH_SECRET and CONFIRM_SECRET completely even when a secret contains an @domain or URL-like substring"`.
- **What failed:** `scrubText` returned `"leaked auth=s***@stockroom.pk/tail-key-99 and confirm=https://[redacted]@confirm.internal/hmac-tail-77"` (`expected ... not to contain 'tail-key-99'`).
- **Where:** `src/observability/log.ts:57-58`. Running `URL_CREDENTIALS`, `JWT`, `BEARER`, and `EMAIL` before `out.split(secret).join("[redacted-secret]")` mutated the prefix of any `BETTER_AUTH_SECRET` or `CONFIRM_SECRET` that happened to match one of those patterns, causing `split(secret)` to miss and leaving the remainder of the secret in plain text.
- **Fix:** scrub `secretValues()` first, before applying pattern-based redactions.

Fixed: src/observability/log.ts

## 2. `SalesReportWorkflow.run` logged raw `String(error)` instead of `loggableError(error)` on `sales_report_failed`, leaking quoted row / customer values from Postgres errors (medium)

- **Test:** `test/observability-mcp.test.ts` › `trace propagation and metric counts across Queues and Cloudflare Workflows` › `"propagates trace context into SalesReportWorkflow, rejects malformed trace params, and emits zero metrics on Workflow runs/replays"`.
- **What failed:** when a Workflow step exhausted retries on a Postgres SQLSTATE error (`code: "22P02"`), `sales_report_failed` logged `"message":"Error: invalid input syntax for type numeric: \"Ayesha Traders Confidential Deal\""` verbatim (`expected ... not to contain 'Ayesha Traders Confidential Deal'`).
- **Where:** `src/reports/workflow.ts:173`. Every other database error path (`src/tools/errors.ts:92`, `src/imports/consumer.ts:261`, `src/events/consumer.ts:172`, `src/events/handlers.ts:153`, `src/events/hub.ts:251`, `src/tasks/report-tasks.ts:167`) wraps errors with `loggableError(error)` so Postgres errors log only `{ kind: "postgres", code, constraint, table }` and never raw `.message` text that quotes row data.
- **Fix:** log `error: loggableError(error)` instead of `message: String(error)` on `sales_report_failed`.

Fixed: src/reports/workflow.ts

## 3. `auditOutcome` missed SEP-2663 `CreateTaskResult` (`resultType: "task"`), misclassifying MCP Task creations as `"ok"` instead of `"task_created"` in audit logs and `TOOL_METRICS` (medium)

- **Test:** `test/observability-unit.test.ts` › `"maps outcomes and error results to exact auditOutcome and auditErrorType values"` and `test/observability-mcp.test.ts` › `"emits one audit line with exact errorType and traceId per handler call, and zero secrets, tokens, emails, args or results"`.
- **What failed:** calling `generate_sales_report` over `/mcp` with `extensions: { "io.modelcontextprotocol/tasks": {} }` returned `createTaskResult(...)` (`{ resultType: "task", taskId, status: "working", ... }`, flat with no `.task` wrapper), which `auditOutcome` classified as `"ok"` instead of `"task_created"` in both the `audit` log line and `TOOL_METRICS`.
- **Where:** `src/security/guard.ts:109-113` checked only `r.task !== undefined`, whereas `src/tasks/report-tasks.ts:142-153` returns `{ resultType: "task", taskId, ... }` per SEP-2663 (`2026-07-28`).
- **Fix:** check `r.resultType === "task" || r.task !== undefined` in `auditOutcome()`.

Fixed: src/security/guard.ts

## 4. `spanException` did not scrub non-SQLSTATE error messages before recording them on exported Workers Trace spans (medium)

- **Test:** `test/observability-unit.test.ts` › `trace helpers, SQL operation labels, and strict trace envelopes` › `"operationOf extracts only the first SQL keyword and spanException scrubs Postgres row details, URL passwords, tokens, secrets, and emails"`.
- **What failed:** non-Postgres `Error` messages containing URL passwords (`postgres://u:TopSecretPw@...`), `Bearer` tokens, `BETTER_AUTH_SECRET`, or full emails (`ali@example.com`) were sliced directly (`error.message.slice(0, 200)`) without running `scrubText()`, violating `src/observability/trace.ts:22-24` ("span attributes are exported and kept like logs, under the same rules").
- **Fix:** pass non-Postgres error messages through `scrubText(...)` before `.slice(0, 200)` in `spanException()`, and export `spanException` for unit testing.

Fixed: src/observability/trace.ts
