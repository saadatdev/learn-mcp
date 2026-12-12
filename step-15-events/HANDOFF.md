# Step 15 handoff

Prompts 1 to 5 were built into `step-15-events/` (see [BUILD-NOTES.md](BUILD-NOTES.md)). The test phase (prompt 6) is done: the step 14 `tasks/update` fix is ported, the new tests and planted-bug checks are in, and the CI workflow, [TENANCY.md](TENANCY.md), [NOTES.md](NOTES.md) and this handoff are written. Nothing is committed, pushed or deployed. The **For Saadi** list below is everything only you can do.

## For Saadi

Run each PowerShell command from `C:\Users\Admin\Desktop\hackathon\learn-mcp\step-15-events`, unless it says otherwise.

1. **Review, then commit in GitHub Desktop.** Nothing was committed, pushed or deployed.
   - **One file is outside the step folder:** `.github/workflows/step-15-tests.yml`. It uses the concurrency group `neon-test-branches` and the `STEP08_*` secrets, and `branches: ["**"]` keeps tag pushes from starting it.
   - **`BUGS.md` and `REVIEW.md`** came from a separate read-only "second-AI review" (8.0/10). In a later round, items 1 to 7 and 10 to 12 were fixed in `src/events`, `src/tools/list-recent-events.ts`, `src/tools/manage-members.ts`, `src/auth/members.ts` and `src/state/user-state.ts`. Each one is marked **Fixed** in `BUGS.md` with its files, and each has a test that fails without it. Items 8, 9 and 13 to 15 are marked **Known limitation**, with the reason. `REVIEW.md` is unchanged.
   - **Already done for you (by the build):**
     - `0015_events.sql` is applied to `step-15` and `step-15-dev` in both `stockroom-shared-2` and `stockroom-enterprise-2`.
     - The D1 auth migrations are applied locally and remotely.
     - Every Cloudflare resource in `cloudflare.config.ts` exists: D1, KV, both Hyperdrive configs, and all four queues. The Workflow and the `EventHub` Durable Object are created by the deploy.

2. **Sign in to `cf` if needed:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-15-events
   npx cf auth login
   ```

3. **Create the secrets file outside the repo:**
   ```powershell
   $b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "BETTER_AUTH_SECRET=" + (($b | % { $_.ToString("x2") }) -join "") | Set-Content -Encoding ascii -NoNewline ..\..\_command-center\step15.secrets
   ```
   `..\..\_command-center\step15.secrets` is `C:\Users\Admin\Desktop\hackathon\_command-center\step15.secrets`, outside git.

4. **Build and deploy, then check that `/mcp` answers `401`:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-15-events
   npm run build; if ($?) { npx cf deploy --secrets-file ..\..\_command-center\step15.secrets }
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-15.saadat-mcp.workers.dev/mcp
   ```
   - **Expected:**
     - `cf deploy` publishes `learn-mcp-step-15` with these bindings: `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `CACHE`, `ORDER_IMPORTS`, `EVENTS`, `SALES_REPORTS` and `AI`;
     - the Durable Objects `UserState` and **`EventHub`** (new), and `SalesReportWorkflow`;
     - consumers on the two events queues;
     - `curl.exe` prints `401`.
   - Delete the secrets file once the screenshots are done:
     ```powershell
     Remove-Item ..\..\_command-center\step15.secrets
     ```

5. **Connect two users** to `https://learn-mcp-step-15.saadat-mcp.workers.dev/mcp`:
   - **User 1 in Claude** (shared tier, for example `saadatbbaig43@gmail.com`)
   - **User 2 in ChatGPT** (enterprise tier, for example `saadatbbaig43+enterprise@gmail.com`)

   Each signs up in the new D1 database and becomes the admin of their own company.

