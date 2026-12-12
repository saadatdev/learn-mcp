Live MCP URL: https://learn-mcp-step-12.saadat-mcp.workers.dev/mcp


# Step 12 notes: background bulk imports with Queues

**Tooling:** step 12 was built and deployed on Wrangler (`wrangler.jsonc`), like steps 1 to 11; the move to the `cf` CLI and `cloudflare.config.ts` happens in step 13, when it copies this step.

[HANDOFF.md](HANDOFF.md) records what was built in each prompt, the test runs, and what is left to do by hand. [TENANCY.md](TENANCY.md) has the isolation record, including step 12's section.

## Databases and resources

| What | Name | Notes |
|---|---|---|
| Worker | `learn-mcp-step-12` | deploys beside steps 1 to 11; it is the queue's producer AND both consumers |
| Queue | `learn-mcp-step-12-order-imports` → binding `ORDER_IMPORTS` | batches of up to 5 messages (50 CSV rows each), 5 s wait, 3 retries, 2 consumers at once at most |
| Dead-letter queue | `learn-mcp-step-12-order-imports-dlq` | gets a message after its 4th failed delivery; its consumer marks the rows failed |
| Durable Object | class `UserState` → binding `USER_STATE` | from step 11: drafts and the write rate limit |
| D1 (sign-in, tenant registry) | `learn-mcp-step-12-auth` | its own; starts empty |
| Shared business database | Neon project `stockroom-shared-2`, branch `step-12` (`ep-restless-term`) | new, empty project: all 12 migrations applied, seeded per user after sign-in; dev: `step-12-dev` (`ep-red-night`); tests: `step-05-test` in the old project |
| Dedicated (enterprise) database | Neon `stockroom-enterprise`, branch `step-12` (`ep-raspy-bread`) | dev: `step-12-dev` (`ep-weathered-tooth`); tests: `enterprise-test` |
| Hyperdrive | `learn-mcp-step-12` → `HYPERDRIVE`; `learn-mcp-step-12-enterprise` → `HYPERDRIVE_ENTERPRISE` | `mcp_connector`, verify-full with Neon's CA, caching off |
| KV (settings cache) | `learn-mcp-step-12-cache` → `CACHE` | keys `org:<orgId>:settings` only |

**New migration:** `0012_order_imports.sql`: tables `imports` and `import_rows` (forced row-level security, the one tenant policy), and `orders.import_id` + `orders.import_row` with a unique key per company. Applied to `step-12` and `step-12-dev` in both projects.

## What step 12 added

A tool call has to answer within seconds, but importing hundreds of orders takes longer, and a failure halfway through must not lose track of which rows went in. So the work is split:

