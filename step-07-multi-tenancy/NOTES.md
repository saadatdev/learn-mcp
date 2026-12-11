Live MCP URL: https://learn-mcp-step-07.saadat-mcp.workers.dev/mcp

# Step 07 notes: multi-tenant MCP server

The design and the test results are in [TENANCY.md](TENANCY.md). What was
built prompt by prompt, and what is left to do by hand, is in
[HANDOFF.md](HANDOFF.md).

## Databases and resources

| What | Name | Notes |
|---|---|---|
| Worker | `learn-mcp-step-07` | deploys beside steps 1–6 |
| D1 (sign-in, tenant registry) | `learn-mcp-step-07-auth` | Better Auth tables + `tenant` |
| Shared business database | Neon `step-07` (`ep-flat-sky-bibf4ig3`) | dev: `step-07-dev`; tests: `step-05-test` (shared with steps 5 and 6, never run them together) |
| Dedicated (enterprise) database | Neon project `stockroom-enterprise`, branch `enterprise` (`ep-lively-salad-biwrl77q`) | dev: `enterprise-dev`; tests: `enterprise-test` |
| Hyperdrive, shared | `learn-mcp-step-07` → `HYPERDRIVE` | verify-full, caching off |
| Hyperdrive, enterprise | `learn-mcp-step-07-enterprise` → `HYPERDRIVE_ENTERPRISE` | verify-full, caching off |
| KV (settings cache) | `learn-mcp-step-07-cache` → `CACHE` | keys `org:<orgId>:settings` only |

## Tools (14)

who_am_i, list_company_members, describe_schema, answer_business_question,
compare_designs, list_orders, get_order, get_sales_summary, create_order,
list_my_companies, get_company_settings, update_company_settings (admin),
invite_member (admin), remove_member (admin). None takes a company or user ID.

## Cross-tenant suite

`test/tenancy/`: 150 attempts by a shared-tier company to reach a dedicated-tier
company, and every one fails. Three planted bugs were each caught. The details
are in TENANCY.md section 6. The whole suite is 591 tests.

## How to run

From this folder, with Node 24+:

```powershell
npm ci
copy .dev.vars.example .dev.vars     # BETTER_AUTH_SECRET and the local values
copy .env.neon.example .env.neon     # Neon owner URLs for migrations and the test branch, connector passwords
npm run auth:migrate:local           # sign-in tables in the local D1
npm run db:migrate:all               # every tenant database: shared and enterprise, dev and step
npm run typecheck
npm test                             # needs TEST_DATABASE_URL and TEST_ENTERPRISE_DATABASE_URL
npm run dev                          # then sign up at http://localhost:8787 and open /mcp in the MCP Inspector
npm run db:seed -- dev --email <your sign-in email>   # demo data for your company, after you sign up
npm run tenant:set-tier -- dev --email <email> --tier enterprise   # optional, before seeding: put a company on its own database
```

**Deploy:** the first deploy is `npx wrangler deploy --secrets-file <a file outside the repo>` (deleted afterwards), because the Worker must exist before a secret can be set. After that it's `npm run deploy`, plus `npm run auth:migrate:remote` and `npm run db:migrate:step` when the schema changes.

## Deploy and what I saw (10 Dec 2026)

- **Deploy:** `npx wrangler deploy --secrets-file <file outside the repo>`, then the file was deleted. Bindings: `HYPERDRIVE` (shared, Neon branch `step-07`), `HYPERDRIVE_ENTERPRISE` (the separate Neon project `stockroom-enterprise`), `AUTH_DB` (D1 `learn-mcp-step-07-auth`) and `CACHE` (KV for settings). `GET /mcp` without a token → 401.
- **Two users in two companies:**
  - User 1 signed up in **Claude** with my main email: company "saadat baig (personal)", **shared** tier.
  - User 2 signed up in **ChatGPT** with a second address (`+enterprise`): company "sheroz khan (personal)". I ran `npm run tenant:set-tier -- step --email … --tier enterprise` **before** seeding it, then seeded both companies with the demo data.
  - Because the browser was still signed in to the server as user 1, ChatGPT went straight to "Allow access?" for user 1. I deleted the server's cookie in the browser so the second sign-up page appeared. The token each client holds speaks for one user and one company for its whole life.
- **Which database each company reached** (read-only queries as the owner in the Neon console tools):
  - Shared database (`step-07`): user 1's company with 121 orders, alongside other test companies, each with its own `org_id`.
  - Enterprise database (`stockroom-enterprise`): **only** user 2's company. It doesn't exist in the shared database at all.
- **ChatGPT, user 2 (`chatgpt.png`, `chatgpt-confirm-order.png`):** "Record an order for Bilal Hardware Store… 4 × Emulsion paint white 4L" → ChatGPT asked me to confirm, then `create_order` made **INV-1122** dated 2026-12-10. A query on the enterprise database shows INV-1122 there, and user 2's company now has 122 orders.
- **ChatGPT, user 2 (`chatgpt-change-currency.png`):** "Change my company currency to USD" → user 2 is an admin, so `update_company_settings` changed PKR → USD (stored in Neon, cache in KV cleared).
- **Claude, user 1 (`claude.png`, `claude-recent-orders.png`):** "Show me order INV-1122" → **"couldn't find INV-1122"**: user 1's company ends at INV-1121. The order exists, but in another company's database, and `get_order` answers exactly as it would for a number that exists nowhere.

## Practice

Not done yet: I'll answer the 15 practice questions before opening the answers and add my score here.

## Reflection

- What I learned: multi-tenancy is a decision per kind of customer, not one switch. Small companies share one database and row-level security keeps them apart; an enterprise customer gets its own Neon project and its own Hyperdrive config, and a tenant router picks the right one from the verified token, so no tool knows which tier it is on and no tool accepts a company or user ID as input.
- What was hard, and how I got past it: proving it with real users, not only tests. The second user kept landing as the first, because the browser was still signed in to the server; deleting the server's cookie gave me a clean sign-up. Then the tier had to be set before seeding, because the router refuses to move a company that already has data.
- What I will learn next on my own: how to migrate a company from the shared tier to its own database once it already has data (copy, verify, switch the tenants row, then delete), and how to run one migration across many tenant databases safely when one of them fails halfway.