6. **Seed both companies** after both clients have connected. Run `set-tier` before user 2's seed.
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run embed -- step --email <user1 email> --policies company-a
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   npm run embed -- step --email <user2 email> --policies company-b
   ```

7. **Watch the live logs in a second terminal** while you run the prompts. They show subscriptions and webhook deliveries, never payloads or secrets:
   ```powershell
   npx cf observability tail --worker learn-mcp-step-15
   ```

8. **Client test prompts. Run both, in Claude AND in ChatGPT.**
   - **Claude has no Events support yet**, per the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) checked on 2026-12-12. So in Claude you trigger each event with a tool and confirm it arrived with `list_recent_events`, the fallback.
   - **ChatGPT supports webhook delivery only.** It may subscribe by itself: look for `events_subscribed` and `event_delivery` lines in the tail. Either way, `list_recent_events` confirms the same event, with the same `eventId`.

   **Prompt 1 (`order.created`): create an order, then confirm the event arrived.**
   ```text
   Create an order for dawood@dawoodsons.example: 1 × "Copper wire 2.5mm (90m coil)", dated today. Then call list_recent_events and show me the newest order.created event: its eventId, order number, customer name, total and lines. Confirm the order number matches the order you just created, and tell me which tool its nextStep suggests.
   ```
   - **Expected:**
     - `create_order` returns a new `INV-…` number;
     - `list_recent_events` shows an `order.created` event at the top, with the same `orderNo`, the customer **name** only (no email or city), the total and `lines: 1`;
     - its `nextStep` suggests `get_order` or `list_orders`.

   **Prompt 2 (`sales.threshold_reached`): cross a target, then follow the event to a chart and a report task.**
   ```text
   Set our monthly revenue target to 20000 with update_company_playbook. Then create an order for dawood@dawoodsons.example: 2 × "Copper wire 2.5mm (90m coil)", dated 2024-01-15 (a month with no other sales). Then call list_recent_events with name sales.threshold_reached and show me the event. Follow its nextStep: show January 2024 with get_sales_summary as a chart, and offer to start generate_sales_report for 2024-01 (don't approve it).
   ```
   - **Expected:**
     - the order's total (about 23,000 at the catalog price) takes January 2024 from 0 to above 20,000;
     - `list_recent_events` shows one `sales.threshold_reached` event: `{ month: "2024-01", total: …, threshold: 20000, orderNo: <that order> }`;
     - the model then shows the **SalesChart** widget, and can start the report (the `TaskStatus` widget).
     - Running prompt 2 again in the same month gives **no** second event, because it fires once per month and target.
   - Afterwards, put your real target back with `update_company_playbook`, or clear it with `null`.

9. **Save screenshots in `step-15-events/`**, cropping any private emails or tabs:
   - `claude-order-event.png`: Claude showing `list_recent_events` with the new `order.created` event
   - `claude-threshold.png`: Claude showing the `sales.threshold_reached` event and the SalesChart widget
   - `claude.png`: your best single Claude screenshot of an event being received (the checklist names this file)
   - `chatgpt-order-event.png`: ChatGPT showing the `order.created` event
   - `chatgpt-threshold.png`: ChatGPT showing the threshold event and the chart
   - `chatgpt.png`: your best single ChatGPT screenshot (the checklist names this file)

10. **Record the project defence.** Step 15 is a milestone. It runs up to five minutes and shows four things:
    - it works;
    - one tool end to end (`list_recent_events` is a good one);
    - one tenant-isolation decision (one `EventHub` per company, with the user checks inside it);
    - one change you made.

    Put the link in `NOTES.md` under `## Project defence`.

11. **Finish `NOTES.md`, then push and tag:**
    - Fill in `## Deploy and what I saw`: the `401`, the order numbers, what each client showed, and whether ChatGPT subscribed.
    - Write your three lines under `## Reflection`, left empty for you.
    - Commit and push in GitHub Desktop. Make sure no local `npm test` is running when you push.
    - Wait for **Actions → step-15 tests** to turn green.
    - Tag `step-15-done` in GitHub Desktop and push the tag.

---

## Summary of tester work

- **Port of the step 14 fix:** `src/tasks/protocol.ts` and `src/tasks/report-tasks.ts`, copied from step 14 (see `step-14-tasks/BUGS.md`, "Fixed"). These are the only `src/` changes. Step 14's tester test changes came with them, so the fix stays covered here:
  - `test/report-tasks.test.ts` and `test/task-mapping.test.ts`;
  - `eraWithCapabilities` in `test/mcp.ts`;
  - `cf-connecting-ip` in `test/oauth.ts`;
  - the task SQL in `test/query-check.test.ts` and `test/sales-sql.test.ts`.
- **New tests:**
  - `test/events-unit.test.ts` (127 tests): the catalog, `isPublicAddress`, `checkCallbackUrl` (with DoH stubbed), secrets, the Standard Webhooks reference vector, `post`, `verifyEndpoint`, and the queue message schema.
  - `test/events.test.ts` (45 tests): through `/mcp`, the hub and the consumer, with DNS and webhook endpoints stubbed and the relay's queue messages captured. It covers the protocol and cursors, `list_recent_events` paging, the outbox (rollback, envelope, threshold once per month and target), isolation (companies on both tiers, users, borrowed cursors, the hub), subscribe rules, the end-to-end signed delivery, duplicate delivery, forged messages, DNS rebinding, retries, 413 and the DLQ, and removed and demoted subscribers.
  - `test/for-tenant-only.test.ts`: two new rules (only `hub.ts` sends to `env.EVENTS`, only `outbox.ts` inserts into `events`), and a check that both rules match their own file.
- **Planted bugs 13 to 15** ([TENANCY.md](TENANCY.md)). Each turned tests red, was reverted, and `git diff -- src/events` was empty afterwards:
  - **13:** the consumer ignores its re-check (2 red);
  - **14:** the subscription id without the user (1 red);
  - **15:** `some` instead of `every` for DNS addresses (5 red).
- **Review fixes** (`BUGS.md` 1 to 7 and 10 to 12): each new or changed test was shown to fail with its fix undone. There were two runs: 29 tests went red with 13 fixes undone together, then 2 more with the canonical-URL and dual-signing fixes undone alone. The suite is green again with the fixes in place.
- **CI:** `.github/workflows/step-15-tests.yml`.
- **Docs:** [TENANCY.md](TENANCY.md) now starts from step 14's final version and adds step 15's section, plus [NOTES.md](NOTES.md) and this handoff.

## Final verification

- `npm run typecheck`: **passed** (skills, widgets, `cf workers types`, Worker `tsc` and `tsc -p widgets`).
- `npm test` against test pair A: **52 test files passed (52), 1,144 tests passed (1,144)**, in about 8 minutes 10 seconds (after the review fixes; before them: 1,122 tests).
