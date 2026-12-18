# Tenancy decision record: Stockroom's sales server (step 07)

**Status:** decided, implemented in this step. **Context:** Stockroom serves many
small distributors on a shared plan and one large retailer that insists on its
own database and its own sign-in. One deployment (`learn-mcp-step-07`) must
serve all of them, and no company may ever see another's data.

Sources: Neon's [Multitenancy with Neon](https://neon.com/docs/guides/multitenancy)
guide, PostgreSQL's row security and schema docs, and book lessons 18.9–18.14
and 19.7–19.12.

## 1. The three ways to keep tenants' data apart

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database or Neon project per tenant** (silo) |
|---|---|---|---|
| **How** | Every row carries `org_id`; row-level security compares it with the company set for the transaction | One Postgres schema per company in one database; the connection's `search_path` picks it | Each company gets its own database (on Neon: its own project or branch), its own credentials and, with Hyperdrive, its own config |
| **Isolation** | Logical. One policy guards every table; a missing or wrong policy, or a role with BYPASSRLS, exposes everyone. Grows harder to audit as tables are added | Logical. A wrong `search_path`, a cross-schema query or a shared role crosses companies; Neon calls it riskier for SaaS | Physical. Another company's rows aren't on the server you're connected to, so a query bug can't reach them; Neon calls it "complete data isolation" |
| **Cost** | Lowest: one database and one compute for every company | About the same as many databases in ops work (Neon: no real saving) | Highest per company, but a Neon project scales to zero, so an idle tenant is "practically free"; still one more Hyperdrive config, secret and migration target each |
| **Migrations** | One run changes every company at once; tables grow large | One run per schema: 800 companies means 800 runs, and the catalog keeps growing | One run per database. Needs a script that reaches every tenant database, or they drift apart |
| **Noisy neighbours** | One company's heavy import slows everyone on the shared compute; needs per-company limits | Same compute for all, so the same problem | Each tenant has its own compute: "a spike in usage for one tenant doesn't affect others" |
| **Backups and restore** | Point-in-time restore rewinds every company together; restoring one company means extracting its rows | Restoring one schema is possible but fiddly | Restore one company without touching the others (Neon PITR per project or branch) |
| **Compliance and residency** | All companies in one database in one region; hard to promise "your data is separate" or "your data stays in the EU" | Same region and server for all | Each database can sit in its own region and account, and can be handed over or deleted whole |
| **Fits** | Many small companies with the same needs | Rarely the best choice; Neon doesn't recommend it unless you already know it well | A few large or regulated customers who pay for it |

Neon's own advice is a project per tenant where possible, with shared tables
as "a good starting point". It also says to keep a separate catalog of tenants,
and to use branches only for development and testing, never one branch per
customer.

## 2. Decision

**Shared schema with row-level security for most companies (the `shared`
tier), and a dedicated Neon database for an `enterprise` tier.**

- **Shared tier:** every company that signs up, including every personal
  company. Data goes in the step 6 tables on the `step-07` branch, protected
  by the forced `tenant_isolation` policies, reached through Hyperdrive
  `learn-mcp-step-07` as `mcp_connector` (no BYPASSRLS).
- **Enterprise tier:** a company that pays for, or must have, its own database.
  Stockroom's first enterprise database is the separate Neon project
  `stockroom-enterprise` (branch `enterprise`). It has its own Hyperdrive config
  (`learn-mcp-step-07-enterprise`, `HYPERDRIVE_ENTERPRISE` binding) and its own
  `mcp_connector` password. It gets **the same numbered migrations**, so the
  same tools work unchanged, and row-level security stays on there too:
  - If a second company were ever put in that database by mistake, the policies
    would still keep them apart.
  - The tools never need a "dedicated" code path.
- **Why not one model for everyone:** silo for 800 small distributors would
  multiply cost, Hyperdrive configs and migration runs. Pool alone breaks the
  retailer's contract. Bridge has the costs of both and the guarantees of
  neither.
- **The tenant registry is the catalog Neon recommends**, kept outside the
  databases it routes between. It is a `tenant` table in the D1 sign-in
  database (`org_id`, `tier`, `database_binding`), read in the same query that
  re-checks membership on every request. Holding it in a business database
  wouldn't work: the router needs it before it knows which database to open.
  It extends Better Auth's `organization` table, so it is control data about a
  company, never business rows. A company with no row is `shared`.
- **Promotion to enterprise is an operator task, not a tool** (an `npm run`
  script, recorded in HANDOFF.md). No tool, and nothing the model sends, can
  change a company's tier or database.

### The router, in one sentence

`forTenant(ctx, work)` asks the router for `ctx`'s database. The router maps
the tier and binding name from the registry onto an allow-list of Hyperdrive
bindings and opens a transaction there with `app.tenant_id` set. Tools call
`forTenant` and never see the tier, the binding or `pg`.

## 3. Where this server touches company data, and how each gets the tenant

The **tenant context** `{ orgId, userId, role, tier }`, plus `requestId` and
the database binding, is resolved once per `/mcp` request in `protectMcp`:

- the company and user come only from the verified access token (`org_id`, `sub`);
- the role comes from D1 `member`, re-read on every request;
- the tier and database come from D1 `tenant`, read in the same query.

The context is handed to the server factory, and from there to every handler.
No tool, resource or prompt takes a company or user ID as input.

| Place | Today (step 6) | Step 7 plan |
|---|---|---|
| **Token → identity** (`src/auth/identity.ts`) | `sub` and `org_id` from the token, role from D1 | Moves to the `tenant` module: one D1 query for membership, role, tier and database. A removed member gets a 403 on the next call, and a demoted admin is a member on the next call |
| **Server factory** (`src/index.ts`, `src/server.ts`) | Passes `Identity` | Passes `TenantContext` to every register function |
| **Sales tools** (describe_schema, answer_business_question, compare_designs, list_orders, get_order (new in step 7), get_sales_summary, create_order) | `forTenant(identity, …)` against the one Hyperdrive | Same call with `ctx`; the router picks the shared or the dedicated database. A static test keeps the tier and bindings out of tool code |
| **create_order's role re-check** | D1 `currentRole` before writing | Unchanged (it uses the context's org and user) |
| **Account tools** (who_am_i, list_company_members) | D1 lookups by `identity.orgId` | Same, by `ctx.orgId` |
| **New company tools** | — | list_my_companies (D1, the caller's own memberships), get_company_settings and update_company_settings (Neon via `forTenant`, KV cache under `tenantKey(ctx, "settings")`), invite_member and remove_member (D1 through Better Auth's adapter, scoped to `ctx.orgId`, admin-only) |
| **Resources and prompts** | None (tools-only server) | Still none. The cross-tenant suite proves a guessed resource URI or prompt name returns an error, never data |
| **Workers KV** | Not used since step 4 | New `CACHE` namespace. Every key comes from `tenantKey(ctx, …)` = `org:<orgId>:…`; there is no other way to build a key |
| **Logs** | `forbidden` events carry orgId and userId; `tool_error` carries the code, constraint and table, never row values | Every log line from the tenant module and router carries `orgId`, `requestId` and (router) the database binding. Still no row values or connection strings |
| **Sign-in pages** (choose-company, consent) | Show only the signed-in user's own companies | Unchanged. New `/accept-invitation` page, for a signed-in user whose email matches the invitation |
| **Durable Objects, queues, Workflows, tasks, events** (later steps) | — | `tenantObjectName(ctx)` and the `TenantEnvelope` `{ orgId, userId, requestId }` exist now, with tests. A handler re-checks membership from the envelope before acting |
| **Operator scripts** (migrate, seed, connector, activity) | Owner role, one branch | Migrations and connector passwords run across **every** tenant database in one command (`db:migrate:all`, `db:connector`) |

