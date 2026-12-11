# Step 12 handoff

Built by Claude from the README's prompts 1 to 7, one after another. Nothing is
committed, pushed or deployed. The "For Saadi" list is everything only you can do.

## For Saadi

Things only you can do. Run each command in PowerShell from
`C:\Users\Admin\Desktop\hackathon\learn-mcp\step-12-queues`, unless it says otherwise.

1. **Review, then commit in GitHub Desktop.** Nothing was committed, pushed or deployed by me.
   - **One file is outside the step folder:** `.github/workflows/step-12-tests.yml`, the CI. It uses the same concurrency group as the step 08 to 11 workflows (`neon-test-branches`) and reuses the `STEP08_*` secrets, so there's nothing to add on github.com.
   - **Also new:** `samples/orders-import.csv`, the screenshot CSV (below).
   - **Already done for you:**
     - all 12 Neon migrations are applied to `step-12` and `step-12-dev` in `stockroom-shared-2`, and migration 0012 to both enterprise branches;
     - `mcp_connector` has its passwords on all four branches, and pgvector works on the new project;
     - the remote D1 `learn-mcp-step-12-auth` has both auth migrations;
     - the KV namespace, both Hyperdrive configs (verify-full, caching off) and both queues exist and are in `wrangler.jsonc`.

2. **Don't push a commit or a tag while my tests, or yours, are running.**
   - Every push to your fork starts the step 08 to 11 workflows. **A tag push starts all of them, whatever the paths,** because GitHub ignores `paths` for tags.
   - They all wipe the same two Neon test branches. Your 19:37 UTC push to `main` wiped them in the middle of my planted-bug run, which I then had to repeat. Your step-11 CI failure at 15:50 on the 11th was most likely the same kind of collision.
   - The new step-12 workflow has `branches: ["**"]`, so tag pushes don't start it.
   - If you like, add the same line to the step 08 to 11 workflows: under `on: push:`, `branches: ["**"]`. I didn't touch earlier steps' files.

3. **Create the secrets file** (your one-liner, run from this folder):
   ```powershell
   $b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "BETTER_AUTH_SECRET=" + (($b | % { $_.ToString("x2") }) -join "") | Set-Content -Encoding ascii -NoNewline ..\..\_command-center\step12.secrets
   ```
   `..\..\_command-center` is `C:\Users\Admin\Desktop\hackathon\_command-center`, which is outside the repo.

4. **Deploy (build first).** I checked the build with `wrangler deploy --dry-run`: bindings `USER_STATE`, `CACHE`, `ORDER_IMPORTS` (queue), `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`, and the vars `WRITE_LIMIT` and `WRITE_WINDOW_SECONDS`.
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-12-queues
   npm run build; if ($?) { npx wrangler deploy --secrets-file ..\..\_command-center\step12.secrets }
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-12.saadat-mcp.workers.dev/mcp
   ```
   - **What to expect:**
     - the deploy output lists the Worker as **producer** for `learn-mcp-step-12-order-imports` and **consumer** for both queues;
     - the first deploy also creates the `UserState` Durable Object class (migration `v1`);
     - the `curl` line should print `401` (no token).
   - Keep the secrets file until the screenshots are done, then: `Remove-Item ..\..\_command-center\step12.secrets`.

5. **Connect two users.** Add `https://learn-mcp-step-12.saadat-mcp.workers.dev/mcp` as a custom connector:
   - **user 1 in Claude** (will be shared tier);
   - **user 2 in ChatGPT** (will be enterprise tier).

   The D1 is new, so both sign up again, and each is the owner, and so an admin, of their own company. Only admins can import.

