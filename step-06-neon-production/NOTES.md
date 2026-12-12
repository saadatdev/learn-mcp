Live MCP URL: https://learn-mcp-step-06.saadat-mcp.workers.dev/mcp

# Step 06 notes: production data access on Neon

## Branches and roles

| Neon branch | What uses it | Logged in as |
| --- | --- | --- |
| `step-06` (production) | the deployed Worker, through Hyperdrive; `npm run db:migrate:step` | `mcp_connector` (Worker), `neondb_owner` (migrations) |
| `step-06-dev` | `npm run dev`; `npm run db:migrate:dev` | `mcp_connector` (dev), `neondb_owner` (migrations) |
| `step-05-test` (shared with step 05) | `npm test`, which wipes it on every run | `mcp_connector` (Worker under test), `neondb_owner` (setup) |

The **owner role** (`neondb_owner`) runs migrations and seed scripts and owns the schema.

The **connector role** (`mcp_connector`, migration `0005_connector_role.sql`) is the only role the Worker uses:
- It reads the six business tables the tools read, and inserts orders and order lines.
- It has no UPDATE, DELETE or TRUNCATE, and no CREATE in any schema.
- It can't read `schema_migrations` or the 1NF/2NF staging tables.
- It has **no BYPASSRLS**, and `test/roles.test.ts` fails if that ever changes.

**Why the role is made in SQL.** A role created in the Neon console or API joins `neon_superuser` and gets BYPASSRLS, which skips every row-level security policy. I checked the owner on `step-06-dev`:
- `rolbypassrls = true`, and it is a member of `neon_superuser`.
- So `FORCE ROW LEVEL SECURITY` will **not** restrict `neondb_owner` on Neon, and row-level security protects the connector only.

That's why the Worker must never connect as the owner.

**The password is never committed.** The migration creates the role without one.
- `npm run db:connector -- dev|step` sets it from `CONNECTOR_PASSWORD_DEV` or `CONNECTOR_PASSWORD_STEP` in `.env.neon`, then logs in as the connector to prove it has no BYPASSRLS.
- `npm run dev` and `npm run hyperdrive:create` build the connector's connection string from those same values. The tests set a fresh random password on their branch on every run.

## What pooling changes

Without Hyperdrive, every tool call opens a new connection to Neon:
- a TCP connection and a TLS handshake;
- a SCRAM login, which is several round trips to Singapore;
- and it holds one of Neon's limited connection slots while it runs.

Many short calls at once can exhaust the slots and make each call slow.

**Hyperdrive** keeps a pool of connections to Neon already open, near the database.
- The Worker still creates a new `pg` Client for every call and closes it afterwards, because a Worker can't keep sockets between requests.
- That Client now only reaches Cloudflare's nearby Hyperdrive, which lends it a warm connection for the length of one transaction.
- Neon sees a few long-lived connections instead of one per call.

**The catch:** the connection a call borrows was used a moment ago by another request, possibly for another company, and will be lent to another next.
- So nothing may be left on it. In particular, the company can't be set for the session.
- `forTenant()` sets it with `set_config('app.tenant_id', $1, true)`. The `true` makes the setting transaction-local: it disappears at COMMIT or ROLLBACK, and the connection goes back clean.
- `test/tenant.test.ts` shows both cases on one connection: the transaction-local setting is gone after COMMIT, and a session-level `set_config(..., false)` is still there for the next transaction, which is the leak.
- For the same reason, `statement_timeout` is set with `SET LOCAL` inside each transaction. Poolers drop connection-level options.

Locally, `npm run dev` and the tests don't go through Hyperdrive. Wrangler connects the `HYPERDRIVE` binding straight to a Neon branch, so pooling and caching only happen in the deployed Worker.

## Why Hyperdrive's query caching is off (book lessons 19.9 and 19.10)

Hyperdrive can cache the results of read queries. Its cache key is the query text and its parameters. It never sees `app.tenant_id`, which lives inside the transaction.
- From prompt 6, row-level security filters rows by `app.tenant_id`. A query that leaves the company to row-level security therefore reads *exactly the same* for every company, for example `SELECT * FROM orders ORDER BY order_date DESC LIMIT 20`.
- Company A runs it and Hyperdrive caches A's rows. Company B runs the same text within the cache lifetime and gets **A's cached rows**, without the database ever being asked. Row-level security can't help, because the query never reaches it.
- Our tools also put the company in `$1`, which would separate the cache keys. But the safety of every company's data mustn't depend on every query remembering that. So caching is turned off with `--caching-disabled`, the same rule as "no rows in a cache that doesn't know the company".

## TLS to Neon

