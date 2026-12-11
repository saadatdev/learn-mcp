Live MCP URL: https://learn-mcp-step-11.saadat-mcp.workers.dev/mcp

> Not deployed yet: delete this line once the URL above answers (HANDOFF.md, "For Saadi").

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

## Deploy and what I saw

_To fill in after the deploy: the draft built over several messages and submitted, the rate-limit error in each client, and where the object shows in the Cloudflare dashboard._

## Practice questions

_Not done yet._

## Reflection
