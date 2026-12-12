# Step 17 handoff

The build (prompts 1 to 7) was committed earlier (see [BUILD-NOTES.md](BUILD-NOTES.md)). The test phase is now complete: new unit and `/mcp` observability tests (`test/observability-unit.test.ts` and `test/observability-mcp.test.ts`), the 30-case eval set (`evals/cases.json`), four small source fixes documented with failing-test proof ([BUGS.md](BUGS.md)), three planted-bug checks ([TENANCY.md](TENANCY.md) bugs 19 to 21), clean + deliberate-violation runs of `scripts/check-architecture.sh` ([NOTES.md](NOTES.md)), the CI workflow (`.github/workflows/step-17-tests.yml`), and this handoff. Nothing is committed, pushed or deployed. The **For Saadi** list below is everything only you can do.

## For Saadi

Run each PowerShell command from `C:\Users\Admin\Desktop\hackathon\learn-mcp\step-17-testing-and-observability`, unless it says otherwise.

1. **Review, then commit in GitHub Desktop.**
   - **Changed in `src/` (four minimal fixes from [BUGS.md](BUGS.md)):**
     - `src/observability/log.ts` (`scrubText` scrubs `BETTER_AUTH_SECRET` / `CONFIRM_SECRET` values before pattern regexes)
     - `src/observability/trace.ts` (`spanException` scrubs non-Postgres error messages with `scrubText()` before slicing, and is exported for unit tests)
     - `src/security/guard.ts` (`auditOutcome` recognises SEP-2663 `resultType: "task"` as `"task_created"`)
     - `src/reports/workflow.ts` (`sales_report_failed` logs `error: loggableError(error)` instead of raw `String(error)`)
   - **New tests & evals:** `test/observability-unit.test.ts`, `test/observability-mcp.test.ts`, and `evals/cases.json` (30 manager & staff cases).
   - **Docs:** `BUGS.md`, `TENANCY.md` (step 17 section + planted bugs 19 to 21), `NOTES.md`, and `HANDOFF.md`.
   - **One file outside the step folder:** `.github/workflows/step-17-tests.yml` (`concurrency: neon-test-branches`, `STEP08_*` secrets, `branches: ["**"]`, runs `npm run check:architecture`, `npm run typecheck`, and `npm test`).

2. **Sign in to `cf` if needed:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-17-testing-and-observability
   npx cf auth login
   ```

3. **Deploy with `..\..\_command-center\step17.secrets`, then check that `/mcp` answers `401`.**
   - **⚠️ Do NOT regenerate `..\..\_command-center\step17.secrets`** — it **ALREADY** contains both `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`. Regenerating it would break stored sign-ins / confirmation keys.
   - **⚠️ Do NOT run `cf workers secrets update`** — pass `--secrets-file ..\..\_command-center\step17.secrets` directly to `npx cf deploy`.
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-17-testing-and-observability
   npm run auth:migrate:remote
   npm run build; if ($?) { npx cf deploy --secrets-file ..\..\_command-center\step17.secrets }
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-17.saadat-mcp.workers.dev/mcp
   ```
   - **Expected:**
     - `cf deploy` publishes `learn-mcp-step-17` with `observability` enabled (`logs` + `traces` at sampling rate `1`, `redactQueryString: true`), `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `CACHE`, the step-17 queues, `SALES_REPORTS`, `AI`, and Analytics Engine dataset `TOOL_METRICS` (`learn_mcp_step_17_tool_calls`);
     - `curl.exe` prints `401`.

4. **Connect both clients to `https://learn-mcp-step-17.saadat-mcp.workers.dev/mcp`.**
   - Allow all three scopes on the consent page (`stockroom:read`, `stockroom:write`, `stockroom:admin`).
   - Use **user 1 in Claude** (shared tier, e.g. `saadatbbaig43@gmail.com`) and **user 2 in ChatGPT** (enterprise tier, e.g. `saadatbbaig43+enterprise@gmail.com`).