Hyperdrive connects to the branch's **direct** host (it does the pooling, so it must not sit behind Neon's pooler).
- It uses `--sslmode verify-full` with Neon's root CA, ISRG Root X1, uploaded with `wrangler cert upload certificate-authority`. That makes it check both Neon's certificate and its host name.
- There is no `sslmode` in the connection string Hyperdrive is given.
- Locally and in the tests, `pg` itself does TLS with `sslmode=verify-full`, as in step 5.

**Result (2026-12-08): `verify-full` works.** Hyperdrive accepted Neon's certificate on the first try, so there was no fallback to `--sslmode require` and there is no known TLS risk to record. `npx wrangler hyperdrive get ec113a75079e404088909d3a885d9039` shows:

| Setting | Value |
| --- | --- |
| Name | `learn-mcp-step-06` |
| Origin | `ep-rough-butterfly-biaoi9z6.c-5.ap-southeast-1.aws.neon.tech:5432/neondb`, the `step-06` branch's **direct** host |
| User | `mcp_connector` |
| `mtls.sslmode` | `verify-full` |
| `mtls.ca_certificate_id` | `3a148502-4ff2-47d1-a4e6-5d6df2cfe610` (ISRG Root X1, uploaded as `neon-isrg-root-x1`) |
| `caching.disabled` | `true` |
| `origin_connection_limit` | 20 (the most connections Hyperdrive opens to Neon) |

The local and test connections also verify Neon's certificate, with `pg` and `sslmode=verify-full`. All 226 tests connect that way.

## Row-level security (migration 0006, book lessons 19.8 to 19.10)

**What it does.** Every table with an `org_id` column has row-level security turned on and forced: the five public tables, plus `staging.flat_sales` and the four staging 1NF/2NF tables. Each has one policy, `tenant_isolation`:
- it applies to every role and every command (no `TO` clause);
- `USING` and `WITH CHECK` are both `org_id = current_setting('app.tenant_id', true)`.

`forTenant()` sets `app.tenant_id` once per transaction with `set_config(..., true)`, from the company in the verified token, passed as a parameter. Every tool already ran through it, and `test/for-tenant-only.test.ts` now fails if any file but `src/db/client.ts` imports `pg`, reads `HYPERDRIVE` or makes its own client.

**With no company set, a query sees nothing and can write nothing.** That is checked per table: on a plain connection with no company, every readable table returns 0 rows.

**The owner on Neon.** `neondb_owner` has BYPASSRLS, so `FORCE` doesn't restrict it in practice. The policies restrict `mcp_connector`, the only role the Worker uses. Even so, the owner's scripts now set the company the way `forTenant()` does, so they stay correct if the owner ever stops bypassing:
- **The seed** (`scripts/lib/seed.ts`) is the one job that touches two companies. It reads the demo company's rows as the demo company, holding them as JSON, then switches to the target company and writes them, all in one transaction. It no longer needs the bypass at all.
- **The anomalies demo** sets `org_demo` for its transaction, and for its final count.
- **The migration runner** doesn't set a company. The migrations that write rows (0001 to 0004) run before 0006 exists, and 0006's header says a later migration that writes business rows must set the company itself.

**Lesson 19.10's other ways around the policies:**

