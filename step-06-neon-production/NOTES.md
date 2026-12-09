# Step 06 notes: production data access on Neon

Live MCP URL: _not deployed yet_ (will be `https://learn-mcp-step-06.saadat-mcp.workers.dev/mcp`)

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

## Practice

<!-- Practice: 1 ?, 2 ?, 3 ?, ... (answer before opening the answers) -->

## Reflection

<!-- What I learned / what was hard and how I got past it / what I will learn next on my own -->