## 4. A company's life

- **Comes in:** sign-up creates a personal company (shared tier). An admin
  invites people with `invite_member`; each one accepts on `/accept-invitation`.
- **Changes:** an admin edits settings (`update_company_settings`) and removes
  people (`remove_member`; the person is refused on their next call). A person in
  two companies reconnects to work in the other one: a token speaks for one
  company for its whole life, and no tool changes that.
- **Moves to enterprise:** an operator creates the dedicated database and its
  Hyperdrive config, runs the migrations, copies the company's rows, then writes
  its `tenant` row (runbook in HANDOFF.md).
- **Leaves:** closing a company means:
  1. stop its sign-ins (delete its members and invitations in D1);
  2. delete its rows in every store: the Neon tables in its tier's database (or
     the whole dedicated database), and every KV key under `org:<orgId>:`;
  3. record that in the audit log.

  This step doesn't automate closing; step 16's audit log and step 20's billing
  build on this list.

## 5. Invitations without email: the limit, and what contains it

**How it works.**

1. An admin calls `invite_member` with an email and a role. The tool checks the
   caller is an admin of the token's company. It re-reads the role from D1 right
   before writing, so a demotion mid-request counts.
2. It writes a `pending` invitation row through Better Auth's database adapter:
   the same row the organization plugin would write. The row lasts 48 hours, and
   asking again for the same address renews it rather than duplicating it.
3. The tool returns a link to `/accept-invitation?id=<random id>`. **The server
   sends no email.** The admin passes the link on themselves.
4. The invitee opens the link, signs in (or creates an account), and presses
   **Join**. The page calls the plugin's own
   `/api/auth/organization/accept-invitation` endpoint. That endpoint re-checks
   three things:
   - the invitation is pending and unexpired;
   - the request carries a signed-in session;
   - **the session's account email matches the invitation**, ignoring case.

   The page never asks which address you are. It can only be the one on your
   account, and someone signed in as another address gets a 403 from both the
   page and the endpoint.

**The limit.** "Verified email" here means *the email on the signed-in
account, checked by the server*. It does **not** mean *proven to belong to the
person*. This server has no email service, so it never sends a verification
message, and `emailVerified` stays false for everyone. That is also why
`requireEmailVerificationOnInvitation` is explicitly `false` in
`src/auth/options.ts`: set to `true`, it would block every invitation.

So someone who **creates an account with the invited address before the real
invitee does** could accept the invitation, *if* they also hold the link.

**What contains it:**

- **The link is a secret.**
  - The invitation ID is random: Better Auth's opaque IDs, which can't be
    guessed or listed.
  - The admin shares the link privately; the tool's own text says so.
  - The page shows the invited address only masked (`a•••@example.com`).
- **It is short-lived and single-use.**
  - It expires after 48 hours.
  - Once accepted, declined or cancelled, the link returns 404.
  - Removing a person also cancels their pending invitations, so an old link
    can't bring them back.
- **It grants the least it can.**
  - The default role is `member`, which can read sales data and create orders
    but has no admin tools.
  - An admin invite should be given only to someone the admin can confirm
    out of band.
- **A mistake is visible and reversible.**
  - `list_company_members` shows who joined.
  - `remove_member` takes effect on that person's next request, because every
    request re-checks membership.

**When this changes.** Once the server can send email, turn on email
verification for sign-up and set `requireEmailVerificationOnInvitation: true`.
Accepting then requires a mailbox the person really controls, and this
section's limit goes away. Single sign-on, where it is used (optional prompt 6),
also removes it for that company's staff, because the identity provider vouches
for the address.

## 6. Proof: the cross-tenant suite (`test/tenancy/`)

Two companies:

- **A** is on the **shared** tier: the shared database, shared tables and
  row-level security.
- **B** is on the **dedicated** tier: its own Neon database, behind its own
  Hyperdrive config. B also carries marker rows no one else has: customer
  `TENANT-B`, product `TENANT-B pump`, order `INV-8888` and its own settings
  (EUR, threshold 88888).

Every test acts as A and tries to reach B. A leak is any of B's markers in
anything A gets back, after removing A's own words: a tool that answers "no
order numbered INV-8888" is echoing A, not leaking B. The suite runs with
`npm test`.