| Gap | How it's closed | Checked by |
| --- | --- | --- |
| A "not found" that reveals another company's row exists | `create_order` uses one wording whether the customer or product is missing or belongs to someone else. No other tool takes an ID. | `create-order.test.ts`, `data-matrix.test.ts` |
| A `SECURITY DEFINER` function (runs with the owner's BYPASSRLS) | None exists. Migration 0006 revokes `EXECUTE` from `PUBLIC` on existing functions and, through default privileges, on any the owner creates later. | `rls.test.ts`, plus a planted function, view and matview in a rolled-back transaction to show the check would see them |
| A view that isn't `security_invoker`, or a materialized view | The connector can read only the six tables migration 0005 granted, and has no default privileges. | `rls.test.ts`, `roles.test.ts` |
| `TRUNCATE` (row-level security doesn't apply to it) | Revoked from both roles in 0005. | `roles.test.ts` |
| Rows in logs and errors | A Postgres error is logged as its code, constraint and table only. The model gets a reference number, never the message. The row-level security refusal itself names only the table. | `errors.test.ts`, `data-matrix.test.ts` |

## The data matrix and three planted bugs

**The data matrix** (`test/data-matrix.test.ts`, lesson 19.12) uses three companies: A (the demo data plus rows marked `MATRIX-A`), B (the demo data plus one order A lacks) and C (empty). It checks:
- **every business table** (found in the catalog, so a new table must join the matrix): row-level security on and forced, with the exact policy; acting as A the connector sees only A's rows, as B only B's, and with no company nothing; A can't insert a row for B, and the connector can't update or delete at all;
- **every tool**, with every question and grouping, as A, B and C: B and C never see a `MATRIX-A` marker, and A's answers differ from B's, which proves A really sees its own rows.

**The query check** (`test/query-check.test.ts`) runs each tool query for the same company twice: as the owner, who bypasses row-level security, and as the connector through `forTenant()`. A correct query gives the same answer both ways. The **static check** (`test/sales-sql.test.ts`) reads every query as text and requires `<alias>.org_id = $1` for every table it reads.

I planted each bug, ran the checks, recorded what went red, and removed it. The test branch is rebuilt from the migration files on every run; no planted bug ever reached `step-06-dev` or `step-06`. The full suite was green before and after (23 files, 362 tests).

| Planted bug | Data matrix | Query check | Static SQL check | `forTenant`-only check |
| --- | --- | --- | --- | --- |
| 1. A policy with `WITH CHECK (true)` (edited into 0006) | **Red**, 13 tests | green | green | green |
| 2. `get_sales_summary` runs its queries on its own connection, outside `forTenant()` | **Red**, 1 test | green | green | **Red**, 2 tests |
| 3. `list_orders` loses `o.org_id = $1 AND cu.org_id = $1` from its WHERE clause | green (51 of 51 with the `list_orders` tests) | **Red**, 3 tests | **Red**, 2 tests | green |

**Bug 1, `WITH CHECK (true)`.** The policy still hides other companies' rows (USING is unchanged), so every read looks fine. But A can write rows into B. The matrix's write probe caught it:

```
- "rowForB": "42501",
- "rowForBWithNoCompany": "42501",
+ "rowForB": "written",
+ "rowForBWithNoCompany": "written",
```

So did the policy check on all ten tables (`- "check": "(org_id = current_setting('app.tenant_id'::text, true))"` `+ "check": "true"`). Leaving `WITH CHECK` out entirely would have been safe, because Postgres then checks new rows with `USING`; `true` is what leaks.

**Bug 2, a query outside `forTenant()`.** The company was still bound as `$1`, but `app.tenant_id` was never set, so row-level security showed the query nothing. It failed closed: no leak, just a tool that answered "no sales" for everyone. The matrix caught it because A's answer became the same as B's:

```
"get_sales_summary month": {
-   "aSeesItsOwnRows": true,
+   "aSeesItsOwnRows": false,
```

The static check caught the cause: `src/tools/get-sales-summary.ts reads the Hyperdrive binding`, `makes its own database client`.

**Bug 3, a query with no `org_id` in its WHERE clause.** The matrix can't catch this one, and neither can the `list_orders` tests: row-level security quietly adds the missing filter, so every answer is still right. The query is wrong all the same, one policy change away from a leak. The query check caught it, because the owner, who bypasses the policies, got every company's orders:

```
list_orders totals: the same answer with and without row-level security
- "{\"orders\":123,\"revenue\":19675450}"
+ "{\"orders\":854,\"revenue\":44395750}"
```

The static check caught it without touching the database: `expected [ 'orders o', 'customers cu' ] to deeply equal []`.

**Which check catches which bug.**
- The data matrix tests what a company can see and write, so it catches a broken policy and an unscoped connection.
- Only a check of the queries themselves catches a query that relies on row-level security without knowing it. The query check does it against real data; the static check does it from the text.
- Each layer covers a hole in another, which is why all of them run in CI.

## Lesson from the first live `create_order`: `label` is not `key`

**What happened (2026-12-09, on `step-06-dev`).** To create an order I looked up a customer and two products with `get_sales_summary`, the way a model would. Then I passed each product row's `label` as the product name:
- `label` was `"Emulsion paint white 4L (Paint)"`;
- the product is actually called `"Emulsion paint white 4L"`, which is the row's `key`.

**Result.** `create_order` refused it: "Not found in your company: no product named …. Nothing was saved." The refusal was correct. The exact-name match and the all-or-nothing transaction did their job, and nothing was written.

**Why it matters.** The fault was in my call, not in the database code, and a model could easily make the same mistake. `label` is for showing to people (name plus category); `key` is the value other tools accept. A summary that puts the readable text next to the real ID invites the model to pick the readable one. The tool's tests passed because they built their arguments from the database, not from another tool's output, so only a live run that chained two tools caught it.

**What I changed.** The guidance in `create_order` now names the field to copy:
- `customerEmail` says the email is the `key` of a `get_sales_summary` row with `groupBy: "customer"`;
- `product` says the name is the `key` of a row with `groupBy: "product"`, and that `label` adds the category in brackets, which isn't part of the name;
- the not-found message says the same, so the model can fix its call on the next try.

With the `key`s, the call created INV-1122 at the catalog prices (4 × PKR 4,800 and 2 × PKR 11,500, total PKR 42,200).

**What I take from it.** When one tool's output feeds another tool's input, the description of the receiving field should name the exact field to copy. And at least one test or live run should chain the tools the way a model would, not only call each tool with arguments taken straight from the database.

## How to run

From this folder, with Node 24+:

```powershell
npm ci
copy .dev.vars.example .dev.vars     # BETTER_AUTH_SECRET and the local values
copy .env.neon.example .env.neon     # Neon owner URLs, TEST_DATABASE_URL and connector passwords
npm run auth:migrate:local           # sign-in tables in the local D1
npm run db:migrate:dev               # business tables, connector role and RLS on step-06-dev
npm run db:connector -- dev          # set mcp_connector password on step-06-dev and verify NOBYPASSRLS
npm run typecheck
npm test                             # needs TEST_DATABASE_URL (wipes step-05-test)
npm run dev                          # then sign up at http://localhost:8787 and open /mcp in the MCP Inspector
npm run db:seed -- dev --email <your sign-in email>   # demo data for your company, after you sign up
```

**Deploy:** apply the schema and role on `step-06` (`npm run db:migrate:step`, `npm run db:connector -- step`), create the Hyperdrive config once (`npm run hyperdrive:create -- --ca-certificate-id <id>`), apply D1 migrations (`npm run auth:migrate:remote`), then run the first deploy with `npx wrangler deploy --secrets-file <a file outside the repo>` (deleted afterwards). Later deploys are `npm run deploy`.

## Deploy and what I saw (9 Dec 2026)

- **Migrations:** `npm run db:migrate:step` applied 0006 on step-06; a second run applied nothing (6 of 6). step-06-dev has the same six.
- **Deploy:** `npx wrangler deploy --secrets-file <file outside the repo>`, then the file was deleted. Bindings: `AUTH_DB` (D1 `learn-mcp-step-06-auth`), `HYPERDRIVE` (`ec113a75…`), `BETTER_AUTH_URL`. `wrangler secret list` shows only `BETTER_AUTH_SECRET`: the Worker has no database connection string at all.
- **Unauthenticated check:** `GET /mcp` → 401 with `WWW-Authenticate`.
- **First call before seeding:** `list_orders` in Claude answered "no orders yet". That is the right answer: my company exists after sign-in, but its rows are only copied in by `npm run db:seed -- step --email …`, and row-level security shows the connector nothing else.
- **Claude (`claude.png`):** "Show me my 5 most recent orders" → `list_orders` returned INV-1121 to INV-1117, plus the totals for all 121 orders (PKR 4,120,050) from the same page.
- **ChatGPT (`chatgpt-confirm.png`, `chatgpt.png`):** "Record an order for Bilal Hardware Store…" → ChatGPT checked the customer and products, asked me to confirm (the tool is not read-only), then `create_order` made **INV-1122** dated 2026-12-09: 4 × Emulsion paint white 4L = PKR 19,200 and 2 × Copper wire 2.5mm = PKR 23,000, total PKR 42,200 — the catalog prices, copied into the order.

- **Proof the requests went through Hyperdrive** (`npm run db:activity -- step`, read-only, right after the client tests): three sessions on step-06, all `mcp_connector` with `application_name` `learn-mcp-step-06`, all `idle` after `COMMIT`, connected for 1–3 minutes. Why that proves it:
  - the connector's step-06 password exists only in the Hyperdrive config (and my git-ignored `.env.neon`); the Worker has no connection string, and local dev and tests use other branches, so these sessions can only be Hyperdrive's;
  - each tool call opens and closes its own pg `Client` in the Worker, yet the database connections stay open for minutes after the calls: that is Hyperdrive's pool keeping them warm for the next request;
  - three pooled connections served all the tool calls (more calls than sessions); no `neondb_owner` session exists, so the Worker never used the owner.
  - The `from_address` values are internal 10.x addresses (Neon's proxy in front of Postgres), so the source address itself doesn't show Cloudflare; the role, the application name and the pooling do.

## Practice

Not done yet: I'll answer the practice questions before opening the answers and add my score here.

## Reflection

- What I learned: least privilege has to be checked, not assumed. On Neon the owner role has BYPASSRLS, so FORCE ROW LEVEL SECURITY does nothing for it; the protection comes from the Worker using a separate `mcp_connector` role made in SQL with NOBYPASSRLS, reached only through Hyperdrive with caching off and `set_config('app.tenant_id', $1, true)` scoped to one transaction, because pooled connections are shared between companies.
- What was hard, and how I got past it: proving the isolation actually works. Row-level security can hide a bug as well as stop one — the planted query with no `org_id` filter passed the data matrix (51 of 51 green) because RLS still hid company B's rows. Running every tool query as the owner and as the connector and comparing the answers caught it (854 orders vs 123). Also, Hyperdrive ignores `sslmode` in the URL: verify-full needed the ISRG Root X1 CA uploaded and passed with `--ca-certificate-id`.
- What I will learn next on my own: how row-level security performs with indexes on `(org_id, …)` at larger data sizes, and auditing who changed what (an append-only audit table written in the same transaction as the order).