- **`bulk_import_orders`** (admins only) checks the CSV's size and header, records the import in Neon, splits the rows into batches of 50 and sends one queue message per batch. It returns the import ID straight away, before any order exists.
- **The queue consumer** (the same Worker's `queue()` handler) writes each batch in one transaction: valid rows become orders at the catalog price, bad rows are recorded with a reason (unknown customer or product, bad date, bad quantity), and the import moves from queued to running to finished.
- **`get_import_status`** shows rows imported, rows failed with reasons (the first 10, then counts by kind) and whether it has finished. It shows only the signed-in user's own imports.
- **Retries:** delivery is at least once, so a batch may arrive twice. Rows already recorded are skipped, and the database refuses a second order for the same import row. Platform errors (database or network) are retried with a growing delay; bad data is never retried, because it would fail the same way every time. After 4 failed deliveries a batch goes to the dead-letter queue, whose consumer marks its rows failed so the import still finishes.

## File uploads (looking ahead)

Today the CSV travels as text inside the tool call, so it passes through the model's context. That is why the limits are 1,000 rows and 100,000 characters. Once clients support MCP's File Uploads extension, `bulk_import_orders` would change like this:

1. The tool takes no CSV. It returns an upload target instead: a short-lived pre-signed URL to Cloudflare R2, for the key `org:<orgId>:imports/<importId>.csv`. The company comes from the verified token, like every key in this server (`tenantKey()`).
2. The client sends the file straight to R2 over HTTPS, so the bytes never pass through the model, and the row limit can grow a lot.
3. When the upload completes, an R2 event notification (or a second call) puts one message on the queue. The consumer then reads the file from R2 in pieces and queues the batches itself, in the same tenant envelope. Everything after that (the re-checks, idempotent rows, status) stays as it is.
4. The R2 bucket stays private. Only the Worker reads it, and a lifecycle rule deletes import files after a few days.

## Tenant isolation

- **Every queue message carries the tenant envelope** `{ orgId, userId, requestId }`, built from the verified request, and nothing about rights (no role, no tier). The schema is strict: an envelope with a role in it is refused.
- **Before every batch the consumer re-checks** the user's membership and role in D1. Then it checks, inside the company's own transaction under row-level security, that the import belongs to that company and was started by that user. A message can't write into another company's import, or into another company at all.
- **Removed or demoted mid-import:** the import is marked `refused` with the reason, and the remaining batches write nothing. Orders from batches that ran before the change stay.
- **What the tests show** (`test/import-consumer.test.ts`, `test/import-tool.test.ts`, the data matrix):
  - another company's admin who puts A's import ID in their own envelope finds nothing and writes nothing, in either company;
  - a message naming A's company with another company's user is ignored (not even recorded as a refusal);
  - A's rows naming B's customers fail as "unknown", exactly like ones that exist nowhere;
  - an enterprise company's import is written only to its own database;
  - a user removed mid-import, and a user demoted to member mid-import: batch 1's 50 orders stay, the rest are refused;
  - another member of the same company can't see an admin's import;
  - `imports` and `import_rows` are in the data matrix (forced row-level security, no cross-company writes), and `get_import_status` is called as A, B and C.
- **Planted bugs** (TENANCY.md): ignoring the user re-check turned 3 tests red; skipping the "who started it" check turned 1 red.
- The whole suite passes: **46 files, 876 tests.**

## Deploy and what I saw

- **Deploy:** `npm run build`, then `npx wrangler deploy --secrets-file ..\..\_command-center\step12.secrets` (secrets file outside the repo, deleted afterwards). Wrangler listed the Worker as **producer** for `learn-mcp-step-12-order-imports` and **consumer** for it and for `learn-mcp-step-12-order-imports-dlq`. `GET /mcp` without a token → **401**.
- **Users:** user 1 (my main account) in **Claude**, shared tier; user 2 (my second account) in **ChatGPT**, enterprise tier (set with `tenant:set-tier` before its seed). Both seeded with `db:seed` + `embed`.
- **Test:** the same 10-row CSV in both clients (`samples/orders-import.csv`), label `december-orders.csv`, then `get_import_status`.
  - **ChatGPT** ([chatgpt-import.png](chatgpt-import.png)): `bulk_import_orders` came back at once with "Import queued": 10 rows, 1 batch, status *Queued*. Seconds later ([chatgpt.png](chatgpt.png)) `get_import_status` showed **Finished: 10 rows, 7 imported, 3 failed, 0 pending**.
  - **Claude** ([claude-import.png](claude-import.png), [claude.png](claude.png)): Claude started the import and its first reply already reported **7 of 10 imported** (the queue had finished by the time it answered); `get_import_status` then confirmed it **finished, 7 of 10 imported**. Failed rows, numbered by CSV line (header = line 1): **row 5** unknown product ("Titanium drill bit set"), **row 7** quantity `0`, **row 9** quantity `ten`. Each import got its own ID in its own company's database (Claude `0d864780…`, ChatGPT `a16e5e8b…`).
  - The imported orders were priced at the catalog price; the CSV has no price column.

## Practice questions

Not done yet.

## Reflection

- **What I learned:** Splitting `bulk_import_orders` into a fast queue producer and a background consumer lets the tool answer in under a second while recording bad rows with reasons, and retries stay safe because each row is keyed by `(org_id, import_id, import_row)` with a dead-letter queue to finish stuck batches. Because a queue message runs later, I cannot trust it on its own and have to re-check the user's membership and admin role in D1 and ownership in Neon before every batch.
- **What was hard, and how I got past it:** A push to `main` started earlier steps' CI workflows and wiped the shared Neon test branches in the middle of my planted-bug test run, and tag pushes triggered every workflow too because GitHub ignores `paths` on tags. I added `branches: ["**"]` under `on: push:` in `.github/workflows/step-12-tests.yml` and re-ran the planted-bug tests once CI finished.
- **What I will learn next on my own:** I will learn how to upload large CSV files straight to a private Cloudflare R2 bucket through short-lived pre-signed URLs under MCP's File Uploads extension so file bytes never pass through the model's context.
