# Step 14 handoff

Prompts 1 to 5 were built into `step-14-tasks/` (see [BUILD-NOTES.md](BUILD-NOTES.md)), and Prompt 6's test suite, planted-bug checks, CI workflow, [TENANCY.md](TENANCY.md), [NOTES.md](NOTES.md), and this handoff are complete. One real `tasks/update` bug found during testing was logged and fixed in [BUGS.md](BUGS.md). Nothing is committed, pushed or deployed. The **For Saadi** list below is everything only you can do.

## For Saadi

Run each PowerShell command from `C:\Users\Admin\Desktop\hackathon\learn-mcp\step-14-tasks`, unless it says otherwise.

1. **Review, then commit in GitHub Desktop** (after deploy/screenshots below if you want everything in one commit, or commit code first and screenshots second). Nothing was committed, pushed or deployed.
   - **One file is outside the step folder:** `.github/workflows/step-14-tests.yml` (concurrency group `neon-test-branches`, reuses `STEP08_*` secrets, `branches: ["**"]` so tag pushes never start it).
   - **Already done for you:**
     - `0014_report_tasks.sql` is applied to `step-14` and `step-14-dev` in both `stockroom-shared-2` and `stockroom-enterprise-2`.
     - Cloudflare resources for step 14 are wired in `cloudflare.config.ts`: Worker `learn-mcp-step-14`, D1 `learn-mcp-step-14-auth` (`0be44fff-e89b-400d-882a-aa5e65b323d9`), KV `abdf799d…`, Hyperdrive configs `fbe4dafd…` (shared) and `c3645434…` (enterprise), queues `learn-mcp-step-14-order-imports` / `-dlq`, and Workflow `learn-mcp-step-14-sales-report`.
     - Full Step 14 unit + `/mcp` + Workflow tests (`test/task-mapping.test.ts`, `test/report-tasks.test.ts`), SQL/RLS checks (`test/sales-sql.test.ts`, `test/query-check.test.ts`), 3 planted-bug checks (all turned red, reverted cleanly, re-verified green), and the `tasks/update` fix in `BUGS.md` are all verified.

2. **Sign in to `cf` (if needed) and apply remote D1 migrations:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-14-tasks
   npx cf auth login
   npm run auth:migrate:remote
   ```

3. **Create the secrets file outside the repo:**
   ```powershell
   $b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "BETTER_AUTH_SECRET=" + (($b | % { $_.ToString("x2") }) -join "") | Set-Content -Encoding ascii -NoNewline ..\..\_command-center\step14.secrets
   ```
   `..\..\_command-center\step14.secrets` is `C:\Users\Admin\Desktop\hackathon\_command-center\step14.secrets` (outside git).

4. **Build and deploy with `cf deploy`, then verify `/mcp` returns `401`:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-14-tasks
   npm run build; if ($?) { npx cf deploy --secrets-file ..\..\_command-center\step14.secrets }
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-14.saadat-mcp.workers.dev/mcp
   ```
   - **Expected:** `cf deploy` publishes `learn-mcp-step-14` with `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `CACHE`, `ORDER_IMPORTS`, `SALES_REPORTS`, `AI`, `UserState`, and `SalesReportWorkflow`; `curl.exe` prints `401`.
   - Delete the secrets file once screenshots are done:
     ```powershell
     Remove-Item ..\..\_command-center\step14.secrets
     ```

5. **Connect two users** to `https://learn-mcp-step-14.saadat-mcp.workers.dev/mcp`:
   - **User 1 in Claude** (shared tier, e.g. `saadatbbaig43@gmail.com`)
   - **User 2 in ChatGPT** (enterprise tier, e.g. `saadatbbaig43+enterprise@gmail.com`)

   Each signs up in the new D1 and becomes the admin of their own company.

