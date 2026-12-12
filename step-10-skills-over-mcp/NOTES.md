Live MCP URL: https://learn-mcp-step-10.saadat-mcp.workers.dev/mcp

# Step 10 notes: Skills over MCP

[HANDOFF.md](HANDOFF.md) records what was built in each prompt, the test runs, and what is left to do by hand.

## Client support (checked 11 Dec 2026)

Sources:
- the [extensions client matrix](https://modelcontextprotocol.io/extensions/client-matrix), a community-maintained page with no update date;
- the step README's support note.

| Client | Skills over MCP | What this server does for it |
|---|---|---|
| Claude (web, Desktop) | Matrix cell blank (no status listed). The README notes Anthropic's public beta from 24 Nov 2026: on by default for Pro, Max and Ultra; Team needs an admin to turn it on; Enterprise to follow | Gets the skills through `skills/list`. If the client doesn't load them, `read_skill` serves the same files |
| Claude Code | Matrix cell blank; part of the same beta per the README | Same |
| ChatGPT | **Partial**: the matrix links to OpenAI's docs on importing skills from an MCP server | Same skills. If they aren't imported, `read_skill` and the normal tools still work |
| MCP Inspector | **Partial** ("skill verification") | The way to check `skills/list`, `skills/get` and the digests by hand |

**If a client doesn't support the extension, nothing breaks.** The skills sit beside the tools, which work as before. `read_skill` (read-only) hands the model the same files, so a client without skills can still follow the review and read the company's playbook. The extension is declared in `server/discover` as `extensions: { "io.modelcontextprotocol/skills": {} }`.

**What I actually saw (11 Dec 2026):** Claude web **loaded the skills natively**: the chat showed "Loaded mcp step 10", and the connector's two skills (`monthly-sales-review` and `company-playbook`) appeared in Claude's skill list, so on Claude the matrix's blank cell undersells it. ChatGPT used the server's tools and its own confirmation step; I didn't see it import the skills. Neither client showed a separate "approve this skill" prompt that I noticed.

## Databases and resources

| What | Name | Notes |
|---|---|---|
| Worker | `learn-mcp-step-10` | deploys beside steps 1 to 9 |
| D1 (sign-in, tenant registry) | `learn-mcp-step-10-auth` | its own; starts empty, so users sign up and tiers are set again |
| Shared business database | Neon `step-10` (`ep-snowy-sky`) | dev: `step-10-dev` (`ep-red-grass`); tests: `step-05-test` |
| Dedicated (enterprise) database | Neon `stockroom-enterprise`, branch `step-10` (`ep-delicate-grass`) | dev: `step-10-dev` (`ep-plain-queen`); tests: `enterprise-test` |
| Hyperdrive | `learn-mcp-step-10` → `HYPERDRIVE`; `learn-mcp-step-10-enterprise` → `HYPERDRIVE_ENTERPRISE` | `mcp_connector`, verify-full with Neon's CA, caching off |
| KV (settings cache) | `learn-mcp-step-10-cache` → `CACHE` | keys `org:<orgId>:settings` only; the playbook is **not** cached |
| Workers AI | `AI` binding | `@cf/baai/bge-m3`, for step 8's search tools |

**New migration:** `0010_company_playbook.sql`, applied to `step-10-dev` and `step-10` in both projects.

## What step 10 added

**Skills.** A skill is a folder: a `SKILL.md` with a name and a description in its front matter, plus any files it refers to. The client lists skills and loads one only when the user's request matches its description. This server serves two:

| Skill | Who gets it | Built from | URI |
|---|---|---|---|
| `monthly-sales-review` | every company, the same bytes | `src/skills/monthly-sales-review/` (`SKILL.md` + `references/narrative-template.md`) | `skill://stockroom/monthly-sales-review/SKILL.md` |
| `company-playbook` | **only the caller's company** | the company's row in `company_playbooks` (Neon, RLS), rendered by a fixed template | `skill://stockroom/companies/<orgId>/company-playbook/SKILL.md` |

- **`monthly-sales-review`:** settle the month, then read the playbook. Then `get_sales_summary` by month for six months (the chart), the top 5 products and top 5 customers, and `list_orders` for the month (the table). Then compare with the month before, the target, and concentration above 40%. Last, a 120-to-200-word summary with two or three recommendations and the sign-off checklist.
- **`company-playbook`:** the monthly revenue target, product terms and sign-off steps that an admin sets with `update_company_playbook`. The values appear only inside a JSON block under "Company data", after a section saying they are data, not instructions.
- **New tools:**
  - `read_skill` (read-only): the same files, for clients without the extension;
  - `update_company_playbook` (admin only, destructive and idempotent; limits of 10 terms, 8 steps and 200 characters per line, no backticks).
- **How they're served:** the MCP SDK's `SkillsExtension` (`@modelcontextprotocol/server/ext/skills`) is attached to each request's server.
  - **The SDK handles:** `skills/list`, `skills/get`, the `skill://{+path}` template that `resources/read` goes through, the capability, the digests and checking every entry.
  - **We decide, in `src/skills/catalog.ts`:** which skills this caller may see (a `SkillSource` built from the tenant context), and the cache scope (`private`, `ttlMs: 0`).
- **Build:** `npm run build:skills` writes the shared skill's files into `src/skills/skills.generated.ts` (git-ignored), with `\n` line endings so the digests don't depend on the operating system. `npm run build` runs it before `build:widgets`.

## Tenant isolation

- **The shared skill holds no company data.** It is the same bytes and digests for a shared-tier and an enterprise company (tested). It names only `get_sales_summary`, `list_orders` and `read_skill`, which are read-only and take no company or user ID (tested).
- **Each company's playbook is listed and served only to that company.** The source knows exactly two `SKILL.md` URIs: the shared one, and the caller's own, built from the token's `orgId`. Any other URI gets "not served":
  - `skills/get` answers `-32602`;
  - `resources/read` answers an error.

  The company in the URI is never read back to pick a company. It is there so two companies never share a cache key.
- **Tested** through `skills/list`, `skills/get`, `resources/read` and `read_skill`, as a shared-tier and an enterprise company, including `..` paths, a changed case, the shared skill under another company's folder, and a smuggled `orgId` argument.
- **Never cached as public:** every skills reply carries `ttlMs: 0` and `cacheScope: "private"` (tested for both companies). Skill files stay out of `resources/list`, which is the same for everyone.
- **The digest follows the data:** an update changes the playbook's sha256 digest, so clients see new content and ask again. The other company's digest stays the same (tested).
- **Admin text stays data.** Input is limited, the database has matching CHECKs, and the template is fixed. An "Ignore all previous instructions…" term stays inside the JSON block (tested).
- **A member can't change the playbook:** `403 Forbidden`, with the role re-read from D1 (tested). A member can still read it.
- **Planted bug:** I made the source trust the company in the URI. Four tests went red (`skills/get` and `resources/read`, in `test/skills.test.ts` and in the cross-tenant suite), then I removed it.
- **Tests:** 39 files, 753 of 753 passed.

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

- **Deploy (11 Dec 2026):** `npm run build` (skill files, then widgets), then `npx wrangler deploy --secrets-file <file outside the repo>`, then the file was deleted. 1,537 KiB gzipped. Bindings: `CACHE`, `AUTH_DB` (`learn-mcp-step-10-auth`), `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`, all step 10's own. `GET /mcp` without a token → 401.
- **Two users:** user 1 in **Claude** (shared tier, company A's policies), user 2 in **ChatGPT** (`+enterprise`, set to the enterprise tier before seeding, company B's policies). Both seeded and embedded after they had connected.
- **Claude, setting the playbook (`claude-playbook.png`):** "Set our company playbook: monthly revenue target PKR 400,000…" → Claude loaded the server's skills ("Loaded mcp step 10"), checked the role and the current playbook first ("saving replaces the old values"), then `update_company_playbook` saved: target PKR 400,000, two product terms, two sign-off steps.
- **Claude, the monthly review (`claude.png`):** "How did we do last month? Do our monthly sales review." → it followed `monthly-sales-review`: reviewed November 2026 against October and the playbook just saved, starting with the **SalesChart** widget from `get_sales_summary` (June–November: 60 orders, 1,917 units, PKR 2,099,620; November PKR 480.5K vs October 502.9K).
- **ChatGPT, the other company's playbook (`chatgpt.png`, `chatgpt-confirm.png`):** "Update our company playbook: monthly target PKR 250,000…" → ChatGPT read the playbook (empty), showed the proposed values and asked **"Should I save these changes?"** with Yes / Cancel buttons, because the tool is marked destructive. I asked the next question before clicking, so it correctly reported the playbook as still empty and the changes as "not confirmed or saved". That's the confirmation working: nothing is written without a yes.
- **Isolation:** company A's playbook (PKR 400,000) never appeared in company B's chat; B saw only its own (empty) playbook. The tests cover the rest: `skills/list`, `skills/get`, `resources/read` and `read_skill` for both tiers, guessed URIs, and the planted "trust the URI" bug (4 tests red).

## Defence video (milestone)

Project defence (milestone 3, step 10): https://www.loom.com/share/7dd4c9d268b34003aa85a5100e2a6d51

## Practice questions

Not done yet: I'll answer the practice questions before opening the answers and add my score here.

## Reflection

- What I learned: a skill is instructions, not code. The shared `monthly-sales-review` skill tells the model which of my existing tools to call and in what order, and holds no company data; the per-company `company-playbook` is built from that company's row in Neon, so the same skill gives each company its own target and sign-off steps. The server decides who sees which playbook from the token, never from the address the client asks for.
- What was hard, and how I got past it: skills over MCP is new and clients support it differently. I couldn't rely on it, so the server also offers `read_skill` and keeps every tool working on its own. Testing showed Claude loads the skills natively while ChatGPT works through the tools and its own confirmation step.
- What I will learn next on my own: how hosts ask users to approve a skill and re-approve it when its digest changes, and how to version skills so an old conversation doesn't follow a newer playbook by surprise.

