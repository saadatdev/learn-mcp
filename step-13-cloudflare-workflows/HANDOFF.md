# Step 13 handoff

Built end to end from the README's prompts 1 to 6, migrated to the Cloudflare
CLI (`cf@1.1.0`) and `cloudflare.config.ts` (step 12 stays on Wrangler,
untouched). Nothing is committed, pushed or deployed. The **For Saadi** list
below is everything only you can do.

## For Saadi

Run each PowerShell command from
`C:\Users\Admin\Desktop\hackathon\learn-mcp\step-13-cloudflare-workflows`, unless
it says otherwise.

1. **Review, then commit in GitHub Desktop.** Nothing was committed, pushed or deployed.
   - **One file is outside the step folder:** `.github/workflows/step-13-tests.yml` (concurrency group `neon-test-branches`, reuses `STEP08_*` secrets, `branches: ["**"]` so tag pushes never trigger it).
   - **Already done for you:**
     - Step 12 was copied and migrated to `cf@1.1.0` + `cloudflare.config.ts` + `@cloudflare/vite-plugin@2.0.3` (step 12 is untouched).
     - All 13 Neon migrations (including `0013_sales_reports.sql`) are applied to `step-13` and `step-13-dev` in both `stockroom-shared-2` and `stockroom-enterprise`.
     - `mcp_connector` passwords from `.env.neon` are set and verified (`bypassrls=false, superuser=false, createrole=false`) on all 4 branches.
     - Local D1 migrations are applied (`npm run auth:migrate:local`).
     - Cloudflare resources for step 13 are wired in `cloudflare.config.ts`: D1 `learn-mcp-step-13-auth` (`8016a3cc-d051-452b-947d-d63949dbebc4`), KV `13ac0f20…`, both Hyperdrive configs (`0e7774c5…` shared, `ec6f9780…` enterprise — `verify-full`, CA `3a148502…`, caching disabled), queues `learn-mcp-step-13-order-imports` / `-dlq`, and Workflow `learn-mcp-step-13-sales-report`.
     - `npm run typecheck` is clean and `npm test` passes **48 files, 929 tests** (including all 3 planted-bug checks for run isolation and publish-time authority, reverted and re-verified green).

2. **Sign in to `cf` (once, if not already logged in) and make sure remote D1 migrations are applied:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-13-cloudflare-workflows
   npx cf auth login
   npm run auth:migrate:remote
   ```
   (`auth:migrate:remote` is safe and idempotent — if both migrations are already applied remotely, it applies 0.)

3. **Create the secrets file outside the repo:**
   ```powershell
   $b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "BETTER_AUTH_SECRET=" + (($b | % { $_.ToString("x2") }) -join "") | Set-Content -Encoding ascii -NoNewline ..\..\_command-center\step13.secrets
   ```
   `..\..\_command-center\step13.secrets` is `C:\Users\Admin\Desktop\hackathon\_command-center\step13.secrets` (outside git).

4. **Build and deploy with `cf deploy`, then verify `/mcp` returns `401`:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-13-cloudflare-workflows
   npm run build; if ($?) { npx cf deploy --secrets-file ..\..\_command-center\step13.secrets }
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-13.saadat-mcp.workers.dev/mcp
   ```
   - **What to expect:**
     - `cf deploy` uploads `learn-mcp-step-13` with bindings `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `CACHE`, `ORDER_IMPORTS`, `SALES_REPORTS`, `AI`, Durable Object export `UserState`, Workflow export `SalesReportWorkflow` (`learn-mcp-step-13-sales-report`), and both queue triggers.
     - The `curl.exe` line prints `401` (unauthenticated `/mcp` requires OAuth).
   - Delete the secrets file once screenshots are done:
     ```powershell
     Remove-Item ..\..\_command-center\step13.secrets
     ```

5. **Connect two users** to `https://learn-mcp-step-13.saadat-mcp.workers.dev/mcp`:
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

7. **Client test prompts (start report → status → approve → result):** run these in **both Claude and ChatGPT**.

   **Prompt 1 (start report and check status until awaiting approval):**
   ```text
   Start a 2026 sales report for my company using start_sales_report. Then check its progress with get_report_status (wait a few seconds and check again if it is still starting or reading) until it reaches awaiting_approval, and show me the summary (orders, units, revenue, top product, and top customer). Do NOT approve it yet.
   ```
   - **Expected:** `start_sales_report` returns a `reportId` immediately with stage `starting`; `get_report_status` reaches `awaiting_approval` and shows the 2026 summary (~113 orders on fresh demo data).

   **Prompt 2 (approve the report and confirm published result):**
   ```text
   Approve that 2026 sales report using approve_report, then call get_report_status (check again after a few seconds if needed) until it shows published, and confirm the final published status and totals.
   ```
   - **Expected:** `approve_report` sends the `report-approval` event to the waiting Workflow; `get_report_status` confirms `stage: "published"`, `finished: true`, `approvedByYou: true`, and the full 2026 totals.

