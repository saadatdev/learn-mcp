# Step 07 hand-off

What Claude did for each prompt of the step 07 README, in order, and what is
left for you. Nothing here was committed, pushed or deployed. No password or
connection string appears in this file (hosts only).

## For Saadi

Everything you must do by hand, collected in one place. Each prompt's section
below says where an item came from.

1. **Review, then commit in GitHub Desktop.** Nothing was committed or pushed.
   Look over `TENANCY.md`, this file and the diff.
2. **Create the secrets file** `C:\Users\Admin\Desktop\hackathon\_command-center\step07.secrets`.
   It holds one line, `BETTER_AUTH_SECRET=<a new value>`, different from
   `.dev.vars`. To make a value: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
3. **Deploy:**
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-07-multi-tenancy
   npm run typecheck; if ($?) { npm test }
   npx wrangler deploy --secrets-file ..\..\_command-center\step07.secrets
   ```
   Then check that `/mcp` answers 401.
4. **Sign up two users** (user 1 in Claude, user 2 in ChatGPT) and seed them:
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   ```
   Run `set-tier` **before** seeding user 2: it refuses once a company has rows.
5. **Make user 1 a member of user 2's company:** ask ChatGPT, as user 2, to
   invite user 1 (`invite_member`), then open the link signed in as user 1 and
   press **Join**.
6. **Run the client prompts** in "Prompt 7 → Deploy and try it → 3". Save
   `claude.png` and `chatgpt.png`, showing two users each seeing only their own
   data and a cross-company order request refused. Crop out anything private.
7. **Confirm which database each company reached:** `npx wrangler tail
   learn-mcp-step-07 --format pretty` (`db_route` lines) and
   `npm run db:activity -- step` (details in "Prompt 7 → 4").
8. **NOTES.md:** replace the placeholder note on the first line once the URL
   works, and write your three Reflection lines at the end.
9. **Decide on two things I chose**, both explained below. Say if you want
   either changed:
   - "verified email" means the signed-in account's email, because the server
     sends no email (Prompt 5 → Decisions, TENANCY.md section 5);
   - the new read-only `get_order` tool (Prompt 7 → Decisions).
10. **Tag `step-07-done` and push** in GitHub Desktop, then update the form
    (SUBMITTING.md section 8).

Optional:
- Try both tiers locally with `npm run dev` (Prompt 4 → For Saadi).
- If the deployed company picker loops when you pick a company, tell me
  which client and browser.

---

## Prompt 1: copy step 06 into step 07

**What changed**

- Copied every tracked source and config file from `step-06-neon-production/`
  (88 files). Skipped the README, NOTES.md, the screenshots, `node_modules/`
  (installed fresh with `npm install`), `.wrangler/` and both secret files. The
  `.dev.vars` and `.env.neon` your reviewer wrote were not touched.
- Renamed the step everywhere it is a name: Worker `learn-mcp-step-07`,
  `package.json`, the MCP server name, `BETTER_AUTH_URL`
  (`https://learn-mcp-step-07.saadat-mcp.workers.dev`), Postgres
  `application_name`s, branch names in scripts and messages.
- `compatibility_date` is **2026-12-09**. Your clock said 10 December, but
  that's local time (UTC+5). In UTC it was still 9 December, and Miniflare
  refuses a date that is ahead of UTC (AGENTS.md says the same).
- New Cloudflare resources, all named for step 07:
  - D1 `learn-mcp-step-07-auth` (`f27b868d-5983-4ec9-845c-aae3fb04db5b`).
    The Better Auth migration is applied locally and remotely.
  - Hyperdrive `learn-mcp-step-07` (`c091d3bf70854309913570d9f25bba86`).
    It points at step-07 (`ep-flat-sky-bibf4ig3`) as `mcp_connector`, with
    `verify-full`, CA `3a148502-…` and caching disabled. I created it with
    `npm run hyperdrive:create`, which masks the password.
