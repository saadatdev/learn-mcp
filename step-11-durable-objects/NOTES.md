Live MCP URL: https://learn-mcp-step-11.saadat-mcp.workers.dev/mcp


# Step 11 notes: per-user state with Durable Objects

[HANDOFF.md](HANDOFF.md) records what was built in each prompt, the test runs, and what is left to do by hand. [TENANCY.md](TENANCY.md) has the isolation record, including step 11's section.

## Databases and resources

| What | Name | Notes |
|---|---|---|
| Worker | `learn-mcp-step-11` | deploys beside steps 1 to 10 |
| Durable Object | class `UserState` → binding `USER_STATE` | SQLite-backed (wrangler migration `v1`, `new_sqlite_classes`); one object per user per company, named `org:<orgId>:user:<userId>` |
| D1 (sign-in, tenant registry) | `learn-mcp-step-11-auth` | its own; starts empty, so users sign up and tiers are set again |
| Shared business database | Neon `step-11` (`ep-old-frost`) | dev: `step-11-dev` (`ep-red-hat`); tests: `step-05-test` |
| Dedicated (enterprise) database | Neon `stockroom-enterprise`, branch `step-11` (`ep-silent-haze`) | dev: `step-11-dev` (`ep-lingering-pond`); tests: `enterprise-test` |
| Hyperdrive | `learn-mcp-step-11` → `HYPERDRIVE`; `learn-mcp-step-11-enterprise` → `HYPERDRIVE_ENTERPRISE` | `mcp_connector`, verify-full with Neon's CA, caching off. **The enterprise config is still to create:** the account is at Cloudflare's limit of 10 Hyperdrive configs (HANDOFF.md, "For Saadi") |
| KV (settings cache) | `learn-mcp-step-11-cache` → `CACHE` | keys `org:<orgId>:settings` only |
| Workers AI | `AI` binding | `@cf/baai/bge-m3`, for step 8's search tools |
| Vars | `WRITE_LIMIT` `"20"`, `WRITE_WINDOW_SECONDS` `"60"` | the write rate limit |

**New migration:** `0011_order_draft_id.sql` (`orders.draft_id`, unique per company), applied to `step-11-dev` and `step-11` in both projects.

## What step 11 added

**A Durable Object per signed-in user.** A Durable Object is a small server with its own storage that exists once per name, anywhere in the world. Every request for the same name reaches the same object, and it handles one request at a time. That makes it the right home for small state that must be exactly right for one user: here, a draft order and a rate-limit counter. It is not a business database: orders still go to Neon, under row-level security.

- **Draft orders over several messages.**
  - `add_to_draft` adds one product per call. It can also set the customer and the date. The product and customer are checked against the caller's catalog straight away.
  - `view_draft` shows the lines at today's prices, with an estimated total.
  - `clear_draft` throws the draft away.
  - `submit_draft` saves the draft through `create_order`'s own logic (validation, the D1 role re-check, one transaction, prices copied from the catalog). It clears the draft **only after** the order is saved.
  - **Submitting twice never makes two orders.** The order records the draft's ID (`orders.draft_id`, unique per company). So if clearing the draft fails after the order committed, a retry returns the saved order with `alreadySaved: true`.
- **The write rate limit: at most 20 write-tool calls per user in any 60 seconds.**
  - It covers all nine write tools. The check comes first, so a refused call does nothing.
  - The error says when to retry, to the second, and that read-only tools still work.
  - The object answers one call at a time and the check has no `await` in it, so even 25 calls sent at the same instant let exactly 20 through. The tests prove it at the object and through `/mcp`.
- **An alarm clears a draft untouched for 24 hours**, even if the user never comes back. After that, an idle user's object stores nothing at all.
- **`/mcp` is still stateless** (`createMcpHandler`). A tool asks the user's object for what it needs during the call and keeps nothing itself.
  - This is not the old `McpAgent` pattern, which made one object per MCP **session**.
  - Here the object belongs to a **user in a company**, so the same draft is there from Claude, from ChatGPT and from a new chat.

## Tenant isolation

- Every `UserState` object is named `org:<orgId>:user:<userId>`.
  - The name is built in one file (`src/state/user-state-client.ts`) with step 7's `tenantObjectName()`, from the company and user in the verified token.
  - No tool takes a company, a user or an object name as input, and a test fails the build if any other file reaches the binding.
- **Second line of defence:** each object records its owner on first use and refuses a call that states anyone else.
- **What the tests show:**
  - the same user ID in two companies gets two objects, and two rate limits;
  - two members of one company have separate drafts;
  - smuggled `orgId`/`userId` arguments are ignored;
  - `view_draft` and `add_to_draft` are in the data matrix and the cross-tenant suite.