8. **Watch the live Workflow runs from your terminal or Cloudflare dashboard:**
   ```powershell
   npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report
   npx cf workflows instances get <reportId> --workflow-name learn-mcp-step-13-sales-report
   ```
   - Dashboard: **Compute & AI → Workflows → `learn-mcp-step-13-sales-report`** shows every instance, each `step.do` duration/result (`check-starter`, `read-orders-page-1`, `compute-totals`, `save-report`, `wait-for-approval`, `publish-report`), and final output `{ "outcome": "published", "orders": ... }`.

9. **Save screenshots in `step-13-cloudflare-workflows/`:**
   - `claude.png` — Claude showing the 2026 report started, checked (`awaiting_approval`), approved, and `published` (crop any private emails/tabs).
   - `chatgpt.png` — ChatGPT showing the same full flow (`start_sales_report` → `get_report_status` → `approve_report` → `published`).
   - *(Optional)* If the full conversation doesn't fit cleanly in one capture, save `claude-start.png` + `claude.png` and `chatgpt-start.png` + `chatgpt.png`.

10. **Finish `NOTES.md`, push, and tag:**
    - Fill in `## Deploy and what I saw` (note both `reportId`s and what you saw in `cf workflows instances list` / the dashboard).
    - Write your 3 bullets under `## Reflection` (left empty for you).
    - Commit and push in GitHub Desktop (make sure no local `npm test` is running when you push!).
    - Wait for **Actions → step-13 tests** to turn green.
    - Tag `step-13-done` in GitHub Desktop and push the tag (step-13's CI ignores tag pushes via `branches: ["**"]`).

---

## Summary of what was built (Prompts 1–6)

- **Prompt 1 (Copy step 12 & migrate to `cf` CLI):**
  - Migrated `wrangler.jsonc` → `cloudflare.config.ts` (`cf@1.1.0`), `vite.config.ts` (`@cloudflare/vite-plugin@2.0.3`), `vitest.config.ts` (`@cloudflare/vitest-plugin@1.11.3`), and `exports.UserState`.
  - Step 13 has its own D1, KV, Hyperdrive configs (`verify-full`, CA `3a148502…`, caching disabled), queues, and Workflow name (`learn-mcp-step-13-sales-report`).
  - Applied all 13 Neon migrations and verified `mcp_connector` (`bypassrls=false`) on `step-13` and `step-13-dev` in both projects.
- **Prompts 2–4 (Schema, Workflow, & Tools):**
  - `db/migrations/0013_sales_reports.sql`: `public.reports` table with forced RLS, stage CHECK, and column-level `UPDATE` grants.
  - `src/reports/params.ts`, `src/reports/sql.ts`, `src/reports/aggregate.ts`, `src/reports/steps.ts`, `src/reports/workflow.ts`, `src/reports/runs.ts`: deterministic multi-step `SalesReportWorkflow` with keyset pagination (`PAGE_SIZE = 200`, `MAX_PAGES = 250`), `DATABASE_STEP` retries, 7-day `step.waitForEvent`, publish-time D1 re-check of both starter and approver, and branded `FoundReport` gating so unverified IDs never reach `env.SALES_REPORTS.get()`.
  - `src/tools/sales-reports.ts`: registers `start_sales_report`, `get_report_status`, `approve_report`, and `cancel_sales_report`.
- **Prompt 5 (Tests & Planted-bug checks):**
  - Added `test/report-aggregate.test.ts` and `test/sales-reports.test.ts` (21 tests covering end-to-end shared + enterprise Workflow runs, empty year, transient retries, permanent failure with safe error text, expiration timeout, cancellation, step idempotency, demoted/removed approver, removed starter mid-run and before publish, same-company member isolation, cross-company shared/enterprise isolation, mismatched `reportId !== event.instanceId`, future year, and failed `Workflow.create()`).
  - Updated `test/data-matrix.test.ts`, `test/query-check.test.ts`, `test/roles.test.ts`, `test/sales-sql.test.ts`, `test/for-tenant-only.test.ts`, `test/rate-limit.test.ts`, `test/tool-list.test.ts`, and `test/matrix-companies.ts` for `public.reports` and all 4 tools.
  - Planted bugs 7, 8, and 9 (same-company visibility, cross-company `findReport` bypass, and publish-time approver re-check) all turned red as expected, then reverted cleanly.
- **Prompt 6 (CI & Docs):**
  - Added `.github/workflows/step-13-tests.yml` (concurrency group `neon-test-branches`, `STEP08_*` secrets, `branches: ["**"]`).
  - Updated `TENANCY.md` and wrote `NOTES.md` and `HANDOFF.md`.

## Final verification

- `npm run typecheck`: **passed** (0 errors across skills, widgets, `cf workers types`, Worker `tsc`, and `tsc -p widgets`).
- `npm test`: **48 test files passed (48), 929 tests passed (929)**.