6. **Seed both companies (after both clients connect; `set-tier` before user 2's seed):**
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run embed -- step --email <user1 email> --policies company-a
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   npm run embed -- step --email <user2 email> --policies company-b
   ```

7. **Client test prompts (run in BOTH Claude and ChatGPT):**
   Because neither Claude nor ChatGPT declares `io.modelcontextprotocol/tasks` yet, both clients exercise the two-call confirmation fallback (`confirmLongPeriod: true`), the `TaskStatus` widget polling `get_report_status`, and the step 13 approval flow.

   **Prompt 1 (long-period report >12 months → two-call confirmation fallback → TaskStatus widget → awaiting_approval):**
   ```text
   Generate a sales report from 2025-07 to 2026-12 using generate_sales_report. If the tool asks to confirm a period longer than 12 months, ask me first and wait for my yes; once I confirm, call generate_sales_report again with confirmLongPeriod: true and track it until it reaches awaiting_approval (show the TaskStatus widget / summary, and do NOT approve it yet).
   ```
   - **Expected:** first call returns the two-call fallback asking to confirm an 18-month period (`confirmLongPeriod: true`), nothing started yet. Reply **"Yes, go ahead."** → second call starts the report, opens the **TaskStatus** widget (which polls `get_report_status` every 3 seconds), and reaches `awaiting_approval` with 18 months of totals and top 5 products.

   **Prompt 2 (approve → published, plus optional cancellation check):**
   ```text
   Approve that 2025-07 to 2026-12 sales report using approve_report, then check get_report_status until it shows published and confirm the final published status, period, and totals.
   ```
   - **Expected:** `approve_report` sends the approval event to the waiting Workflow; `get_report_status` confirms `stage: "published"`, `finished: true`, `approvedByYou: true`, `from: "2025-07"`, `to: "2026-12"`, and the full 18-month totals.

8. **Watch the live Workflow runs from your terminal:**
   ```powershell
   npx cf workflows instances list --workflow-name learn-mcp-step-14-sales-report
   npx cf workflows instances get <reportId> --workflow-name learn-mcp-step-14-sales-report
   ```

9. **Save screenshots in `step-14-tasks/`** (crop any private emails/tabs):
   - `claude-confirm.png` — Claude showing the >12-month confirmation prompt (`confirmLongPeriod`)
   - `claude-widget.png` — Claude showing the `TaskStatus` widget (steps, totals, top 5 products)
   - `claude.png` — Claude showing the approved & `published` 18-month sales report
   - `chatgpt-confirm.png` — ChatGPT showing the >12-month confirmation prompt
   - `chatgpt-widget.png` — ChatGPT showing the `TaskStatus` widget (or `get_report_status` summary)
   - `chatgpt.png` — ChatGPT showing the approved & `published` 18-month sales report

10. **Finish `NOTES.md`, push, and tag:**
    - Fill in `## Deploy and what I saw` (note `401`, both `reportId`s, what the `TaskStatus` widget showed, and `cf workflows instances list` output).
    - Write your 3 bullets under `## Reflection` (left empty for you).
    - Commit and push in GitHub Desktop (make sure no local `npm test` is running when you push!).
    - Wait for **Actions → step-14 tests** to turn green.
    - Tag `step-14-done` in GitHub Desktop and push the tag (`branches: ["**"]` keeps tags from triggering CI).

---

## Summary of tester work

- **New & updated tests:**
  - `test/task-mapping.test.ts` (14 unit tests): `periodFromMonths`/`monthsIn`/`addMonths`/`periodSchema`/`periodOf`, capability checks (`-32021`) & `taskNotFound` (`-32602`), `taskFromReport` across every stage (including errored/terminated Workflow while row is non-final), and `createTaskResult`.
  - `test/report-tasks.test.ts` (19 integration & security tests): `generate_sales_report` discovery, annotations, widget `_meta`, period validation, non-Tasks fallback & hiding non-task rows, >12-month two-call fallback, removed caller refusal, failed Workflow start; <=12-month and >12-month Tasks lifecycles (`CreateTaskResult` → `input_required` → `tasks/update` accept/decline/unknown-key/malformed/post-complete → `completed` → `approve_report` → `published`), timeout expiration, enterprise-tier routing; `tasks/cancel` terminating the Workflow vs no-op ack on `awaiting_approval`; `-32021` across all 3 methods without Tasks capability; run-time removal in `input_required` (both in-flight answer and timeout), forged `userId`, demoted admin; same-company member/admin isolation; and cross-company shared/enterprise isolation.
  - `test/sales-sql.test.ts` & `test/query-check.test.ts`: added `TASK_FOR_CALLER_SQL` and `INSERT_PERIOD_REPORT_SQL` to static `org_id = $1` and owner-vs-connector RLS bypass checks.
  - `test/mcp.ts` & `test/oauth.ts`: added `eraWithCapabilities()` helper and forwarded `cf-connecting-ip` on `/api/auth/oauth2/token`.
- **Real bug found & fixed ([BUGS.md](BUGS.md)):**
  - Fixed `tasks/update` in `src/tasks/protocol.ts` and `src/tasks/report-tasks.ts` to read answers from `ctx.mcpReq.inputResponses` / `ctx.mcpReq.droppedInputResponseKeys` (which `@modelcontextprotocol/server@2.4.0` strips off `params` before Zod validation). All security checks kept intact.
- **Planted-bug checks ([TENANCY.md](TENANCY.md)):**
  - Bug 10 (`tasks/update` `anyInCompany: true`), Bug 11 (`findTask` company bypass), and Bug 12 (skipping D1 membership re-check on confirmation steps) all turned the targeted security tests red, then were reverted cleanly and verified gone via `git diff`.
- **CI workflow:** `.github/workflows/step-14-tests.yml` (copied from `step-13-tests.yml`, concurrency group `neon-test-branches`, `STEP08_*` secrets, `branches: ["**"]`).

## Final verification

- `npm run typecheck`: **passed** (0 errors across skills, widgets, `cf workers types`, Worker `tsc`, and `tsc -p widgets`).
- `npm test`: **50 test files passed (50), 966 tests passed (966)**.