- Neon:
  - step-07-dev (`ep-long-cherry-bitj9fz4`) and step-07 (`ep-flat-sky-bibf4ig3`)
    already had migrations 1–6 (dry run: 6 applied, 0 pending).
  - I set the `mcp_connector` password on both with `npm run db:connector`.
    Both logins checked out with `bypassrls=false`.

**Tests:** typecheck passes; 23 files, **362 tests**, all pass.

**Decisions:** none beyond the UTC date above.

**For Saadi:** nothing yet.

---

## Prompt 2: tenancy decision record

**What changed**

- New [TENANCY.md](TENANCY.md):
  - the comparison of shared schema + RLS, schema per tenant and database
    (or Neon project) per tenant, on isolation, cost, migrations, noisy
    neighbours, backups and compliance (sources: the Neon multitenancy guide,
    the PostgreSQL docs and book lessons 18.9–19.12);
  - the decision: shared + RLS for most companies, a dedicated Neon database
    for an enterprise tier;
  - an inventory of every place the server touches company data (tools,
    resources, prompts, KV, logs, pages, scripts), with how each gets the
    tenant context;
  - a company's life: in, changes, enterprise move, close.
- New NOTES.md skeleton: the live URL line first (a placeholder until you
  deploy), the resources table, a Practice line, and the Reflection heading last.
- No code changes (plan only, as the prompt says).

**Tests:** typecheck passes; 23 files, **362 tests**, all pass (unchanged: no code changed).

**Decisions (please check)**