6. **Seed both companies, only after both clients have connected.** The scripts find each company by the user's email, and `set-tier` must run before user 2's seed.
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run embed -- step --email <user1 email> --policies company-a
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   npm run embed -- step --email <user2 email> --policies company-b
   ```

7. **The screenshots: an import started, then its status with failed rows.** Do this in both clients, as two separate messages.

   **Message 1 (starts the import):**

   ````text
   Import these orders into my company with bulk_import_orders, label "december-orders.csv". Pass the CSV exactly as it is, without fixing or removing any rows:

   ```
   order_date,customer_email,product,quantity
   2026-12-01,bilal@bilalhardware.example,Hex nut M8 (box of 100),12
   2026-12-01,dawood@dawoodsons.example,Copper wire 2.5mm (90m coil),3
   2026-12-02,fatima@fatimapaints.example,Emulsion paint white 4L,8
   2026-12-02,hassan@hassantools.example,Titanium drill bit set,2
   2026-12-03,javed@javedhome.example,Wall plugs 8mm (pack of 100),5
   2026-12-03,karim@karimsanitary.example,PPR pipe 25mm (4m),0
   2026-12-04,accounts@ghanisupplies.example,Wood screws 4x40 (box of 200),6
   2026-12-04,info@evergreenplumbing.example,PPR pipe 25mm (4m),ten
   2026-12-05,bilal@bilalhardware.example,Steel hex bolt M8x50 (box of 100),4
   2026-12-05,dawood@dawoodsons.example,Wood screws 4x40 (box of 200),10
   ```
   ````

   (The same CSV is in `samples/orders-import.csv`.)

   - **Expected:** `bulk_import_orders` answers at once: *"Import <id> ("december-orders.csv") queued: 10 rows in 1 batch. Nothing is imported yet."*

   **Message 2 (send it about 10 seconds later):**

   ```text
   Check the status of that import with get_import_status. If it isn't finished, wait a few seconds and check again until it is. Then tell me how many orders were imported and list every failed row with its reason.
   ```

   - **Expected:** status **finished**, **7 imported, 3 failed**:
     - **Row 5:** `Unknown product: no product named "Titanium drill bit set" in your company's catalog.`
     - **Row 7:** `Bad quantity: quantity "0" must be a whole number from 1 to 10000.`
     - **Row 9:** `Bad quantity: quantity "ten" must be a whole number from 1 to 10000.`
   - Rows are numbered by their line in the CSV, and the header is line 1.
   - The 7 new orders get the next numbers in each company (`INV-1122` to `INV-1128` on fresh demo data). Ask `List my 10 most recent orders` if you want to see them.
   - **If the first status says "queued" or "running":** that is the queue at work (a batch can wait up to 5 seconds). Just ask again.

8. **Where to see the queues in the Cloudflare dashboard:**
   - **Storage & databases → Queues** lists `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`.
   - Open `learn-mcp-step-12-order-imports`:
     - **Metrics:** messages sent and delivered, the backlog, consumer concurrency;
     - **Settings / Consumers:** the Worker `learn-mcp-step-12` with batch size 5, 3 retries and the DLQ.
   - The **DLQ** should stay empty. A message only lands there after 4 failed deliveries (a database or network error, never a bad row). Its consumer then marks those rows "Not processed" in the import.
   - **From the terminal:** `npx wrangler queues info learn-mcp-step-12-order-imports` (read-only).
   - **The consumer's own log lines** (`import_batch`, with company, import ID, batch and outcome; never row data): **Workers & Pages → `learn-mcp-step-12` → Logs**, or `npx wrangler tail learn-mcp-step-12`.
   - Menu names move around; if these differ, search the dashboard for "Queues".

9. **Save the screenshots in this folder:** `claude.png` and `chatgpt.png`, each showing the import being started **and** its status with the failed rows. Crop anything private.

10. **Check CI after you push:** **Actions → step-12 tests** should be green (46 files, 876 tests locally).