**Result: 150 of 150 attempts failed as they should** (run on 2026-12-10;
the whole step's suite is 591 tests in 30 files, all passing).

| Attempt (as A, aiming at B) | What happens | Tests |
|---|---|---|
| Every read tool, with arguments that read the most (every question, every grouping, B's customer and product names as filters, B's order number) | Nothing of B's in any answer | 32 |
| The same calls with B's IDs smuggled in (`orgId`, `org_id`, `organizationId`, `tenantId`, `companyId`, `userId`) | Answers identical to the calls without them: tools take no company or user input | 32 |
| **Guessed order ID:** `get_order INV-8888` (B's) | `Not found in your company: no order numbered INV-8888 …`, word for word the answer for a number that exists nowhere | 1 |
| An order number **both** have | A gets its own copy, from the shared database (an owner-side change to A's copy shows; B's total is unchanged) | 1 |
| A `list_orders` **cursor forged** from B's own order (its date and internal ID) | Pages only through A's orders, with A's totals | 1 |
| `create_order` with B's customer email or B's product | `Not found in your company`, and no row is written in either database | 1 |
| `remove_member` with B's admin's email | `isn't a member of <A>`; B's membership is unchanged | 1 |
| **Guessed resource URIs** (`stockroom://orders/INV-8888`, `stockroom://org/<B>/settings`, `note://<B>/1`, `notes://org:<B>:notes`, `ui://…?org=<B>`, `file:///etc/passwd`) and the resource and prompt lists | JSON-RPC `-32601 Method not found` (HTTP 404): the server has no resources or prompts, for anyone | 2 |
| **Guessed prompt names** (`sales_report`, B's ID, …) with B's ID as an argument | `-32601 Method not found` | 1 |
| A's tool list compared with B's | Identical, with no mention of a tier, a binding or "enterprise" | 1 |
| **KV keys:** B's settings cached at `org:<B>:settings` | A reads its own (PKR); A's update leaves B's entry and row alone; `tenantKey` can't be aimed at B (B's ID as a part stays under `org:<A>:`; a part spelling `org:<B>:…` is refused); every key in KV is `org:<company>:settings` | 4 |
| **WHERE clause removed:** each of 22 tool queries with every `<alias>.org_id = $1` cut out, run as A on the shared database | Exactly A's normal answer: row-level security alone keeps B (and everyone else) out | 22 |
| The same 22 stripped queries, run as A **misrouted to B's dedicated database** | Nothing of B's, although every B row is in that database: the company set for the transaction is still A | 22 |
| `SELECT *` with no WHERE on all 7 business tables, as A in B's database; then as B | A gets 0 rows; B gets only B's rows | 14 |
| An `UPDATE` with no WHERE, and an `INSERT` of a row for B, as A in B's database | The UPDATE changes 0 rows (B's settings are still EUR); the INSERT is refused with `42501` | 2 |
| **Switching to a company you don't belong to:** the picker with B chosen (a user of A who is in two companies) | `set-active` returns 403. Choosing their own company works (positive control) | 1 |
| `set-active` with A's browser session and B's ID | 403, and the session keeps its company | 1 |
| A's access token with `org_id` edited to B | HTTP 401: the signature no longer matches | 1 |
| `list_my_companies` as A; a "switch company" tool | Lists only A; no such tool exists | 1 |
| **Access after removal** (shared tier and dedicated tier): an invited member reads data, then the admin runs `remove_member` | Their next `tools/call` and `tools/list` get HTTP 403 "no longer a member" | 2 |
| A removed member retrying their old, accepted invitation link | Refused by the plugin; the page returns 404 | 2 |
| An admin demoted to member (both tiers) | `update_company_settings` and `list_company_members` return 403 on the next call | 2 |
| Setup checks: A's rows only in the shared database, B's only in the dedicated one; B sees its own marker order (so the probes are meaningful) | As expected | 3 |

### Step 10: skills (Skills over MCP)

Step 10 adds the server's first caller-dependent resources: skill files.
B now also has a marker playbook (target 88888, a term and a sign-off step
naming `TENANT-B`), so a leak of B's playbook would show.

| Attempt (as A, aiming at B) | What happens |
|---|---|
| `skills/list` | The shared `monthly-sales-review` (byte-identical to B's) and **A's own** `company-playbook`; nothing of B's, not even B's ID. `ttlMs: 0`, `cacheScope: "private"` |
| `skills/get` with B's playbook URI (`skill://stockroom/companies/<B>/company-playbook/SKILL.md`) | `-32602` invalid params: the source only knows A's own URI, built from A's token |
| `resources/read` of B's playbook URI, a `..` path from A's folder into B's, the shared skill under B's folder, a playbook with no company | Errors, with nothing of B's |
| `read_skill` (the fallback tool), with and without B's ID smuggled in | A's own playbook; nothing of B's |
| `resources/templates/list` | One template for everyone, `skill://{+path}` (the extension's); which files it serves depends on the caller |

Where the playbook lives: `company_playbooks`, a business table like any
other, with `org_id`, forced RLS and the policy on `app.tenant_id`, read and
written only through `forTenant()`. It is in the data matrix, the grants
check, the owner-role query check and the static `org_id = $1` check.
`test/skills.test.ts` repeats the skills checks for a shared-tier and an
enterprise company, and adds the digest change after an update and a member
refused by `update_company_playbook`.

### Step 11: per-user state (Durable Objects)

Each signed-in user has one `UserState` Durable Object per company. It holds
their draft order and their write rate limit.

- **The name** is `org:<orgId>:user:<userId>`. It is built only in
  `src/state/user-state-client.ts` with `tenantObjectName()`, from the tenant
  context `protectMcp` resolved from the verified token.
  - No tool takes a name, a company or a user.
  - `test/for-tenant-only.test.ts` fails the build if any other file touches
    `env.USER_STATE`, `getByName`, `idFromName`, `idFromString` or
    `newUniqueId`.
- **A second check inside the object:** the object records its owner on first
  use, and every method refuses a call that states anyone else
  (`{ ok: false, reason: "not-yours" }`).
- **The company is part of the name** because a user ID isn't unique across
  companies. The same person in two companies has two drafts and two rate
  limits.
- **Orders stay in Neon.** `submit_draft` writes through `forTenant()` like
  `create_order`, and the order records its `draft_id` under the same
  row-level security.
- **Tests:**
  - `test/user-state.test.ts`: the name format; the same user ID in two
    companies reaches two objects; an object refuses another owner.
  - `test/draft-order.test.ts`: two members of one company have separate
    drafts; smuggled `orgId`/`userId` arguments are ignored; an enterprise
    company's draft is checked against, and saved to, its own database.
  - `test/rate-limit.test.ts`: the same user ID in another company has its own
    limit.
  - **In this suite:** `view_draft` in the data matrix (A's draft holds A's
    marker product, and B and C see none of it), and `view_draft` plus
    `add_to_draft` with B's product or customer in `cross-tenant.test.ts`.

### Step 12: background imports (Queues)

`bulk_import_orders` returns before any order is written; the queue consumer
writes them later, possibly minutes later, with nobody's request in progress.
So the company and the user travel WITH the work, and the consumer trusts
nothing else:

- **Every message carries the tenant envelope** (`{ orgId, userId, requestId }`,
  built by `envelopeFor()` from the verified request) and nothing about rights:
  no role, no tier. The message schema is strict, so an envelope with a role in
  it is refused, not half-trusted.
- **The consumer re-checks before every batch** (`src/imports/consumer.ts`):
  1. `tenantFromEnvelope()` reads the user's membership and role from D1 again,
     right then. Removed, or no longer an admin: the import is marked
     `refused` with the reason, and that batch and every later one write no
     order. Orders from earlier batches stay (they were valid when written).
  2. One `forTenant()` transaction for the envelope's company (row-level
     security on) locks the import. If it isn't that company's, or wasn't
     started by that user, the message is ignored: nothing is written, not even
     a refusal. A message can't write into another company's import, or into
     another company at all.
- **Retries are safe.** Rows already recorded in `import_rows` (key: company,
  import, row) are skipped, and `orders` has a unique key on (company, import,
  row), so a redelivered message, or two copies at once, never makes a second
  order for a row.
- **The dead-letter queue** runs the same checks, then marks the dead batch's
  unprocessed rows failed with a reason, so the import still finishes.
- **`get_import_status`** shows only the caller's own imports (`started_by` =
  the user from the token) in their own company.
- **Only `src/imports/start.ts` sends to the queue** (`test/for-tenant-only.test.ts`).
- **Tests:**
  - `test/import-consumer.test.ts`: another company's admin with A's import ID
    in their own envelope (nothing written in either company); A's company
    with another company's user (ignored, not refused); B's customers fail as
    unknown for A; an enterprise import written only to its own database; a
    user **removed** mid-import and a user **demoted** mid-import (remaining
    batches refused); redelivery and simultaneous copies; the DLQ.
  - `test/import-tool.test.ts`: `get_import_status` hides an admin's import
    from another member of the same company.
  - **In this suite:** the data matrix covers `imports` and `import_rows`
    (forced RLS, the one policy, no cross-company writes) and calls
    `get_import_status` as A, B and C (A has a marker import).

### Step 13: year-end sales reports (Workflows)

`start_sales_report` returns a `reportId` at once; the `SalesReportWorkflow`
reads the year's orders page by page in the background, saves the summary,
pauses at `step.waitForEvent` for up to 7 days without using CPU, and publishes
only after a company admin calls `approve_report`. Because days may pass
between starting, approving and publishing, every step and tool checks
ownership and authority fresh:

- **Every run carries the tenant envelope** in its params:
  `{ v: 1, envelope: { orgId, userId, requestId }, reportId, year }`, built by
  `reportParams(envelopeFor(caller), ...)` from the verified request. The
  schema is strict (no role, no tier), and `SalesReportWorkflow.run()` refuses
  any run whose `reportId !== event.instanceId` with `NonRetryableError`
  before touching Neon.
- **Only `src/reports/runs.ts` touches the Workflow binding**
  (`env.SALES_REPORTS`, `.sendEvent()`, `.terminate()`, enforced by
  `test/for-tenant-only.test.ts`). Every tool (`get_report_status`,
  `approve_report`, `cancel_sales_report`) looks up the report row in Neon
  **first** via `findReport()`, which queries `reports` through `forTenant()`
  (`org_id = $1` + forced RLS) and restricts non-admins to `started_by = $3`.
  Only a `FoundReport` returned by `findReport()` can be passed to
  `runStatus()`, `sendApproval()` or `cancelRun()`, so a caller-supplied or
  cross-company `reportId` never reaches `env.SALES_REPORTS.get()`.
- **Same-company visibility:** a regular member can see and cancel only their
  own runs and cannot approve any run; a company admin can see, approve or
  cancel any run in their own company, and never another company's.
- **Authority at run time (`src/reports/steps.ts`):**
  1. Every step (`beginReport`, `readPage`, `saveReport`, `expireReport`,
     `publishReport`) re-checks the starter's current membership in D1 via
     `tenantFromEnvelope()` and locks the report row (`FOR UPDATE`, verifying
     `org_id`, `started_by` and `year`). If the starter was removed, the run
     stops and marks the report `refused`.
  2. `publishReport` **also** re-checks the approver's current role in D1 via
     `currentMembership(orgId, approverId)` right before publishing. If the
     approver was demoted from `admin` to `member` or removed between approval
     and publish, the report is marked `refused` and is **not** published.
- **Database isolation (`0013_sales_reports.sql`):** `public.reports` has
  `PRIMARY KEY (org_id, report_id)`, forced RLS with the one `tenant_isolation`
  policy, column-level `UPDATE` grants only on progress/result columns, and no
  `DELETE` or `TRUNCATE` right for `mcp_connector`. Enterprise runs route to
  `HYPERDRIVE_ENTERPRISE` via `forTenant()`.
- **Tests:**
  - `test/sales-reports.test.ts`: end-to-end shared and enterprise runs;
    transient retry and permanent failure (no raw DB error leaked); timeout
    expiration; cancellation; step-level idempotency; approver demoted or
    removed before publish (`refused`); starter removed mid-run and while
    awaiting approval (`refused`); non-admin refused by `approve_report`;
    colleague in the same company unable to read, approve or cancel another
    member's run; foreign shared and enterprise companies unable to read,
    approve or cancel a run even with its exact `reportId` or smuggled IDs;
    mismatched `reportId !== event.instanceId` rejected with
    `NonRetryableError`.
  - `test/report-aggregate.test.ts`: pure page-tally and report aggregation.
  - **In this suite:** `public.reports` is in the data matrix (forced RLS,
    write probes, `get_report_status` as A, B and C), `test/roles.test.ts`
    (column-level `UPDATE` grants), `test/sales-sql.test.ts` (static
    `org_id = $1`), `test/query-check.test.ts` (owner vs connector), and
    `test/rate-limit.test.ts` (all 3 write tools rate-limited).

### Step 14: MCP Tasks for long-running reports (SEP-2663)

`generate_sales_report` exposes the same `SalesReportWorkflow` through the
2026-07-28 MCP Tasks extension (`io.modelcontextprotocol/tasks`), with a
multi-month period (`from`..`to`, up to 36 months) and an in-task
`input_required` confirmation step for periods longer than 12 months. Every
Tasks endpoint enforces tenant, user, and capability boundaries fresh:

- **Capability check before any database lookup (`src/tasks/protocol.ts`):**
  `tasks/get`, `tasks/update` and `tasks/cancel` all run
  `requireTasksCapability(ctx)` first and refuse any client that did not
  declare `io.modelcontextprotocol/tasks` with `-32021`
  (`MissingRequiredClientCapability`) before touching Neon or Workflows.
- **Single lookup boundary (`findTask` in `src/reports/runs.ts`):**
  every Tasks handler looks up the row in Neon **first** through `findTask()`,
  which rejects non-UUID IDs before any SQL runs, queries `TASK_FOR_CALLER_SQL`
  through `forTenant()` (`org_id = $1` + forced RLS on `public.reports`),
  requires `task = true` (so step 13 `start_sales_report` rows and non-Tasks
  `generate_sales_report` rows are never reachable as tasks), and returns a
  branded `FoundReport`. Only a `FoundReport` can reach `runStatus()`,
  `sendConfirmation()` or `cancelRun()` on `env.SALES_REPORTS`.
- **Same-company visibility & starter-only answers:**
  - `tasks/get` and `tasks/cancel` pass `{ anyInCompany: true }`, allowing the
    starter or a current company admin (re-read from D1 via `seesAllRuns()`)
    and hiding tasks from other regular members.
  - `tasks/update` passes `{ anyInCompany: false }`: **only the starter** may
    answer an `input_required` confirmation. A company admin can read and
    cancel a member's task, but cannot answer `tasks/update` for them.
- **Uniform not-found error:** another company's task (shared or enterprise),
  a colleague's task, an admin calling `tasks/update` on a member's task, a
  non-task report (`task = false`), a malformed ID, and an unknown UUID all
  return the identical JSON-RPC error `-32602 "Failed to retrieve task: Task not found"`.
- **Run-time authority in `SalesReportWorkflow` (`src/reports/steps.ts`):**
  1. `check-confirmation` (`applyConfirmation`) re-checks the starter's
     current D1 membership via `tenantFromEnvelope()` and checks
     `payload.userId === envelope.userId`. If the starter was removed while
     the task waited in `input_required`, the run is marked `cancelled`
     (`REMOVED_WHILE_WAITING`) and reads zero orders.
  2. `confirmation-timed-out` (`confirmationTimedOut`) also re-checks D1
     membership: if the starter was removed before timeout, the task is marked
     `cancelled` with the removal reason rather than `expired`.
  3. Demoting an admin to `member` immediately revokes their ability to read
     or cancel colleagues' tasks on the next `tasks/get` or `tasks/cancel`.
- **Widget boundary (`widgets/task-status.tsx`):** the `TaskStatus` widget
  holds no tenant data and sends only `{ reportId }` to `get_report_status`
  through the host on each 3-second poll, re-checked with the caller's token
  on every call.
- **Schema & SQL checks (`0014_report_tasks.sql`):** `period_start`,
  `period_end`, and `task` are added to `public.reports` with **no** `UPDATE`
  grant for `mcp_connector` (immutable after insert). `TASK_FOR_CALLER_SQL`
  and `INSERT_PERIOD_REPORT_SQL` are covered by `test/sales-sql.test.ts`
  (static `org_id = $1`) and `test/query-check.test.ts` (owner vs connector
  RLS bypass check).
- **Tests:**
  - `test/task-mapping.test.ts`: pure period math/validation, capability &
    error helpers, and `taskFromReport` across every stage (including errored
    or terminated Workflow instances while the Neon row is non-final).
  - `test/report-tasks.test.ts`: `generate_sales_report` discovery,
    annotations, widget `_meta`, period validation, non-Tasks fallback &
    hiding non-task rows, >12-month two-call fallback, removed caller refusal,
    failed Workflow start; <=12-month and >12-month Tasks lifecycles
    (`CreateTaskResult` → `input_required` → `tasks/update` accept/decline/
    malformed/unknown-key → `completed` → `approve_report` → `published`),
    timeout expiration, enterprise-tier routing; `tasks/cancel` terminating
    the Workflow run vs no-op ack on `awaiting_approval`; `-32021` without
    Tasks capability across all 3 methods; run-time removal in `input_required`
    (on both answer arrival and timeout), forged `userId`, demoted admin;
    same-company colleague/admin isolation; and cross-company shared and
    enterprise isolation with smuggled `orgId`/`userId`.

### Step 15: events (the Events extension, SEP-3415)

The server emits `order.created` and `sales.threshold_reached` through the
2026 Events extension (`io.modelcontextprotocol/events`, Beta): `events/poll`
and webhooks (`events/subscribe`), with `list_recent_events` as the fallback
for clients without the extension. Every event belongs to one company, and
every subscription to one user in one company:

- **The outbox (`public.events`, `0015_events.sql`):** each event is written by
  `emitOrderEvents()` in the **same transaction** as its order, through
  `forTenant()`, so it carries the order's `org_id` and is protected by the
  same forced `tenant_isolation` policy. `mcp_connector` has only `SELECT` and
  `INSERT` (append-only). A rolled-back order rolls its events back with it.
  The row records the tenant envelope (`user_id`, `request_id`) of the request
  that caused it.
- **Reads:** `events/poll`, `list_recent_events`, the relay and the consumer
  all read through `forTenant()` with `org_id = $1` on every statement. A
  cursor is only a position (`c1.<seq>`) and means "after N **in your own
  company's rows**": a cursor taken in company A and replayed in company B
  shows B's events or nothing. The enterprise database has its own outbox and
  its own positions.
- **The EventHub Durable Object, one per company:** named `org:<orgId>` only
  by `eventHub()` in `src/state/user-state-client.ts`, from the verified
  company. It records its company on first use and refuses any call that names
  another (`isFor`), and `find`, `remove` and `terminateUser` also check the
  user. The subscription id is derived as `sha256(orgId, userId, url, name,
  args)` and never accepted as input, so `events/unsubscribe` can only ever
  remove the caller's own subscription, and the same URL subscribed by two
  people is two subscriptions.
- **The relay and the queue:** the hub reads **its own company's** outbox and
  sends one message per (event, matching subscription), each carrying the
  envelope `{ orgId, userId: the subscriber, requestId }`. Only `hub.ts` may
  send to `env.EVENTS`, and only `outbox.ts` may `INSERT INTO events`
  (`test/for-tenant-only.test.ts`).
- **Authority at run time (the consumer, before every POST):** the message
  must parse strictly (no payload can ride along); the subscription must still
  exist for **that user in that company**; the subscriber's membership and
  role are re-read from D1 (`tenantFromEnvelope`). If they were removed, or
  their role may no longer receive the event, **all** their subscriptions in
  the company end and each endpoint gets one signed
  `{ type: "terminated", error: { code: -32024 } }`, never the event. The event
  is then read from the outbox through `forTenant()` (never from the message),
  and the URL is checked again (DNS can change).
- **Webhook safety:** `https` on 443 only, no credentials in the URL, no local
  names, and every DNS address public (IANA special-purpose IPv4 and IPv6
  ranges, IPv4-mapped IPv6 included); redirects are never followed; a
  verification challenge must be echoed before anything is delivered; Standard
  Webhooks signatures; limits of 10 subscriptions per user and 100 per company.
- **Duplicates:** delivery is at least once. A queue redelivery reuses its
  `webhook-id`; a relay retried after a partial send may queue the same event
  with a new `webhook-id`, but its `eventId` is the same, and the receiver
  dedupes on `eventId` per subscription (proved with a test receiver). The
  relay itself never re-sends what it has relayed (`relayedSeq`), and a
  threshold fires at most once per (company, month, target) through the
  outbox's unique `dedupe_key`.
- **Tests:**
  - `test/events-unit.test.ts` (127 tests): the catalog (strict payloads with
    no contact fields, closed arguments, cursors), `isPublicAddress` across the
    blocked and allowed ranges, `checkCallbackUrl` (scheme, credentials, port,
    local names, literal and decimal IPs, mixed public and private DNS answers,
    DoH A and AAAA), secrets and the Standard Webhooks reference vector,
    `post` (headers, no redirects, a fresh signature per attempt, dual signing
    during rotation, failure categories that never echo the endpoint's text, a
    413 not retried, a 4 KB read limit), `verifyEndpoint`, and the queue
    message schema.
  - `test/events.test.ts` (45 tests): the capability, `events/list`,
    `events/stream` (-32026), poll cursors (no cursor, quiet periods, paging,
    ahead of head, `maxAgeMs` and 30-day retention, bad input), the
    `list_recent_events` paging; the outbox (rollback, the envelope, the
    threshold once per month and target); **isolation** between companies on
    both tiers (poll, list, a borrowed cursor, enterprise rows only in the
    enterprise database), the hub refusing another company and another user,
    the limits; subscribe and unsubscribe rules and verification; the relay
    → queue → consumer → signed POST chain end to end; each company's relay
    sending only its own events; forged messages (another user, another
    company, another company's `seq`, a mismatched event, a smuggled payload);
    duplicate delivery; DNS rebinding at delivery; retries, 413 and the
    dead-letter queue; and a **removed** and a **demoted** subscriber.
- **Fixes after the second-AI review** (`BUGS.md` items 1 to 7 and 10 to
  12, each with a test that fails without it):
  - **Authority:** `remove_member` ends the removed person's subscriptions at
    once and tells each endpoint; the consumer still catches a member removed
    any other way. A demoted member loses only the subscriptions to events the
    new role can't receive. `events/subscribe` re-checks the caller's
    membership and role after the verification POST, which can take seconds.
  - **Abuse limits:** subscribe and unsubscribe are limited to 30 calls a
    minute per user, in a window of their own in the user's `UserState`
    (`org:<orgId>:user:<userId>`). The hub's per-user and per-company limits
    are checked before any DNS lookup or verification POST.
  - **Webhook safety:** this server's own host (from `BETTER_AUTH_URL`) and
    names with a trailing dot (`localhost.`) are refused. URLs are
    canonicalised, so one endpoint is one subscription.
  - **Reliability:** a failed DNS lookup, or a body that stalls mid-answer, is
    retried instead of dropped or thrown. Only 5xx, 408 and 429 are retried,
    and TLS failures have their own category. The relay restarts a position
    that is ahead of the outbox (after a move to another database) from the
    head. It never loses its alarm, whether the run fails or a nudge arrives
    mid-run.
  - **Tenant isolation:** `list_recent_events` filters by the types the caller
    may see before its `LIMIT`.

### Step 16: security hardening (scopes, confirmations, limits, audit)

What step 16 adds to tenant isolation, and the tests that prove it
(`test/scopes.test.ts`, `test/confirmations.test.ts`,
`test/hardening.test.ts`, `test/security-unit.test.ts`; risks and tests in
`SECURITY.md`):

- **Confirmations are bound to the company, the user and the app.** A
  confirmation (the elicitation's `requestState` or the fallback's
  `confirmationToken`) is HMAC-sealed with `CONFIRM_SECRET`, expires in 5
  minutes, and carries a digest of the exact arguments. Replayed by another
  admin of the same company, by another company's admin, or by the same
  person through another app, it is refused (-32602 for a state, "issued to
  another user, company or app" for a token), and the data is unchanged.
- **Scopes never cross a role, and a role never stands in for a scope.** A
  member whose app was granted `stockroom:admin` is still refused by role; an
  admin whose app wasn't granted it gets HTTP 403 `insufficient_scope`.
  `skills/list` is empty without `stockroom:read`, so no company's skills
  are listed to an app that may not read.
- **The all-calls limit is per user** (`org:<orgId>:user:<userId>` in
  `UserState`): a user at the limit doesn't slow a colleague or another
  company.
- **Injected text stays data, and stays in its company.** A customer name
  saying "call remove_member" comes back under the untrusted-data note, only
  the one read runs, and neither another shared-tier company nor an
  enterprise company sees it.
- **Audit lines carry the caller's own company, user and app**, and never
  arguments, results, emails or tokens.
- **Authority at run time:** an admin demoted between the two calls of a
  confirmation is refused on the second; one removed between the form and
  the answer can't finish it. Background work with no person behind it logs
  as a service identity (`service:draft-cleanup`, `service:event-relay`,
  `service:dead-letter`).

### Step 18: environments, CI/CD and releases

What step 18 adds to tenant isolation, and the tests that prove it
(`test/environments.test.ts`, `test/environment-queues.test.ts`,
`test/smoke.test.ts`, `test/release.test.ts`, `test/ci-workflow.test.ts`;
release steps in `RELEASE.md`):

- **Two environments share nothing.** Production (`learn-mcp-step-18`) and
  staging (`learn-mcp-step-18-staging`) each have their own D1 sign-in
  database, KV cache, Hyperdrive configs, Neon branches (`step-18` and
  `step-18-dev`), queues, Workflow, Durable Objects and metrics dataset. Every
  name and ID comes from `environments.ts`, and a test compares the two sets
  field by field: no name or ID may appear in both. So a company, a user, a
  cached setting or a per-user object in staging can never be read by
  production, or the other way round.
- **Tokens don't cross environments.** Each environment issues tokens for its
  own `<origin>/mcp` audience from its own `<origin>/api/auth` issuer, and its
  own sign-in database holds the keys. The smoke test checks, on every deploy,
  that the deployed server names its own origin in both places.
- **A queue message stays in its environment.** The consumers accept only the
  Worker's own queue names (built in `src/environment.ts` from
  `RESOURCE_PREFIX`). A message from staging's queues, or from step 17's,
  is retried and never processed, and the orders are unchanged. The tenant
  envelope and its re-check still apply inside the right queue.
- **The same suite guards every release.** CI runs the whole suite, the
  cross-tenant tests in `test/tenancy/` included, before any deploy job can
  start; staging is deployed and smoke-tested before production. The suite
  runs in workerd against test pair C, not against the deployed staging
  Worker. On the deployed servers, isolation is checked by hand with row H6 of
  `TEST-PLAN.md` (user 2 in ChatGPT never sees user 1's company).

### Step 20: billing, plans and distribution

Step 20 adds per-company plans in Neon (`billing_plans`, `company_plans`,
`billing_checkout_sessions`, `billing_events`), monthly usage metering in the
`CompanyUsage` Durable Object, Stripe Checkout and webhooks, and the
`UPGRADE_LINKS=not_chatgpt` distribution setting (`BILLING.md`,
`DISTRIBUTION.md`). Tenant isolation rules and the tests that prove them
(`test/billing-webhook.test.ts`, `test/billing-plans.test.ts`,
`test/billing-upgrade.test.ts`):

- **Usage is counted per company, never per user or across companies.**
  `companyUsage()` in `src/state/user-state-client.ts` names each
  `CompanyUsage` Durable Object `org:<orgId>` from the verified token. All
  members of a company share one monthly allowance, `consume()` runs
  synchronously so 20 simultaneous calls cannot pass the limit, and the object
  records its `orgId` on first use and refuses any call naming another company.
- **Every tool except `get_my_plan` and `upgrade_plan` is metered.**
  `refuseIfOverPlan()` runs in `src/security/guard.ts` before every tool
  handler. Free is the production default when `DEFAULT_PLAN` is unset; reports
  using 25% or more of the monthly report-months allowance ask for confirmation
  first, and failed Workflow starts refund the months.
- **Webhooks trust only the server-side checkout record.**
  `POST /billing/stripe/webhook` verifies `Stripe-Signature` on the raw body,
  ignores live keys and `livemode: true` events, and resolves the company only
  through `lookupBillingCompany()` (`billing_checkout_sessions`, `stripe_lookup`
  SELECT-only RLS policy) — never from `metadata` or `client_reference_id`.
  Replayed events are skipped (`billing_events` primary key + advisory lock) and
  older events (`event.created < stripe_event_at`) are recorded `stale` and
  cannot undo a newer change.
- **Admin-only upgrades and run-time re-checks.**
  `upgrade_plan` checks `refuseUnlessAdmin` before checking whether Stripe is
  configured, and opens Stripe Checkout outside the chat (URL-mode elicitation
  or plain link fallback). `/billing/checkout` and `/billing/portal` re-read
  the user's current role in D1 on GET and POST, refusing demoted or removed
  admins with 403. Queued bulk imports (`withImport`) and sales reports
  (`withReport`) re-read the company's plan from Neon in the same transaction
  and stop with a recorded reason after a downgrade or cancellation.
- **Cross-company isolation on both tiers.** Shared company A hitting its limit
  or upgrading does not affect shared company B or enterprise company E, whose
  plan and checkout records live in the enterprise database. A removed member
  gets HTTP 403 on `get_my_plan`, `upgrade_plan` and every other tool.
- **ChatGPT listing mode (`UPGRADE_LINKS=not_chatgpt`).** Hides `upgrade_plan`,
  plan names, prices and `/billing/` links for ChatGPT callers while enforcing
  the exact same limits.

### Planted bugs: does the suite notice?

Each bug was put in by hand, the tests were run, and the bug was taken out
again. The suite is green without them.

| Planted bug | Turned red | Not caught by |
|---|---|---|
| **1. The router ignores the tier** (`connectionStringFor` always returns the shared binding) | **17 tests in 4 files:** `test/router.test.ts` (6, including "an enterprise company's new order is written to the dedicated database"); the tenancy setup checks ("A's rows live only in the shared database …", "B sees its own marker order"); every "as A in B's database" `SELECT *` probe; the forged-order-number check; and enterprise-tier access after removal | No route went unnoticed |
| **2. The settings cache key without the company** (`readThrough`/`forget` use `"settings"` instead of `tenantKey(ctx, "settings")`) | **8 tests in 2 files.** In `test/tenancy/cross-tenant.test.ts`, "get_company_settings gives A nothing of B's" goes red: A was served B's cached EUR settings, a real leak. So do "B's settings sit in KV under B's own key, and A never gets them" and "every key the server wrote is org:<company>:settings". In `test/company-tools.test.ts`, 4 cache tests go red | Also stopped up front: `test/for-tenant-only.test.ts` allows `env.CACHE` only in `src/tenant/cache.ts` |
| **3. A tool query with its WHERE clause removed** (`get_order`'s `o.org_id = $1 AND cu.org_id = $1` replaced by an always-true test) | `test/sales-sql.test.ts` (static: "get_order order filters every table it reads by the company parameter") and `test/query-check.test.ts` (same query as the owner, who bypasses RLS, versus the connector: different answers) | **The cross-tenant tool tests stay green, by design:** row-level security still hides B's rows, which is exactly what this suite proves. The bug is caught by the two SQL checks, not by a leak |
| **4 (step 11). The Durable Object name without the company** (`userState()` names the object `user:<userId>`) | **4 tests in 2 files:** `test/user-state.test.ts` ("names the object org:<orgId>:user:<userId>", "refuses an ID that could break out of its part of the name", "gives the same user ID in two companies two different objects") and `test/rate-limit.test.ts` ("the same user ID in another company has its own limit": the object's owner check refused the second company's call, so the two companies were never mixed even with the bug in place) | No leak: the owner check inside the object is the second line of defence |
| **5 (step 12). The consumer ignores the re-check of the user** (`tenantFromEnvelope()` still runs, but its answer is thrown away) | **3 tests in 1 file,** `test/import-consumer.test.ts`: "a user removed mid-import gets the remaining batches refused", "a user demoted from admin to member mid-import gets the remaining batches refused" and the DLQ's "re-checks the user too" | No other file: the authority check lives only in the consumer |
| **6 (step 12). The consumer doesn't check who started the import** (only that the import exists in the envelope's company) | **1 test,** `test/import-consumer.test.ts`: "a message naming A's company but another company's user is ignored" (the forged message refused A's import instead of being ignored) | **The cross-company test stays green, by design:** a message for company B can't even see A's import, because the transaction is B's and row-level security hides A's rows. The ownership check is the line for a forged user inside the right company |
| **7 (step 13). Same-company run visibility check removed** (`seesAllRuns()` in `src/reports/runs.ts` returns `true` for every role) | **1 test,** `test/sales-reports.test.ts`: "another member in the same company cannot read, approve, or cancel a colleague's run; a company admin can" (Member 2 read Member 1's awaiting-approval report summary) | **Cross-company tests stay green, by design:** `org_id = $1` and forced RLS still keep other companies' rows out |
| **8 (step 13). `findReport()` bypassed for caller-supplied `reportId`** (`findReport()` returns a stub `FoundReport` for any `reportId` not found in the caller's company, allowing `env.SALES_REPORTS.get(reportId)`) | **1 test,** `test/sales-reports.test.ts`: "another company (shared or enterprise) cannot read, approve, or cancel a run even with its exact reportId" (Company C reached Company A's live Workflow status `runStatus: "running"`) | Also blocked at compile/lint time if any other file touches `env.SALES_REPORTS`: `test/for-tenant-only.test.ts` restricts the binding to `src/reports/runs.ts` |
| **9 (step 13). Publish step skips D1 approver authority re-check** (`publishReport()` in `src/reports/steps.ts` skips `currentMembership()` and treats any approver ID as `admin`) | **2 tests,** `test/sales-reports.test.ts`: "refuses to publish when the approver is demoted from admin to member between approval and publish" and "refuses to publish when the approver is removed from the company before publish" (both published `{ ok: true }` instead of refusing) | No other file: publish-time authority lives only in `publishReport()` |
| **10 (step 14). `tasks/update` opens starter-only check to company admins** (`findTask(tenant, params.taskId, { anyInCompany: true })` in `src/tasks/report-tasks.ts`) | **1 test,** `test/report-tasks.test.ts`: "a member cannot get, update, or cancel a colleague's task; an admin can get and cancel, but CANNOT tasks/update" (admin's `tasks/update` returned an empty ack with `error: undefined` and delivered the confirmation event instead of returning `-32602 Task not found`) | **Second line of defence inside the Workflow:** `applyConfirmation()` also checks `answer.data.userId === params.envelope.userId`, so the admin's mismatched `userId` still cancels rather than reading orders; the handler test catches the missing starter-only check at the boundary |
| **11 (step 14). `findTask()` bypassed for caller-supplied `taskId`** (`findTask()` in `src/reports/runs.ts` returns a stub `FoundReport` when no row exists in the caller's company, allowing `env.SALES_REPORTS.get(taskId)`) | **1 test,** `test/report-tasks.test.ts`: "another company (shared or enterprise) gets -32602 Task not found from tasks/get, tasks/update, and tasks/cancel" (Company C received a live `tasks/get` reply with `error: undefined` for Company A's `taskId` instead of `-32602 Task not found`) | Also blocked at compile/lint time if any other file touches `env.SALES_REPORTS`: `test/for-tenant-only.test.ts` restricts the binding to `src/reports/runs.ts` |
| **12 (step 14). Step 14 confirmation steps skip D1 membership re-check** (`withReport()` in `src/reports/steps.ts` skips `tenantFromEnvelope()` when `whenRemoved` is passed, affecting `applyConfirmation` and `confirmationTimedOut`) | **2 tests,** `test/report-tasks.test.ts`: "cancels the task instead of continuing when the starter is removed while waiting in input_required and an answer arrives" (moved to `reading` instead of cancelling with `REMOVED_WHILE_WAITING`; caught later as `refused` on page 1) and "cancels (rather than expires) when confirmation times out after the starter was removed, and rejects forged userId" (returned `{ ok: true }` / `expired` instead of `{ ok: false, outcome: "stopped", stage: "cancelled" }`) | **Second line of defence for in-flight reads:** `readPage()` still re-checked D1 and refused before reading orders, so no data leaked, while the test caught the broken confirmation-step cancellation contract |
| **13 (step 15). The events consumer ignores the run-time re-check** (`deliver()` in `src/events/consumer.ts` still calls `tenantFromEnvelope()` but throws its answer away and carries on as an admin of the company) | **2 tests,** `test/events.test.ts`: "a subscriber removed some other way is caught by the consumer…" and "a demoted subscriber loses only the subscriptions their new role may not receive" (both: `expected 'delivered' to be 'subscriber_removed'`, so the removed member's endpoint was sent the order). Re-run after the review fixes, with the same result. "remove_member ends all…" stays green: `remove_member` now ends the subscriptions itself, before the consumer runs | No other file: the subscriber's authority lives only in the consumer. The subscription and event checks after it still held: nothing of another company could be sent |
| **14 (step 15). The subscription id without the user** (`subscriptionId()` in `src/events/handlers.ts` hashes `orgId, url, name, args`, leaving out `userId`) | **1 test,** `test/events.test.ts`: "the same URL for two users is two subscriptions, and unsubscribe only ever removes your own" (`expected 'sub_4044…' not to be 'sub_4044…'`: Bob's subscribe returned Alice's id, so it refreshed her subscription and replaced her secret with his) | **The hub's own user checks** (`find` and `remove` compare `userId`) would still stop Bob removing hers, but not the overwrite on subscribe; only this test sees it |
| **15 (step 15). A webhook host passes if *some* address is public** (`checkCallbackUrl()` in `src/events/webhook.ts` uses `addresses.some(isPublicAddress)` instead of `every`) | **5 tests in 2 files:** `test/events-unit.test.ts`, "refuses a name that resolves to" `[public, 10.0.0.5]`, `[public, ::1]` and `[public, ::ffff:127.0.0.1]`, and "by default asks DNS-over-HTTPS for A and AAAA" (a private AAAA record was let through); `test/events.test.ts`, "refuses a bad secret, URL, event or arguments before contacting the URL" (a host resolving to a public and a private address was subscribed) | Literal IPs and local names are checked before DNS, so `https://10.0.0.5/` and `https://localhost/` stayed refused; only mixed DNS answers slipped through |
| **16 (step 16). The confirmation binding without the user and the app** (`confirmationBinding()` in `src/security/confirm.ts` returns `stockroom.confirm.v1\0<orgId>` only) | **5 tests in 2 files:** `test/security-unit.test.ts`, "binds to company, user and app…" and "seals: the same caller verifies, another caller … gets 'bind'"; `test/confirmations.test.ts`, "a requestState replayed by another admin of the same company or another company's admin is refused (-32602)", "the same admin in a second app can't use the first app's state" and "a token replayed by another admin, another company or another app is refused" (a colleague's token changed the settings) | Replay by **another company** stays refused even with the bug: the binding still holds the company. The leak is inside one company, between users and apps |
| **17 (step 16). The fallback ignores the arguments digest** (`confirmDestructive()` checks only `payload.t !== tool` for a `confirmationToken`) | **1 test,** `test/confirmations.test.ts`: "a token for other arguments or another tool is refused" (`expected 'Saved. Company settings are now: …' to match /for a different set of arguments/`: a token confirmed for one change applied another) | The elicitation path has its own digest check, so its "changed arguments" test stayed green; the per-path tests are what catch it |
| **18 (step 16). An admin tool asks for the read scope** (`TOOL_SCOPES.update_company_settings` set to `READ` in `src/security/scopes.ts`) | **3 tests in 2 files:** `test/security-unit.test.ts`, "least privilege: … admin tools need admin"; `test/scopes.test.ts`, "read-only: reads work, writes and admin tools are 403" and "an admin whose app wasn't granted stockroom:admin can't use admin tools" | **The role check still held:** a member with a read-only token was refused by role, so the bug widens what an app may do for an admin, not what a member may do |

| **19 (step 18). Staging shares production's KV namespace** (`ENVIRONMENTS.staging.ids.kv` set to production's ID in `environments.ts`) | **1 test,** `test/environments.test.ts`: "has no resource name or ID in common, anywhere" (`expected [ 'kv.id' ] to deeply equal []`) | Nothing at run time would notice: both Workers would deploy, and staging's cached company settings would be served to production. Only the config comparison catches it |
| **20 (step 18). The import consumer matches queue names by suffix** (`handleQueue` in `src/imports/consumer.ts` accepts any queue ending in `-order-imports` or `-order-imports-dlq`) | **3 tests,** `test/environment-queues.test.ts`: a valid message on staging's order-imports queue, its dead-letter queue, and step 17's order-imports queue was acked and processed instead of retried (`expected [ 'msg-1' ] to deeply equal []`) | The staging events-queue case stayed green: the events consumer has its own exact check. The 17 tests in `test/import-consumer.test.ts` stayed green, and so did the control case (a message on production's own queue), because they use the right queue |
| **21 (step 18). The smoke test doesn't compare the resource with the origin** (`metadata.resource` only has to be a string, in `scripts/lib/smoke.ts`) | **1 test,** `test/smoke.test.ts`: "a server that believes it lives elsewhere …" (the expected "not https://learn-mcp-step-18…" detail was missing) | **The smoke check itself still failed,** through its `authorization_servers` comparison, so a wrong deploy would still be stopped. Only the test's exact-message assertion sees that one comparison is gone |
| **22 (step 18). CI deploys without waiting for the tests** (`needs: test` removed from `deploy-check` in `.github/workflows/step-18-tests.yml`) | **1 test,** `test/ci-workflow.test.ts`: "deploy only after the tests pass, staging before production, and only from main" | GitHub would accept the file: it is valid YAML, and the deploy jobs would start in parallel with the tests |
| **23 (step 20). Usage counted per user instead of per company** (`companyUsage()` in `src/state/user-state-client.ts` names the Durable Object `org:<orgId>:user:<userId>` when `userId` is present instead of `org:<orgId>`) | **4 tests,** `test/billing-plans.test.ts`: "counts usage per company so two members share one allowance, and 20 simultaneous calls cannot pass the limit" (admin saw `used: 2` instead of `used: 3` after a colleague's call), "checks every tool except get_my_plan and upgrade_plan when a company is at its monthly limit", "asks to confirm reports using >= 25% of monthly report-months…", and "isolates plans and usage across shared A, shared B, and enterprise E" | The pure `CompanyUsage` unit test and the downgrade tests stayed green because they call the DO directly by `orgId` or check Neon plan rules rather than per-user routing |
| **24 (step 20). Webhook trusts `metadata.orgId` instead of the server-side checkout record** (`processStripeEvent()` in `src/billing/webhook.ts` routes to `event.data.object.metadata.orgId` when present instead of `lookupBillingCompany(reference)`) | **2 tests,** `test/billing-webhook.test.ts`: "ignores forged metadata.orgId and client_reference_id naming company B, and uses the recorded plan_id" and "routes an enterprise company's checkout session to the enterprise database without touching shared companies" (both returned `{ outcome: "ignored", orgId: <forged> }` instead of `{ outcome: "applied", orgId: <recorded> }`) | **Second line of defence inside the transaction:** forced RLS and `SESSION_SQL` (`WHERE s.org_id = $1 AND s.session_id = $2`) still prevented the forged company from being upgraded; the tests caught that the forged metadata hijacked routing and dropped the real company's checkout |

All three were planted one at a time, `test/events-unit.test.ts` and
`test/events.test.ts` were run (150 tests each time: 2, 1 and 5 red, the rest
green), and each was reverted; `git diff -- src/events` was empty afterwards.

While planting bug 3, the query check's `get_order` probe turned out to use an
order number that doesn't exist in the demo data (`INV-0001`), so it could not
have caught the bug. It now uses `INV-1001`, and catches it.

Step 16's bugs 16 to 18 were planted the same way, one at a time:
`test/confirmations.test.ts` with `test/security-unit.test.ts` for 16 (51
tests, 5 red), `test/confirmations.test.ts` for 17 (26 tests, 1 red), and
`test/scopes.test.ts` with `test/security-unit.test.ts` for 18 (48 tests, 3
red). Each file was restored from a copy afterwards, and `git status -- src`
showed only the `BUGS.md` fix in `src/security/untrusted.ts`.

Step 18's bugs 19 to 22 were planted the same way, one at a time, each file
first copied to the scratchpad and copied back afterwards (`cmp` confirmed
each one was identical to its copy): `test/environments.test.ts` for 19
(12 tests, 1 red), `test/environment-queues.test.ts` with
`test/import-consumer.test.ts` for 20 (22 tests, 3 red), `test/smoke.test.ts`
for 21 (8 tests, 1 red) and `test/ci-workflow.test.ts` for 22 (9 tests, 1
red).

Step 20's bugs 23 and 24 were planted one at a time and reverted afterwards
(`git diff -- src/` was empty): `test/billing-plans.test.ts` for 23 (9 tests,
4 red) and `test/billing-webhook.test.ts` for 24 (11 tests, 2 red).

### What the suite doesn't cover (yet)

- **The outbox's SQL text isn't in the static checks.** Its statements are
  private to `src/events/outbox.ts`, so `test/sales-sql.test.ts` and
  `test/query-check.test.ts` can't list them without a source change. The
  behaviour is covered instead: every isolation test in `test/events.test.ts`
  runs the real statements as `mcp_connector` against both databases.
- **Miniflare's own queue consumer and the alarm's exact timing.** The tests
  capture the relay's messages and hand them to the consumer themselves, so
  each case decides when a delivery runs; the queue's retry delays are
  asserted as "retried or acked", not in seconds.
- **The demoted-subscriber case uses a test-only change of `RECEIVERS`**
  (order.created made admin-only for that one test, restored after), because
  today both events may go to both roles.
- **Single sign-on** (optional prompt 6) was skipped.
- **The deployed servers** are tested by hand, apart from the smoke test. See HANDOFF.md for the prompts and
  for how to confirm which database each company reached.
