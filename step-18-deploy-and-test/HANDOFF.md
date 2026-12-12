# Step 18 handoff

Step 18 is built and tested in this thread, apart from the deploy itself. That covers:

- the copy of step 17, as two environments;
- the Cloudflare resources for both;
- the Neon connector passwords;
- the CI/CD workflow;
- the release and smoke scripts;
- the new tests and the planted-bug checks;
- the docs: [RELEASE.md](RELEASE.md), [TEST-PLAN.md](TEST-PLAN.md), [CHANGELOG.md](CHANGELOG.md), the step 18 section of [TENANCY.md](TENANCY.md), and [NOTES.md](NOTES.md).

Nothing is committed, pushed or deployed, and no Worker secret was set or printed. The **For Saadi** list below is everything only you can do.

## What already exists in your accounts (created in this thread)

| | Production (`learn-mcp-step-18`) | Staging (`learn-mcp-step-18-staging`) |
|---|---|---|
| D1 sign-in database | `learn-mcp-step-18-auth`, migrations 0001 and 0002 applied | `learn-mcp-step-18-staging-auth`, migrations 0001 and 0002 applied |
| KV cache | `learn-mcp-step-18-cache` | `learn-mcp-step-18-staging-cache` |
| Hyperdrive (verify-full, the CA `3a148502…`, caching off, user `mcp_connector`) | `learn-mcp-step-18` → stockroom-shared-3 `step-18`; `learn-mcp-step-18-enterprise` → stockroom-enterprise-2 `step-18` | `learn-mcp-step-18-staging` and `learn-mcp-step-18-staging-enterprise`, on the `step-18-dev` branches |
| Queues | `learn-mcp-step-18-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq` | the same under `learn-mcp-step-18-staging-` |
| Workflow, Durable Objects, metrics dataset | created by the first deploy | created by the first deploy |

- **Neon:**
  - All four branches (step-18 and step-18-dev in both projects) have 15 migrations applied. Step 18 adds no new one.
  - `mcp_connector` has its password from `.env.neon` on all four, with no BYPASSRLS, superuser or createrole.
- **Tests** use test pair C only.

## For Saadi

Run each PowerShell command from `C:\Users\Admin\Desktop\hackathon\learn-mcp\step-18-deploy-and-test`, unless it says otherwise.

1. **Review, then commit in GitHub Desktop.**
   - The whole step folder is new.
   - **One file is outside it:** `.github/workflows/step-18-tests.yml`. Like steps 16 and 17 it uses the concurrency group `neon-test-branches`, the `STEP08_*` secrets and `branches: ["**"]`, plus the step 18 paths. It also has the new deploy jobs.
   - **The main source changes from step 17:**
     - `environments.ts` and `cloudflare.config.ts`, with `--mode`;
     - `src/environment.ts`;
     - queue names in `src/imports/` and `src/events/`, plus the queue guard in `src/imports/consumer.ts`;
     - `src/server.ts`, where the server name is now the Worker's name;
     - the `dev|staging|step` target in the seed, embed and set-tier scripts.
   - `step-17-testing-and-observability/` was not touched in this thread. Its uncommitted changes are from the step 17 tester.

2. **Sign in to `cf` if needed:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-18-deploy-and-test
   npx cf auth login
   ```

3. **Deploy staging first, then check it.**
   - **⚠️ Don't regenerate `..\..\_command-center\step18.secrets`,** and don't run `cf workers secrets update`. The file already holds `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`. Staging reuses the same file: the two Workers have separate sign-in databases, so a shared secret lets nothing cross between them.
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-18-deploy-and-test
   npm run deploy:staging -- --secrets-file ..\..\_command-center\step18.secrets
   npm run smoke -- staging
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-18-staging.saadat-mcp.workers.dev/mcp
   ```
   - **Expected:**
     - `cf build --mode staging`, then `cf deploy --prebuilt`, publishes `learn-mcp-step-18-staging` with only `learn-mcp-step-18-staging-*` bindings. Check the list: no production name.
     - `STAGE=staging`.
     - The secrets `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`.
     - The smoke test ends "Smoke test passed: 3 checks on https://learn-mcp-step-18-staging.saadat-mcp.workers.dev". There are 5 checks if `SMOKE_MCP_TOKEN` is in `.dev.vars`; without it, 3 is right.
     - `curl.exe` prints `401`.