- **Planted bug:** naming the object `user:<userId>` (no company) turned 4 tests red in 2 files. See TENANCY.md.
- The whole suite passes: **43 files, 798 tests.**

## How to run

From this folder, with Node 24+:

```powershell
npm ci
copy .dev.vars.example .dev.vars     # BETTER_AUTH_SECRET and the local values
copy .env.neon.example .env.neon     # Neon owner URLs for migrations and the test branch, connector passwords, Workers AI token
npm run auth:migrate:local           # sign-in tables in the local D1
npm run db:migrate:all               # every tenant database: shared and enterprise, dev and step
npm run build                        # skill files and widget bundles
npm run typecheck
npm test                             # needs TEST_DATABASE_URL and TEST_ENTERPRISE_DATABASE_URL
npm run dev                          # then sign up at http://localhost:8787 and open /mcp in the MCP Inspector
npm run db:seed -- dev --email <your sign-in email>   # demo data for your company, after you sign up
npm run tenant:set-tier -- dev --email <email> --tier enterprise   # optional, before seeding: put a company on its own database
npm run embed -- dev --email <email> --policies company-a   # embed products and policy documents (uses the Workers AI daily allowance)
npm run eval:retrieval               # the retrieval question set and threshold
```

**Deploy:** the first deploy is `npx wrangler deploy --secrets-file <a file outside the repo>` (deleted afterwards), because the Worker must exist before a secret can be set. After that it's `npm run deploy`, plus `npm run auth:migrate:remote` and `npm run db:migrate:step` when the schema changes.

## Deploy and what I saw

- **Deploy (11 Dec 2026):** `npm run build`, then `npx wrangler deploy --secrets-file <file outside the repo>`; the first deploy created the `UserState` Durable Object class. Bindings: `USER_STATE` (Durable Object), `CACHE`, `AUTH_DB` (`learn-mcp-step-11-auth`), `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-11-enterprise`), `AI`, and `WRITE_LIMIT=20`, `WRITE_WINDOW_SECONDS=60`. `GET /mcp` without a token → 401.
- **Hyperdrive limit:** the free plan allows 10 Hyperdrive configs per account and steps 06–10 had used all 10. Rather than delete an earlier step's config (which would break that step's live enterprise tenant), I moved the account to Workers Paid (25 configs) and created `learn-mcp-step-11-enterprise`.
- **Two users:** user 1 in **Claude** (shared tier), user 2 in **ChatGPT** (`+enterprise`, enterprise tier before seeding).
- **Claude (`claude.png`):** a draft built over separate messages (10 × Hex nut M8, then 5 × Copper wire 2.5mm, then "show me my draft", then "submit it") → `submit_draft` saved **INV-1122** for Bilal Hardware Store, PKR 62,700, and said the draft is empty again.
- **ChatGPT (`chatgpt.png`):** the same flow in the enterprise company → "Order submitted successfully", **INV-1122**, PKR 62,700. Same order number in both companies, because each company numbers its own orders in its own database.
- **Rate limit (`claude-ratelimit.png`):** with the real limit (20 writes per 60 s) I sent 22 `add_to_draft` calls from Claude and **none was refused**: Claude runs "parallel" calls one after another, about 3 s apart, so the 60-second window slides and 20 never land inside it. For the screenshot I redeployed with a **demo limit of 5** (`--var WRITE_LIMIT:5`): calls 1–5 succeeded and calls 6 and 7 failed with *"Rate limit reached: you can make at most 5 changes … every 60 seconds … Nothing was done by this call. Try again in 35 seconds … Read-only tools such as view_draft and list_orders still work now."* Then I cleared the test draft and redeployed with the real limit of 20. The tests prove 20 exactly with truly simultaneous calls (25 sent at once, 20 let through). I didn't capture the rate-limit error in ChatGPT.
- **Lesson:** a per-minute limit that a human-paced client can't reach still protects against a runaway script or a looping agent, which is what it's for; it isn't meant to bother a person typing.


## Practice questions

Not done yet: I'll answer the practice questions before opening the answers and add my score here.

## Reflection

- What I learned: a Durable Object is one small, single-threaded piece of storage with its own name, so naming it `org:<orgId>:user:<userId>` from the verified token gives every user in every company their own draft and their own rate-limit counter, with no locks: two calls at the same moment are queued, never interleaved. An alarm on the same object cleans up drafts nobody touched for a day.
- What was hard, and how I got past it: the deployed limits, not the code. Cloudflare's free plan stops at 10 Hyperdrive configs, and deleting an older step's config would have broken its enterprise tenant, so I moved to Workers Paid. Then the rate limit never tripped in a real client, because the client paces its calls; a demo limit of 5 showed the error, and the tests prove the real 20.
- What I will learn next on my own: Durable Object SQLite storage and alarms for longer jobs, and per-company (not only per-user) limits so one busy company can't starve the others.