5. **Seed both companies** after both clients have connected (`tenant:set-tier` runs before user 2's seed):
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run embed -- step --email <user1 email> --policies company-a
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   npm run embed -- step --email <user2 email> --policies company-b
   ```

6. **Optional: start a live log tail in a second PowerShell window before running the client prompts:**
   ```powershell
   npx cf observability tail --worker learn-mcp-step-17
   ```

7. **Client test prompts. Run both, in Claude AND in ChatGPT.**

   **Prompt 1 (traced reads, widget chart, and policy search — zero PII/arg leaks in logs):**
   ```text
   Tell me who I am signed in as, chart our monthly revenue for this year so far, and check our sales policies for what discount a contractor can get on a bulk order (cite the exact document and line).
   ```
   - **Expected:** calls `who_am_i`, `get_sales_summary` (`groupBy: "month"`, renders the `sales-chart` widget in MCP Apps clients), and `search_sales_policy`. In the logs, three `event: "audit"` lines appear with `outcome: "ok"`, `errorType: null`, `ms`, and a 32-hex `traceId` — and zero customer names, emails, revenue numbers, or policy text.

   **Prompt 2 (audit `errorType` classification + linked background Workflow trace):**
   ```text
   First check order INV-999999 so I can verify how a missing order is reported. Then generate a background sales report from 2026-01 to 2026-06 and check its status until it is awaiting approval.
   ```
   - **Expected:**
     - `get_order` (`INV-999999`) returns not found and logs `outcome: "error", errorType: "refused"`;
     - `generate_sales_report` starts the background `SalesReportWorkflow` (`task-status` widget or MCP Task) with `workflow.create` linked (`started_by`) to `SalesReportWorkflow`'s trace, and `get_report_status` reaches `awaiting_approval`.

8. **Where to see the logs, traces, and metrics after your calls:**
   - **Cloudflare Dashboard (easiest for your screenshot):**
     1. Open **Cloudflare Dashboard → Compute (Workers) → Workers & Pages → `learn-mcp-step-17` → Observability**.
     2. **Logs / Events tab:** filter by `event = audit` (or `orgId`) to see structured JSON lines with `tool`, `scope`, `outcome`, `errorType`, `ms`, and `traceId` (and confirm no tokens, secrets, arguments, results, or full emails appear).
     3. **Traces tab:** click any `POST /mcp` or `execute_tool get_sales_summary` / `execute_tool generate_sales_report` trace to see the nested span waterfall (`execute_tool` → `db.transaction` → `db.connect` + `db.query`, or `workflow.create` linked to `SalesReportWorkflow`).
     4. **Metrics (Analytics Engine):** open **Analytics & Logs → Workers Analytics Engine** (dataset `learn_mcp_step_17_tool_calls`), or query via `cf` / SQL API (queries in [OBSERVABILITY.md](OBSERVABILITY.md)):
        ```sql
        SELECT blob1 AS kind, blob2 AS name, blob3 AS outcome, blob4 AS error_type,
               SUM(_sample_interval * double2) AS calls,
               ROUND(SUM(_sample_interval * double1) / SUM(_sample_interval * double2), 1) AS avg_ms
        FROM learn_mcp_step_17_tool_calls
        WHERE timestamp > NOW() - INTERVAL '1' HOUR
        GROUP BY kind, name, outcome, error_type
        ORDER BY calls DESC
        ```
   - **From PowerShell with `cf`:**
     ```powershell
     # Live streaming logs while clicking in Claude / ChatGPT:
     npx cf observability tail --worker learn-mcp-step-17

     # Query stored telemetry (logs & traces) from the last hour:
     npx cf o11y telemetry query --worker learn-mcp-step-17
     ```

9. **Optional: run the live 30-case API + MCP connector eval (`npm run evals`):**
   - `ANTHROPIC_API_KEY` is not currently in `.dev.vars`. If you want to run `npm run evals` against the live Claude API and your deployed staging Worker, add `ANTHROPIC_API_KEY`, `EVAL_MCP_URL=https://learn-mcp-step-17.saadat-mcp.workers.dev/mcp`, and a test-account `EVAL_MCP_TOKEN` to `.dev.vars` (never commit `.dev.vars`), then run:
     ```powershell
     npm run evals
     ```
   - Results write Markdown tables to `evals/results/`.

10. **Save screenshots in `step-17-testing-and-observability/`**, cropping any private emails or browser tabs:
    - `claude-sales-chart.png` and `claude-report.png` (`claude-*.png` for Prompts 1 and 2 in Claude)
    - `chatgpt-sales-chart.png` and `chatgpt-report.png` (`chatgpt-*.png` for Prompts 1 and 2 in ChatGPT)
    - `claude.png` and `chatgpt.png` (your best single screenshot from each client)
    - `cloudflare-traces.png` (or `cloudflare-logs.png`): the Cloudflare Dashboard **Observability → Traces** waterfall (showing `execute_tool` → `db.transaction` / `db.query`) or **Logs** view (showing redacted `event: "audit"` lines with `traceId` and `errorType`)

11. **Finish `NOTES.md`, then push and tag:**
    - Fill in `## Deploy and what I saw` and write your own reflection under `## Reflection` (left empty for you).
    - Make sure no local `npm test` is running when you push (CI shares the `neon-test-branches` concurrency group).
    - Commit and push in GitHub Desktop, wait for **Actions → step-17 tests** to turn green, then tag `step-17-done` and push the tag.

---

## Summary of tester work

- **New tests (31 tests across 2 files):**
  - **`test/observability-unit.test.ts`** (24): `scrubText`, `redact`, `logLine` and `log.*` (env secrets >= 16 chars including tricky `@domain`/`URL` substrings, short-secret safety, scrub-before-truncate >1,000 chars, all secret-named keys vs `passed`/`bypass`/`passages`, depth cap 6, array cap 50, `bigint`, `Error`, `loggableError` SQLSTATE stripping); `ERROR_TYPE` non-enumerable symbol, `withToolErrors`, `auditOutcome`, `auditErrorType`, and `guardTools` uncaught-exception audit + metric; `inSpan`, `linkToOrigin`, `tenantAttributes`, strict W3C hex `tenantEnvelopeSchema` + queue/Workflow `trace` carry, `operationOf` and `spanException`; `dataPoint`, fault-tolerant `recordMetric`, `envelopeOf`, and `inQueueMessageSpan` metric counts; and `scripts/lib/evals.ts` (`widgetName`, `parseCases` on `cases.example.json` + all 30 cases in `evals/cases.json`, `matches`, `score`, `connectorCases`, `readOnlyAllowlist`, `resultsTable`).
  - **`test/observability-mcp.test.ts`** (7, through `/mcp`, Queues and Workflows): shared-tier Alice vs enterprise-tier Bob isolation across tools, audit lines, and `[orgId]`-indexed `TOOL_METRICS` (zero `userId`); every `errorType` over `/mcp` (`null` on `ok` and `task_created`, `"confirmation_needed"`, `"refused"`, `"forbidden"`, `"rate_limited"`) with zero secrets/tokens/emails/args/results in any console line; zero audit lines and zero metrics on pre-handler rejections (unknown tool, bad input schema, HTTP 403 scope challenge); trace propagation + cross-company forged-trace rejection + 1-per-valid / 0-per-invalid queue metrics across `IMPORT_QUEUE`, `IMPORT_DLQ`, `EVENTS_QUEUE`, and `EVENTS_DLQ`; `SalesReportWorkflow` malformed-trace rejection, Postgres error scrubbing on `sales_report_failed`, and **zero** Workflow/replay metric points across a full `start_sales_report → awaiting_approval → approve_report → published` run; and live cross-check of all 30 `evals/cases.json` cases against `/mcp` `tools/list`.
- **30 eval cases (`evals/cases.json`):** 18 manager + 12 staff prompts (24 read-only `connector: true`, 5 write/admin, 1 `tool: null`), covering all four widgets.
- **Architecture check (`scripts/check-architecture.sh`):** clean 10-rule pass + verified exit-1 failure on planted `import { Client } from "pg";` in `src/tools/who-am-i.ts` (reverted).
- **Four real bugs found and fixed:** recorded in [BUGS.md](BUGS.md) with `Fixed:` lines and regression tests kept in the suite.
- **Planted bugs 19 to 21:** recorded in [TENANCY.md](TENANCY.md), each caught and reverted cleanly.
- **CI workflow:** `.github/workflows/step-17-tests.yml`.

## Final verification

- **`npm run check:architecture`: passed** (`10 rules hold`, exit code `0`; plus deliberate `import { Client } from "pg";` violation verified to fail with `✗ Rule 1` and exit code `1`, then reverted).
- **`npm run typecheck`: passed** (`build:skills`, `build:widgets`, `cf workers types`, Worker `tsc`, and `tsc -p widgets`, exit code `0`).
- **New Step 17 suites: 31 / 31 passed** (`test/observability-unit.test.ts`: 24/24; `test/observability-mcp.test.ts`: 7/7).
- **Full `npm test` (test pair B): 58 test files, 1,265 tests** — 57/58 files (`1,263 / 1,265` tests) passed on the first parallel run (only the 25-connection burst test in `test/rate-limit.test.ts` hit 2 transient Neon socket drops under 58-file concurrency), and `npx vitest run rate-limit` passed **9 / 9** immediately on re-run, confirming all **58 files / 1,265 tests** pass.
