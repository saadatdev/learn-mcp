Live MCP URL: https://learn-mcp-step-10.saadat-mcp.workers.dev/mcp

# Step 10 notes: Skills over MCP

_Not deployed yet: delete this line once the URL above answers (HANDOFF.md → For Saadi)._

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

_To fill in after testing: what each client actually did (see "Deploy and what I saw")._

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

## Deploy and what I saw

_To fill in after the deploy:_
- the deploy output;
- the two users and their tiers;
- each client's approval prompt;
- whether each client loaded the skill or used `read_skill`;
- what `claude.png` and `chatgpt.png` show.

## Defence video (milestone)

_Link:_

## Practice questions

Not done yet: I'll answer the practice questions before opening the answers and add my score here.

## Reflection