4. **Then deploy production, and check it the same way:**
   ```powershell
   npm run deploy:production -- --secrets-file ..\..\_command-center\step18.secrets
   npm run smoke -- production
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-18.saadat-mcp.workers.dev/mcp
   npm run release -- status production
   ```
   - **Expected:**
     - Only `learn-mcp-step-18-*` bindings, and `STAGE=production`.
     - "Smoke test passed" on `https://learn-mcp-step-18.saadat-mcp.workers.dev`.
     - `401`.
     - One deployment at 100%.

5. **Connect the clients to production** (`https://learn-mcp-step-18.saadat-mcp.workers.dev/mcp`). This is a new server, so add a new connector; tokens from step 16 or 17 are for another audience.
   - **User 1 in claude.ai** (shared tier, `saadatbbaig43@gmail.com`). Claude Desktop uses the same account, so the connector appears there too.
   - **User 2 in ChatGPT** (enterprise tier, `saadatbbaig43+enterprise@gmail.com`).
   - On the consent page, allow all three scopes.
   - **Optional:** connect user 1 to staging too, as a second connector, to try staging before production.

6. **Seed production** after both users have signed in once. Run `set-tier` before user 2's seed:
   ```powershell
   npm run db:seed -- step --email saadatbbaig43@gmail.com
   npm run embed -- step --email saadatbbaig43@gmail.com --policies company-a
   npm run tenant:set-tier -- step --email saadatbbaig43+enterprise@gmail.com --tier enterprise
   npm run db:seed -- step --email saadatbbaig43+enterprise@gmail.com
   npm run embed -- step --email saadatbbaig43+enterprise@gmail.com --policies company-b
   ```
   For staging, use the target `staging`. It writes to the staging sign-in database and the `step-18-dev` branches. The user must have signed in to staging first.
   ```powershell
   npm run db:seed -- staging --email saadatbbaig43@gmail.com
   npm run embed -- staging --email saadatbbaig43@gmail.com --policies company-a
   ```

7. **Optional: watch the calls live** in a second terminal:
   ```powershell
   npx cf observability tail --worker learn-mcp-step-18
   ```

8. **Cross-client test prompts.** The whole plan is [TEST-PLAN.md](TEST-PLAN.md); run at least its ★ rows in **claude.ai**, **Claude Desktop** and **ChatGPT**, a new chat for each.
   - **Prompt 1 (who, and the orders table):**
     ```text
     Who am I and which company am I in? Then show my 10 most recent orders.
     ```
     Expect `who_am_i` (your name, company, role admin), then `list_orders` with the **orders-table widget**.
   - **Prompt 2 (chart and policy search):**
     ```text
     Chart our monthly sales for 2026, then tell me our policy on returns after 30 days, with the source.
     ```
     Expect the **sales-chart widget** and a cited policy rule (document and line), or an honest "not found".
   - **Prompt 3 (a task, with approval):**
     ```text
     Generate our 2026 sales report.
     ```
     Expect the **task-status widget**. It asks you to approve; approve it, and the report finishes.
   - **Prompt 4 (a destructive change, confirmed):**
     ```text
     Change our reporting currency to USD. When asked to confirm, first type UPDATED, then UPDATE. Then set it back to PKR the same way.
     ```
     - **In Claude:** a "type UPDATE" form. The wrong word changes nothing.
     - **In ChatGPT:** "Confirmation needed", then the change after you agree.
   - **Prompt 5 (tenant isolation), in ChatGPT as user 2:**
     ```text
     Show me order INV-1121 and list my company's members.
     ```
     Expect only user 2's company. User 1's order and members never appear.

9. **Save screenshots in `step-18-deploy-and-test/`,** cropping private emails and tabs:
   - `claude-orders-table.png`: claude.ai, prompt 1, with the widget.
   - `claude-report-task.png`: claude.ai, prompt 3, with the task widget.
   - `claude-desktop-chart.png`: Claude Desktop, prompt 2, with the chart.
   - `chatgpt-orders-table.png`: ChatGPT, prompt 1.
   - `chatgpt-confirm.png`: ChatGPT, prompt 4.
   - `chatgpt-isolation.png`: ChatGPT, prompt 5.
   - `claude.png` and `chatgpt.png`: your best single screenshot from each client. The checklist names these files.