- **The tenant registry lives in D1** (table `tenant`: `org_id`, `tier`,
  `database_binding`), not in Neon:
  - It is the catalog Neon recommends keeping outside the tenant databases.
  - The router needs it before it knows which database to open.
  - It is read in the same D1 query that already re-checks membership on
    every request, so it costs no extra round trip.

  AGENTS.md says D1 holds auth data only. I treat this as control data about a
  company (it extends Better Auth's `organization` table) and say so in
  TENANCY.md. Tell me if you'd rather have it in Neon.
- **A company with no `tenant` row is `shared`.** Only an operator script can
  write an `enterprise` row; no tool can change a tier.
- **The enterprise database keeps row-level security on**, with the same
  migrations, so the tools have no "dedicated" code path.

**For Saadi:** read the "Decisions" above and TENANCY.md section 2. Nothing to run.

---

## Prompt 3: one tenant context per request

**What changed**

- **New `src/tenant/context.ts`:** the `TenantContext`
  `{ orgId, userId, role, tier, database, clientId, requestId }`.
  - `resolveTenant()` builds it from the verified token's `org_id` and `sub`,
    plus one D1 query that re-reads membership and role on every request.
  - `tenantFrom(authInfo)` reads it in the server factory and fails closed if
    it is missing.
  - `currentRole` and `toRole` moved here from `src/auth/identity.ts`.
- **`src/auth/identity.ts` now only verifies the token.** It then asks the
  tenant module for the context; a removed member gets a 403 before MCP, and
  the refusal is logged as `not_a_member`.
- **Every tool, `createServer` and `forTenant` take `TenantContext` instead of
  `Identity`.** Server version 0.6.0. The server is still tools-only (no
  resources or prompts), so the tools are every handler there is.
- **New `src/tenant/keys.ts`:**
  - `tenantKey(ctx, ...parts)` → `org:<orgId>:part:…`. It refuses no parts, a
    part containing `:` (which could spell another company's prefix), spaces,
    and a malformed company.
  - `tenantObjectName(ctx)` → `org:<orgId>:user:<userId>`, or `org:<orgId>`
    with `{ companyWide: true }`.
  - The `TenantEnvelope` type `{ orgId, userId, requestId }` with a strict Zod
    schema, `envelopeFor(ctx)`, and `tenantFromEnvelope()`. That last one
    re-checks membership and returns the role the user has now, or `null` once
    they've been removed (for steps 12–15).
- **New tests:**
  - `test/tenant-context.test.ts` covers the helpers, the envelope re-check
    after a demotion and a removal, and `resolveTenant`.
  - `test/tenant-negative.test.ts` covers:
    - a removed member's still-valid token (403 on `tools/list` and
      `tools/call`);
    - a demoted admin calling `list_company_members` (403-style refusal);
    - no tool input property named org, company, tenant, organization, user
      or member;
    - `orgId`, `org_id`, `organizationId` and `userId` naming a seeded company
      sent to who_am_i, list_orders and get_sales_summary: the caller still
      gets only their own (empty) company.
- **`test/for-tenant-only.test.ts`:** the "reads the Hyperdrive binding" rule
  now matches binding reads (`env.HYPERDRIVE…`, or any computed `env[...]`)
  instead of the bare word. It flagged the registry's binding *name* in the
  tenant module, which is data, not a read.

**Tests:** typecheck passes; 25 files, **390 tests**, all pass.

**Decisions**

- Tools still ignore unknown arguments (Zod's default), as in step 6, rather
  than rejecting them. Some clients add extra fields, and the tests prove an
  extra company argument changes nothing.
- In this prompt the tier is always `shared` (`HYPERDRIVE`); prompt 4 reads it
  from the registry.

**For Saadi:** nothing to run.

---

## Prompt 4: route shared and dedicated tenants

**What changed**

- **Tenant registry:** D1 migration `migrations/0002_tenants.sql`, table
  `tenant (org_id, tier, database_binding)`.
  - CHECK constraints: shared ⇔ `HYPERDRIVE`, enterprise never `HYPERDRIVE`,
    and the binding must start with `HYPERDRIVE`.
  - Applied locally and remotely to `learn-mcp-step-07-auth`.
  - The tenant module reads it in the same query as membership (LEFT JOIN; no
    row = shared).
- **Tenant router `src/db/router.ts`:** maps `tier` + `database` onto an
  allow-list of bindings (`HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`). It fails
  closed when the tier and binding disagree or the binding is unknown, and logs
  `{event: "db_route", orgId, requestId, tier, database}` (names only) so you
  can see in `wrangler tail` which database each request reached.
- **`forTenant(tenant, …)`** now takes a `TenantRoute` (`orgId`, `tier`,
  `database`) and asks the router where to connect. Tools pass their context
  and never see the routing fields.
- **The dedicated database** is the Neon project `stockroom-enterprise`:
  - `npm run db:migrate:all` applied migrations 1–6 to `enterprise-dev`
    (`ep-misty-bird-bi0va613`) and `enterprise` (`ep-lively-salad-biwrl77q`).
  - `npm run db:connector -- dev|step` set the `mcp_connector` password on
    both (`bypassrls=false`).
  - New Hyperdrive config `learn-mcp-step-07-enterprise`
    (`91f9f97a30184b048d8284c413c6b234`): verify-full, CA `3a148502-…`,
    caching disabled. It is bound as `HYPERDRIVE_ENTERPRISE` in
    `wrangler.jsonc`.
  - `npm run db:activity -- step --policies` shows the same forced
    `tenant_isolation` policy on all 10 tables in both databases.
- **Scripts across every tenant database**, all driven by one list,
  `scripts/lib/tenant-databases.ts`:
  - `db:migrate:dev`, `db:migrate:step` and the new **`db:migrate:all`**
    migrate every tenant database (shared and enterprise). They report each
    one, and still try the others when one fails.
  - `db:connector`, `db:activity` and `dev` cover every database too (`dev`
    points `HYPERDRIVE` at step-07-dev and `HYPERDRIVE_ENTERPRISE` at
    enterprise-dev).
  - `hyperdrive:create` takes `--database shared|enterprise`.
  - `db:seed` now puts a company's demo data in the database its registry row
    names.
  - New **`tenant:set-tier`** writes a company's registry row. It refuses if
    the company already has rows in its current database, so data can never
    be stranded.
- **Tests:**
  - The global setup wipes and migrates **both** test branches (step-05-test
    and enterprise-test) and sets the connector password on each.
  - The wipe guard refuses either test URL if it matches any of the four real
    databases or the other test URL.
  - Vitest binds `HYPERDRIVE_ENTERPRISE` to enterprise-test.
- **New `test/router.test.ts`:**
  - the router's mapping and four fail-closed cases;
  - the router and the scripts list the same bindings;
  - the registry's CHECKs;
  - a marker row seen only in the right database;
  - an enterprise company end to end: its data lives only in the dedicated
    database, `list_orders` counts match each database, and `create_order`
    writes only to the dedicated database;
  - a static check that no file in `src/tools` or `src/sales` mentions the
    tier, a binding or "enterprise".
- **`test/for-tenant-only.test.ts`:** only `src/db/client.ts` may import pg or
  make a client, and **only `src/db/router.ts`** may read a Hyperdrive binding.

**Tests:** typecheck passes; 26 files, **402 tests**, all pass.

**Decisions**

- The enterprise database also holds the demo company's rows (`org_demo`,
  loaded by migration 0001). Row-level security hides them from every real
  company, and `copyDemoCompany` reads them to seed.
- I didn't seed the dev branches: the dev seed needs a user who has signed in
  to `npm run dev` locally, and there is none yet. The command is under
  "For Saadi".

**For Saadi** (optional, local only): to try both tiers with `npm run dev`:

1. Sign in once through the MCP Inspector against `http://localhost:8787/mcp`.
2. Run `npm run db:seed -- dev --email <you>`.
3. For an enterprise company, first run
   `npm run tenant:set-tier -- dev --org <id> --tier enterprise`, then seed
   with `--org <id>`.

## Prompt 5: company settings, members and switching

**What changed**

- **Neon migration `db/migrations/0007_company_settings.sql`** (new; earlier files untouched):
  - table `public.company_settings` (`org_id` PK, `currency`, `fiscal_year_start`, `sales_threshold`, `updated_at`, `updated_by`), with CHECKs on every column;
  - row-level security ENABLED and FORCED, with the same `tenant_isolation` policy as every other business table;
  - `mcp_connector` may SELECT, INSERT and UPDATE (no DELETE); TRUNCATE is revoked from both roles.
  - `npm run db:migrate:all` applied it to all four tenant databases: step-07-dev, step-07, enterprise-dev and enterprise. The test setup applies it to both test branches.
- **KV namespace `learn-mcp-step-07-cache`** (`0528ff977ff34591994913c190c0730b`), bound as `CACHE`.
  - Only `src/tenant/cache.ts` touches it (static test), and every key comes from `tenantKey(ctx, part)`.
  - Settings are cached under `org:<orgId>:settings` for 5 minutes.
  - An entry that fails the Zod schema is ignored and reloaded.
- **`src/company/settings.ts`:** reads and a one-statement upsert, both through `forTenant`, with the company as `$1`.
  - A partial change keeps the other fields (`COALESCE`).
  - The cache entry is deleted after the commit.
- **Five new tools** (13 in all):

  | Tool | Who | Annotations |
  |---|---|---|
  | `list_my_companies` | anyone | read-only. Names and roles only, no IDs. Says to disconnect and reconnect to switch; no tool switches |
  | `get_company_settings` | anyone | read-only. Defaults PKR, July, 0 until changed |
  | `update_company_settings` | admin | destructive, idempotent |
  | `invite_member` | admin | not destructive, idempotent (re-invite renews the same link), not open-world (no email) |
  | `remove_member` | admin | destructive, idempotent |

  - The admin tools share `src/tools/admin-only.ts`. It re-reads the role from D1 right before acting and returns `403 Forbidden: only admins of <company> can …, … Nothing was changed.`
  - Members are named by email; no tool takes a company or user ID.
- **`src/auth/members.ts`:** invite and remove write through Better Auth's adapter (`auth.$context.adapter`), in the plugin's row shape.
  - Invitations last 48 h.
  - Removing a person also cancels their pending invitations in that company.
  - An admin can't remove themselves.
  - "Not a member" reads the same for a stranger as for an address that doesn't exist.
- **`/accept-invitation` page** in `src/auth/pages.ts`:
  - If you're signed out, it shows a sign-in or create-account form, with the invited address masked.
  - If you're signed in as the wrong address, it returns a 403 with a sign-out button.
  - If you're signed in as the right address, it shows **Join** and **Decline**, which call the plugin's own accept and reject endpoints. The plugin re-checks the email match.
  - Expired, used or made-up links return 404.
- **`organization()`** now states `invitationExpiresIn: 48h` and `requireEmailVerificationOnInvitation: false` explicitly, with the reason.
- **TENANCY.md section 5** records the limit: the server sends no email, so account emails are never verified, and what contains that.

**Tests: 436 passing in 27 files** (`npm run typecheck` clean). Log: `C:\Users\Admin\AppData\Local\Temp\claude\1398c454026f2362\113397de-d650-40b5-bbf1-512841c11af5\scratchpad\s7-p5.log`.

- New `test/company-tools.test.ts` (19 tests):
  - defaults with no row;
  - the KV key is exactly `org:<orgId>:settings`, and nothing else;
  - partial updates write Neon and clear the cache;
  - a planted cache entry is served until an update clears it;
  - a malformed cache entry is ignored;
  - bad values are refused;
  - an enterprise company's settings land only in the enterprise database;
  - invite (lower-cased, 48 h, one row) and re-invite (same link);
  - the accept page for a signed-out visitor, the wrong account (403 from both the page and the plugin), the right account (joins, then the picker appears on reconnect), a used link and an expired one;
  - `list_my_companies`;
  - a member gets 403 from all three admin tools, and nothing changes;
  - self-removal is refused, and a stranger gets the same answer as nobody;
  - a removed member is refused (HTTP 403) on their very next call, and their stray invitation is cancelled.
- Extended:
  - `data-matrix` (the new table, its write probe, B's UPDATE with no WHERE touching nothing of A's, DELETE refused, both new read tools in the every-tool matrix);
  - `roles` (the exact grants);
  - `sales-sql` and `query-check` (the settings SQL);
  - `for-tenant-only` (the KV rule, and `src/company` may import only `forTenant`);
  - the `router` static glob (`src/company`);
  - `tool-list` (13 tools, with annotations).

**Decisions**

- **"Verified email" means the email on the signed-in account, checked server-side by Better Auth's endpoint.** It can't mean "proven by email", because there is no email service and `requireEmailVerificationOnInvitation: true` would stop everyone. TENANCY.md section 5 explains the remaining risk and its mitigations: random single-use link, 48 h expiry, masked address, member role by default, reversible with `remove_member`. **Review this:** if you'd rather invitations wait for a real email service, say so.
- Settings live in each company's **own** tenant database (enterprise settings in the enterprise database), and KV is only a cache.
- `remove_member` revokes nothing in D1's token tables. The per-request membership check is what locks the person out; their token simply stops working for that company.

**For you:** nothing to run for prompt 5. The migration is already applied to all four branches, and the KV namespace exists. Local `npm run dev` picks up the KV binding automatically (local storage).

## Prompt 7: prove isolation (and everything for the deploy except the deploy itself)

**What changed**

- **New `test/tenancy/`**, which runs with `npm test`:
  - `fixtures.ts`: company A on the **shared** tier (demo data) and company B on the **dedicated** tier (demo data plus the markers `TENANT-B`, `INV-8888` and its own EUR settings in the enterprise database, cached in KV).
  - `cross-tenant.test.ts` (79 tests):
    - every read tool, plain and with B's IDs smuggled in;
    - a guessed order number, a shared order number, a forged cursor;
    - `create_order` with B's customer and product;
    - `remove_member` with B's admin;
    - guessed resource URIs and prompt names;
    - the tool list;
    - KV keys.
  - `rls-without-where.test.ts` (61 tests):
    - 22 tool queries with every `<alias>.org_id = $1` cut out, run as A on the shared database **and as A misrouted to B's dedicated database**;
    - `SELECT *` with no WHERE on 7 tables;
    - an UPDATE with no WHERE;
    - an INSERT of a row for B (refused with `42501`).
  - `switch-and-remove.test.ts` (10 tests):
    - the picker refuses B (403);
    - `set-active` with B's ID returns 403;
    - a token with `org_id` edited to B returns 401;
    - no switch tool exists;
    - on **both tiers**: removal, so the next call gets 403; the old link refused; a demoted admin loses the admin tools.
- **New read-only tool `get_order`** (14 tools in all): one order by number, such as INV-1042. I added it because README prompt 7 (guessed order IDs) and prompt 8 (ask for another company's order by ID) need a by-number lookup to be meaningful.
  - An order that exists only in another company gets **the same words** as one that exists nowhere.
  - Its SQL is covered by the static check, the query check and the data matrix.
- **Test helper fix (`test/oauth.ts`):** Better Auth remembers consent per app, user and company. So reconnecting to a company you already allowed skips the consent page (correct behaviour, now expected by the helper). A debug run confirmed that the picker itself appears on every reconnect, as it should.
- **Query check fix:** its `get_order` probe used `INV-0001`, which isn't a demo order number. It now uses `INV-1001`, and catches planted bug 3.
- **TENANCY.md section 6:** the full results table, the planted bugs and what isn't covered yet.

**Tests: 591 passing in 30 files**; `npm run typecheck` is clean. `npx wrangler deploy --dry-run` bundles with all five bindings. The remote D1 has no pending migrations, and Neon migration 0007 is on `step-07` and `enterprise`. Log: `C:\Users\Admin\AppData\Local\Temp\claude\1398c454026f2362\113397de-d650-40b5-bbf1-512841c11af5\scratchpad\s7-p7.log`.

**Planted bugs** (each was put in, run, then removed; logs `plant1.log`, `plant2.log`, `plant3.log` and `plant3b.log` in the same scratchpad folder):

| Bug | Red |
|---|---|
| Router ignores the tier (always the shared binding) | 17 tests in 4 files (router, tenancy setup checks, every "as A in B's database" probe, enterprise-tier removal) |
| Settings KV key without the company | 8 tests in 2 files, including "get_company_settings gives A nothing of B's": A was served B's cached EUR settings |
| `get_order` SQL without `org_id = $1` | `sales-sql` (static) and `query-check` (owner versus connector). The cross-tenant tool tests stay green because row-level security still blocks B. That is the point of that test |

**Decisions**

- `get_order` was added (read-only, no company input). Say if you'd rather not have it; the guessed-ID tests would then rely on `list_orders` filters and the forged cursor alone.
- The suite's B is on the dedicated tier in its own test database (`enterprise-test`), so "A misrouted to B's database" is a real cross-database test, not a simulation.

### Deploy and try it (for you)

**1. Deploy** (PowerShell, from `step-07-multi-tenancy`):

```powershell
cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-07-multi-tenancy
npm run typecheck; if ($?) { npm test }
npx wrangler deploy --secrets-file ..\..\_command-center\step07.secrets
```

The secrets file holds only `BETTER_AUTH_SECRET=<a value different from .dev.vars>`. Check the deploy worked:

- `https://learn-mcp-step-07.saadat-mcp.workers.dev/mcp` answers **401**;
- `https://learn-mcp-step-07.saadat-mcp.workers.dev/.well-known/oauth-protected-resource/mcp` returns JSON.

**2. Two users in different companies**: one shared-tier, one enterprise. Use different browsers or a private window for each.

1. **User 1 (shared tier), in Claude.**
   - Add the connector `https://learn-mcp-step-07.saadat-mcp.workers.dev/mcp`, choose **Create account**, and allow.
   - This creates the personal company "<name> (personal)", on the shared tier.
   - Then seed its demo data into the shared database: `npm run db:seed -- step --email <user1 email>`
2. **User 2 (enterprise), in ChatGPT**, added as a custom MCP server under **ChatGPT Plugins** (formerly developer mode).
   - Add the same URL, create an account with a **different** email, and allow.
   - **Make this second company the enterprise tenant before seeding it** (`set-tier` refuses once the company has rows):

     ```powershell
     npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
     npm run db:seed -- step --email <user2 email>
     ```

     The seed goes to the enterprise database because the registry now says so.
   - No reconnect is needed: the tier is read from D1 on every request. To check the registry row: `npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT org_id, tier, database_binding FROM tenant"`.
3. **A user in two companies.**
   - As user 2 in ChatGPT, ask: *"Invite <user1 email> to my company as a member."*
   - Copy the link it returns, open it in **user 1's** browser, sign in as user 1, and press **Join**.
   - User 1 is now in two companies: their own (admin, shared) and user 2's (member, enterprise).

**3. Prompts to try** (README prompt 8). Take screenshots for `claude.png` and `chatgpt.png`.

- As user 1 in Claude (own company, admin):
  - *"Who am I signed in as, and which companies am I in?"* uses `who_am_i` and `list_my_companies`.
  - *"List my 5 most recent orders."*
  - *"Change my company's currency to USD and the large-sale threshold to 250000."* Allowed: you're an admin here.
- As user 2 in ChatGPT (enterprise company, admin):
  - *"List my orders from November."*
  - *"Record an order for bilal@bilalhardware.example: 2 × Copper wire 2.5mm (90m coil)."* Note the new INV number it returns, such as INV-1041.
- **Another company's order by ID:** as user 1 in Claude, in their own company, ask *"Show me order INV-1041"*, using user 2's new number. Expect *"Not found in your company: no order numbered INV-1041 …"*. Don't create orders in user 1's company first, or it may get the same number.
- **Reconnect as a different company:** in Claude, disconnect the connector and connect again as user 1. The **Choose a company** page appears; pick **user 2's company**. Then:
  - *"Which company am I in now?"* shows user 2's company, as a member.
  - *"List my orders"* shows user 2's orders (from the enterprise database).
  - *"Change the currency to EUR"* is **refused (403)**: you're a member here.
- **Pick each company in turn on the deployed server:**
  1. Disconnect, reconnect, pick user 1's own company, and check with *"Which company am I in?"*.
  2. Disconnect and reconnect again, pick user 2's company, and check again.

  If the picker **loops** (keeps coming back after you pick), note which browser and client, and tell me. The tests prove the local flow, but cookies on the deployed origin can differ.
- **Removal:** as user 2 in ChatGPT: *"Remove <user1 email> from my company."* Then in Claude, while connected to user 2's company, ask anything: the call is refused (the server answers 403 "no longer a member"). Reconnect and pick user 1's own company to carry on.

**4. Confirm which database each company's queries reached** (any one of these is enough; the first is the clearest):

- **Live log:** run `npx wrangler tail learn-mcp-step-07 --format pretty` while you use the tools. Every query logs one line, for example:
  - `{"event":"db_route","orgId":"<user 1's company>","tier":"shared","database":"HYPERDRIVE",...}`
  - `{"event":"db_route","orgId":"<user 2's company>","tier":"enterprise","database":"HYPERDRIVE_ENTERPRISE",...}`

  It logs names only, never a connection string.
- **Sessions on each database:** `npm run db:activity -- step` lists `mcp_connector` sessions from Cloudflare addresses, separately for **shared (step-07)** and **enterprise (enterprise)**. Use the tools as only one of the users, then run it: only that user's database shows new sessions.
- **Where the rows are:** in the Neon console, on project `fancy-scene-11583694` branch `step-07` and project `stockroom-enterprise` branch `enterprise`, run `SELECT org_id, count(*) FROM orders GROUP BY org_id;`. User 2's company appears only in the enterprise project, and user 1's only in the shared one. The order created in step 3 is in the enterprise database.
- **Hyperdrive metrics:** Cloudflare dashboard → Hyperdrive → `learn-mcp-step-07` and `learn-mcp-step-07-enterprise`. Each shows queries only when its tier's company is used.