11. **NOTES.md:**
    - fill in "Deploy and what I saw";
    - fill in "What the tests show" under Tenant isolation, if you want it in your own words (I filled it in);
    - write your Reflection under the last heading (it's empty for you).

12. **Tag `step-12-done`** in GitHub Desktop (**History** → right-click the commit → **Create Tag…** → **Push origin**), with no local tests running (point 2), and update the submission form.

13. **Decide on the choices I made**, explained under each prompt. Say if you want any changed:
    - **Admins only can import** (Prompt 4); `create_order` stays open to members.
    - **No price column in the CSV** (Prompt 4): imports use the catalog price, like `create_order`.
    - **A refused import stays refused** (Prompt 5), even if the user is made admin again. They start a new import for the remaining rows.
    - **The DLQ consumer also re-checks the user** (Prompt 5). If the user is gone, it marks the import refused rather than marking rows failed.

---

## Prompt 1: copy step 11 and set up step 12

- **Copied:** 180 files from `step-11-durable-objects/` (git's list of tracked and untracked files, so nothing git-ignored).
  - **Skipped:** the bootcamp's `README.md`, `NOTES.md`, `HANDOFF.md`, screenshots, `evals/last-run*`, `node_modules/`, `.wrangler/`.
  - The existing `.dev.vars` and `.env.neon` were left alone.
  - `step-11` was replaced with `step-12` everywhere else: the Worker name, `package.json`, the server name, `BETTER_AUTH_URL`, the D1, KV and Hyperdrive names, scripts and tests.
- **`compatibility_date`:** `2026-12-11`, today in UTC.
- **Neon (no branches or projects created).** Every host in `.env.neon` was checked against the Neon API:
  - **Shared: the NEW project `stockroom-shared-2` (`steep-mountain-69379122`).** `ep-restless-term` = `step-12`, `ep-red-night` = `step-12-dev`. Both were empty.
  - **Enterprise (`floral-queen-78417081`):** `ep-raspy-bread` = `step-12`, `ep-weathered-tooth` = `step-12-dev`.
  - **Tests:** still `ep-hidden-dawn` (`step-05-test`, old shared project) and `ep-delicate-math` (`enterprise-test`).
  - **`npm run db:migrate:all`:** **all 11 migrations applied** on both new shared branches (0001 to 0011). The enterprise branches already had them (0 applied, 11 already there).
  - **`npm run db:connector -- dev` and `-- step`:** `mcp_connector` logs in on all four with `bypassrls=false`, `superuser=false`, `createrole=false`.
  - **pgvector on the new project:** `vector` 0.8.7 is installed by migration 0008, a cosine distance query works, both HNSW indexes from 0009 exist, and the 303 demo rows from 0001 are loaded. On `step-12-dev` and `step-12`.
- **Cloudflare (all new, step 12's own):**
  - **D1 `learn-mcp-step-12-auth`** (`ff573478-…`), with auth migrations 0001 and 0002 applied locally and remotely.
  - **KV `learn-mcp-step-12-cache`** (`0461b849…`).
  - **Hyperdrive `learn-mcp-step-12`** (`d5bbf061…`): `mcp_connector@ep-restless-term`.
  - **Hyperdrive `learn-mcp-step-12-enterprise`** (`16ac46e2…`): `mcp_connector@ep-raspy-bread`.
  - Both Hyperdrive configs use verify-full with CA `3a148502…` and have caching disabled, checked with `wrangler hyperdrive get`. They were created through the masking script, so no password was printed.
  - `wrangler.jsonc` now has all four new IDs; none of step 11's are left.
- **Tests:**
  - **First run:** 139 failures, all `password authentication failed for user 'mcp_connector'` (28P01). Every run sets a new connector password on the shared test branches, so this means another run used the same branches at the same time. GitHub showed no Actions runs, and no test process was running afterwards; the likeliest cause is a step 11 run on your side while committing.
  - **Second run:** 795 passed and 3 skipped. `test/router.test.ts`'s setup hook seeds two companies and timed out at the default 10 s while the full suite loaded Neon. I gave it 120 s, as the other seeding hooks already have, in step 12's copy only.
- **Result:** `npm run typecheck` clean; `npm test` **43 files, 798 of 798** (795 in the full run, plus the router file's 12 of 12 on its own after the fix).

## Prompt 2: Queues in plain words, and the plan

### Queues in plain words

- **Producer:** code that puts messages on a queue. Here, the `bulk_import_orders` tool: it sends the rows and answers at once with an import ID.
- **Consumer:** code that takes messages off the queue later. Here, the same Worker's `queue()` handler. Cloudflare calls it in the background, not inside any user's request.
- **Batching:** the consumer gets several messages at a time (up to `max_batch_size`, or whatever arrived within `max_batch_timeout` seconds). One wake-up handles many messages, which keeps calls to Neon down.
- **At-least-once delivery:** every message is delivered **at least** once, and sometimes **more** than once (for example, if the Worker crashes after writing but before acknowledging). So every write must be **idempotent**: doing it twice has the same effect as doing it once.
- **Acknowledge and retry:** each message is either acknowledged (`ack()`: done, delete it) or retried (`retry()`: deliver it again later, optionally after a delay). An exception that escapes the handler retries the whole batch.
- **Dead-letter queue (DLQ):** after `max_retries` failed deliveries, the message moves to another queue instead of being lost. A DLQ with no consumer keeps messages for four days, then deletes them. So this server consumes its DLQ too: it marks those rows failed, and the import still finishes.

### The plan

- **Tools:**
  - `bulk_import_orders` (write, **admins only**) and `get_import_status` (read-only).
  - Admin-only because a bulk load of a company's order history is an admin's job. It also makes the **demotion** test meaningful (AGENTS.md: steps 12 to 16 test a removal *and* a demotion mid-run). Members can still create single orders.
- **The CSV:**
  - Header: `order_date,customer_email,product,quantity`, plus an optional `unit_price` column, in any order and any letter case. A blank price means today's catalog price; a historical price can be given.
  - Each line is one order with one line item.
  - **Limits:** at most 1,000 rows and 100,000 characters, because the CSV passes through the model's context (see "Looking ahead: file uploads").
  - Rows are numbered by their **line in the CSV** (the header is line 1), the same as a spreadsheet's row numbers.
- **Neon, migration `0012_order_imports.sql`:**
  - **`imports`:** one row per import, with `org_id`, `import_id`, `started_by`, `status` (queued, running, finished, refused or failed), `total_rows`, `total_batches`, `reason`, and the times.
  - **`import_rows`:** one row per processed CSV row, keyed `(org_id, import_id, row_no)`, with `outcome` (imported or failed), `order_no` and `reason`.
  - **`orders.import_id` and `orders.import_row`,** with a unique index on `(org_id, import_id, import_row)`.
  - Both new tables get forced row-level security with the same `tenant_isolation` policy as every business table.
  - **Grants to the connector:** `SELECT, INSERT` on both tables, plus `UPDATE` on only the status columns of `imports`.
- **The queues:**
  - `learn-mcp-step-12-order-imports` (producer and consumer in this Worker) and `learn-mcp-step-12-order-imports-dlq` (consumer in this Worker).
  - The settings are explained under Prompt 3.
- **The message,** one per batch of 50 rows: `{ v: 1, envelope: { orgId, userId, requestId }, importId, batch, rows: [{ row, values } | { row, problem }] }`.
  - The envelope is step 7's `TenantEnvelope`: who and which company, with no role and no tier, because those can change before the message is handled.
  - The rows are raw text. The consumer validates them.
- **The consumer, for each message:**
  1. **Parse it with Zod.** A malformed message is acknowledged and logged, because retrying can't fix it.
  2. **Find the company's database** from the D1 tenant registry (by company, not by user).
  3. **Load the import as that company,** under row-level security. If it isn't that company's import, or the envelope's user didn't start it, nothing is written: the message is acknowledged and logged.
  4. **Stop early if there's nothing to do:** the import is already finished, refused or failed (a duplicate delivery, or a batch after a refusal). The message is acknowledged.
  5. **Re-check the user right now** with `tenantFromEnvelope()`: still a member, and still an admin. If not, the import is marked **refused** with a reason, and this batch and every later one is acknowledged without writing.
  6. **Process the batch in ONE write transaction through `forTenant()`:**
     - lock the company's order numbers;
     - re-read the import's status `FOR UPDATE`;
     - skip rows already in `import_rows` (a redelivery);
     - validate each row (date, customer, product, quantity, price);
     - insert valid rows as orders, with `import_id` and `import_row`;
     - record every row's outcome in `import_rows`;
     - update the import's status.
  7. **Acknowledge.** A database or network error **retries** the message, with a growing delay.
- **Why it is idempotent:**
  - A retried message finds its rows in `import_rows` and skips them.
  - Even two copies running at once can't both insert: the order-number lock serialises them, and the unique index on `(org_id, import_id, import_row)` refuses a second order for a row.
  - Each batch is one transaction, so a crash leaves either the whole batch or none of it.
- **The DLQ consumer:** marks each of its message's unrecorded rows **failed** with "couldn't be processed after 4 attempts". The import then reaches `finished` instead of waiting forever. It writes only those failure records.
- **`get_import_status`:** the signed-in user's own imports only (`started_by` = the caller, in their company). It returns rows imported, failed and not processed; whether the import is finished; up to 10 failed rows with reasons; and, when there are more, a count per reason.

**Result:** no code change in this prompt. Same run as prompt 1.


## Prompt 3: the two queues and their settings

**Commands run (both done):**

```powershell
npx wrangler queues create learn-mcp-step-12-order-imports
npx wrangler queues create learn-mcp-step-12-order-imports-dlq
```

**Bound in `wrangler.jsonc` (`"queues"`), all in this one Worker:**

| Setting | Main queue | DLQ | Why |
|---|---|---|---|
| producer binding | `ORDER_IMPORTS` | none | only `bulk_import_orders` sends, and only to the main queue |
| `max_batch_size` | 5 | 10 | messages per `queue()` call. Each message is 50 rows and one Neon transaction, so 5 keeps a call well inside the Worker's time limit |
| `max_batch_timeout` | 5 s | 5 s | how long Cloudflare waits to fill a batch. A small import starts within 5 seconds instead of waiting for 5 messages |
| `max_retries` | 3 | 5 | a failing message is tried 4 times in all, then moved to the DLQ. The DLQ's consumer gets more tries because it is the last stop: it has no DLQ of its own |
| `retry_delay` | 10 s | 30 s | the default wait before a retry. The consumer sets its own growing delay per message (5, 10, 20 s, at most 60) |
| `dead_letter_queue` | `…-dlq` | none | where messages go after their last retry, instead of being lost |
| `max_concurrency` | 2 | 1 | at most 2 batches at once, so one big import can't take over the Neon branch's connections |

`wrangler types` added `ORDER_IMPORTS: Queue`. `src/index.ts` got the `queue()` handler, sending both queues' batches to `src/imports/consumer.ts` (a placeholder until prompt 5).

**Tests:** the run at the end of this prompt collided with the step-10 and step-11 CI runs on your fork, which wipe the same test branches (28P01 errors, missing flat-sales rows). That is not a code problem: I waited for CI to finish. The clean full run is recorded under Prompt 6, after prompts 4 to 6's code.

## Prompt 4: `bulk_import_orders`

**New files:**

- `db/migrations/0012_order_imports.sql`
  - `imports`: one row per import, with status `queued` → `running` → `finished`, or `refused` or `failed` with a reason.
  - `import_rows`: one outcome per CSV row, keyed by (company, import, row).
  - `orders.import_id` and `orders.import_row`, unique per company.
  - Forced row-level security with the one tenant policy on both new tables.
  - The connector may `SELECT, INSERT` both tables, and `UPDATE` only the progress columns of `imports` (status, reason, updated_at, finished_at); never DELETE or TRUNCATE.
  - Applied with `npm run db:migrate:all` to `step-12` and `step-12-dev` in both projects. The tests apply it to the test branches.
- `src/imports/csv.ts`: a small RFC 4180 CSV reader (quotes, commas inside quotes, CRLF, byte-order mark). It checks the size (100,000 characters, 1,000 rows) and the header (`order_date,customer_email,product,quantity`, in any order and any case), and numbers rows by their line in the file. A row with the wrong number of values becomes a failed row with a reason, not a refused file.
- `src/imports/messages.ts`: the message schema (strict, with the tenant envelope), `buildMessages()` (batches of 50), the queue names, and `IMPORTERS = ["admin"]`.
- `src/imports/start.ts`: records the import, then `sendBatch`es its messages (5 per call). If queueing fails, the import is marked `failed` with a reason. It is the only file allowed to send to the queue (`test/for-tenant-only.test.ts`).
- `src/imports/sql.ts`: all the import SQL, each statement with `org_id = $1`.
- `src/tools/bulk-import-orders.ts`:
  - input: `csv`, plus an optional `label`; no company or user;
  - rate-limited like every write;
  - the admin role is re-checked against D1 right before anything is recorded;
  - returns `importId`, `totalRows`, `batches` and `nextStep` at once;
  - annotations: `readOnlyHint` false, `destructiveHint` false, `idempotentHint` false, `openWorldHint` false.

**Decisions:**

- **Admins only.** One call can add 1,000 orders, so the right is narrower than `create_order` (members too). It also gives the demotion test something real to test.
- **No price column.** My prompt 2 plan had an optional `unit_price`. I dropped it: like `create_order`, an imported order is priced at the catalog price when it is written, never at a price from the file.
- **One row is one order of one product.**

## Prompt 5: the consumer and the dead-letter queue

**`src/imports/consumer.ts`, for each message:**

1. **Parse it.** A malformed message is acknowledged and logged.
2. **Re-check the user now:** `tenantFromEnvelope()` re-reads membership and role from D1.
3. **One `forTenant()` write transaction for the envelope's company:**
   - lock the import (`FOR UPDATE`): it must be this company's and this user's, or nothing is written, not even a refusal;
   - skip it if the import is already finished, refused or failed;
   - if the user lost the right, mark the import `refused` with the reason and stop;
   - otherwise skip rows already in `import_rows`, check the rest, insert one order per valid row (catalog price, the same per-company order-number lock as `create_order`) and one outcome per row, and move the status on.
4. **Acknowledge.** If anything threw, the transaction rolled back and the message is retried with delay `min(60, 5 × 2^(attempt−1))`.

**New helper:** `companyRoute(orgId)` in `src/tenant/context.ts`. It finds the company's database without a user, so a refusal can be recorded after the user was removed. It grants nothing: the ownership check still runs.

**Which errors retry, and which don't:**

- **Retried:** platform failures: a dropped connection, a statement timeout, D1 or Hyperdrive unavailable, a routing error. The transaction rolled back, so the retry starts clean.
- **Not retried (acknowledged):**
  - bad rows: recorded as failed, with a reason;
  - a malformed message;
  - a message whose import isn't its company's or its user's;
  - an import already finished, refused or failed;
  - a refusal. Retrying any of these would fail the same way forever.

**The DLQ consumer** runs the same checks, then records every row of the dead batch that has no outcome yet as failed ("Not processed: this row's batch failed 4 times on the server … Import this row again."), so the import still finishes.

**Retries are safe, keyed by import ID and row number:**

- rows already in `import_rows` are skipped;
- the lock on the import makes copies of one message take turns;
- `orders_org_import_row_key` makes a second order for the same row impossible.

## Prompt 6: `get_import_status`

`src/tools/get-import-status.ts`:

- **Input:** `importId`, optional. Without it, the caller's newest import.
- **Read-only:** `forTenant` in a READ ONLY transaction.
- **Whose imports:** `started_by` = the user from the token, in their company. Another member of the same company gets the same "no import with that ID" as for an ID that doesn't exist.
- **Returns:**
  - `status` and `finished`;
  - `totalRows`, `imported`, `failed` and `notProcessed`;
  - `reason`, if the import was refused or failed;
  - the first 10 `failures` with their rows and reasons, then `moreFailures` and `failuresByKind`, counted by the part of the reason before the colon: Unknown product, Bad quantity, Bad date, Unknown customer, Bad email, Wrong number of values, Not processed;
  - a one-paragraph text summary.
- **Annotations:** read-only, idempotent.

**Existing tests updated for the new tools and tables:**

- `tool-list` (26 tools);
- `rate-limit` (the new write);
- `for-tenant-only` (only `start.ts` sends to the queue);
- `sales-sql` (the new queries and the UPDATEs);
- `query-check` (the new reads, and `get_import_status`'s query for A's user);
- `roles` (the connector's rights, including the column-only UPDATE);
- `data-matrix` and `matrix-companies` (both new tables, write probes, marker imports, `get_import_status` as A, B and C);
- `normalized` and `sales-tools` (`orders` now has a foreign key to `imports`).

**New tests:**

- `test/import-csv.test.ts`: the reader, the messages and the row rules;
- `test/import-consumer.test.ts`: the consumer, isolation, removal and demotion mid-import, retries, the DLQ;
- `test/import-tool.test.ts`: both tools through /mcp, including an import end to end through Miniflare's real queue.

**Result after prompts 4 to 6 (run with CI idle):** `npm run typecheck` is clean, and `npm test` gives **46 files, 876 tests, all passing** (798 before this step). The first full run had 3 failures, all expected changes and none of them bugs:

- 2 tests counted `orders`' foreign keys, and `orders` now has one to `imports`;
- 1 test expected Miniflare's `getQueueResult` to report the retry delay, which it doesn't. The delay schedule is tested through `retryDelay()` instead.

## Prompt 7: everything but the deploy

- **CI:** `.github/workflows/step-12-tests.yml`.
  - It is a copy of step 11's, in the same `neon-test-branches` concurrency group, with the `STEP08_*` secrets.
  - It also has `branches: ["**"]`, so tag pushes don't start it.
- **Dry-run deploy** (`npm run build`, then `wrangler deploy --dry-run`): it builds. All bindings resolve, including the `ORDER_IMPORTS` queue.
- **The sample CSV:** `samples/orders-import.csv`, 10 rows. Expected: 7 imported; 3 failed (row 5 unknown product, row 7 quantity 0, row 9 quantity "ten").
- **The client prompts, and where to see the queue and the DLQ:** in "For Saadi", points 7 and 8.
- **TENANCY.md:** a step 12 section, plus planted bugs 5 and 6. Each was run and then removed, and the code is back to the version that passed 876/876:
  - **Bug 5:** the consumer ignores the user re-check. 3 tests turned red: removed mid-import, demoted mid-import, and the DLQ re-check.
  - **Bug 6:** no "who started it" check. 1 test turned red: the forged user inside the right company. The cross-company test stays green by design, because row-level security still hides the other company's import.
  - **The first bug-6 run doesn't count:** your push to `main` at 19:37 UTC started the step 08 to 11 workflows. They wiped the test branches mid-run (`relation "imports" does not exist`, in 12 tests). I waited for CI to go idle and ran it again.
- **NOTES.md:** it starts with the live URL line, has the file-uploads section (a pre-signed upload to R2 under `org:<orgId>:imports/<importId>.csv`) and the isolation results, and ends with an empty `## Reflection` for you.
- **Not done:** the deploy, which is yours (For Saadi, point 4).

### Open: the bootcamp moved to the `cf` CLI while this step was being built

Your "sync with bootcamp" merge (`c551967`) changed two things:

- **AGENTS.md:** every step now uses Cloudflare's `cf` CLI with a typed `cloudflare.config.ts`, built with the Vite plugin. A step copied from a `wrangler.jsonc` step is converted with `cf migrate`, which refuses to run until the plain copy is committed.
- **Step 12's README:** prompt 3 now asks for `cf queues create` and `cloudflare.config.ts`, and prompt 7 for `npx cf queues metrics get`.

Step 12 is built and tested on Wrangler, like steps 1 to 11.

**Decided (Saadi):** step 12 stays on Wrangler and is deployed with the commands above. The move to `cf` happens when step 13 copies this step, following AGENTS.md's "Copying a step". NOTES.md says so.