10. **Rollback drill (once, on staging).** It is in [RELEASE.md](RELEASE.md#the-rollback-drill-do-once-on-staging). The secrets are already on the Worker, so no `--secrets-file` is needed:
    ```powershell
    npm run deploy:staging
    npm run release -- status staging
    npm run release -- rollback staging
    npm run release -- rollback staging --yes
    npm run release -- status staging
    npm run smoke -- staging
    ```
    - **What each command does:**
      - The first `deploy:staging` makes a second version.
      - `status` says "A rollback now would go to <older version>".
      - `rollback` without `--yes` only prints the `cf workers deployments create … --dry-run` it would run.
      - With `--yes`, the older version serves 100%.
      - The smoke test passes.
    - Write the version IDs and times in NOTES.md, then `npm run deploy:staging` once more to go forward again.

11. **GitHub secrets.** Add these under Settings → Secrets and variables → Actions only **after** steps 3 and 4. The first deploy of each Worker must be by hand, because CI never holds the Worker secrets.
    - **Already there, from step 8:** `STEP08_TEST_DATABASE_URL` and `STEP08_TEST_ENTERPRISE_DATABASE_URL`.
    - **To deploy from CI:**
      - `CLOUDFLARE_API_TOKEN`: an API token for this account only, with Workers Scripts Edit, D1 Edit, Queues Edit, Workers KV Storage Read, Hyperdrive Read and Account Settings Read.
      - `CLOUDFLARE_ACCOUNT_ID`.
      - Without these two, the deploy jobs are skipped with a notice, not failed.
    - **Optional:**
      - `STAGING_SMOKE_MCP_TOKEN`, for the signed-in smoke checks.
      - `ANTHROPIC_API_KEY` and `STAGING_EVAL_MCP_TOKEN`, for the eval gate. The default minimum is 0.9; set the repository variable `EVAL_MIN_PASS_RATE` to change it.
      - Access tokens last about an hour, so refresh the two token secrets right before a release.
    - **Approval:** under Settings → Environments → `production`, add yourself as a required reviewer, so production waits for you.

12. **Finish NOTES.md, then push and tag:**
    - Fill in `## Deploy and what I saw` and `## Screenshots`.
    - Add the defence video link under `## Project defence`. This is a milestone step.
    - Write your three lines under `## Reflection`.
    - Commit and push in GitHub Desktop. Make sure no local `npm test` is running, because CI uses the same test branches.
    - Wait for **Actions → step-18 tests and deploy** to turn green.
    - Tag `step-18-done` and push the tag.

## Final verification

- **`npm run typecheck`: passed.** It covers skills, widgets, `cf workers types`, the Worker `tsc` and `tsc -p widgets`.
- **`npm run check:architecture`: all 10 rules hold.** A rule 11 (resource names only from `src/environment.ts`) is *proposed* in ARCHITECTURE.md, not added to the script. A rule and its code never change together.
- **Full `npm test` (test pair C): 61 files, 1,283 tests, all passed** (666 s).
  - That includes the 5 new files: environments 12, environment-queues 5, smoke 8, release 15, ci-workflow 9.
  - The output has the same harmless `uncaught exception` lines as step 17 (deliberately invalid Workflow runs in miniflare). They fail no test.
- **Dry-run builds:** `cf build --mode staging` and `--mode production`, each followed by `cf deploy --prebuilt --dry-run`, both succeed. Each binds only its own environment's resources.
- **Planted bugs 19 to 22** ([TENANCY.md](TENANCY.md)): a shared KV ID, queue names matched by suffix, the smoke test without its origin check, and CI deploying without `needs: test`.
  - Each was caught: 1, 3, 1 and 1 tests red.
  - Each file was restored from a copy and checked with `cmp`.
- **Not done here, on purpose:**
  - no deploy;
  - no `cf workers secrets update`;
  - no commit or push;
  - no read or print of `.dev.vars`, `.env.neon` or the secrets file.
  - `.dev.vars` and `.env.neon` were only loaded by the scripts. One check printed which variable names were set, never a value.
