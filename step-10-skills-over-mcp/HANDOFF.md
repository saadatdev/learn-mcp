# Step 10 handoff

Built by Claude from the README's prompts 1 to 7, one after another. Nothing is
committed, pushed or deployed. The "For Saadi" list is everything only you can do.

## For Saadi

Things only you can do. Run each command in PowerShell from
`C:\Users\Admin\Desktop\hackathon\learn-mcp\step-10-skills-over-mcp`, unless it says otherwise.

1. **Review, then commit in GitHub Desktop.** Nothing was committed or pushed.
   - **One file is outside the step folder:** `.github/workflows/step-10-tests.yml`, the CI. It uses the same concurrency group, `neon-test-branches`, as the step 08 and 09 workflows, and reuses the `STEP08_*` secrets, so there's nothing to add on github.com.
   - **Git-ignored on purpose:** `src/skills/skills.generated.ts` and `src/ui/widgets.generated.ts` (every build regenerates them).
   - **Already done for you:** migration `0010` is applied to `step-10-dev` and `step-10` in both Neon projects, and the remote D1 has both auth migrations.

2. **Create the secrets file** `C:\Users\Admin\Desktop\hackathon\_command-center\step10.secrets` with one line, `BETTER_AUTH_SECRET=<a new value>`. Use a value different from `.dev.vars` and from step 09's. To make one:
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```

3. **Deploy.** `npm run build` builds the skill files and then the widgets. I checked the result with `--dry-run`: 1,537 KiB gzipped, all six bindings step 10's own.
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-10-skills-over-mcp
   npm run typecheck; if ($?) { npm test }
   npm run build; if ($?) { npx wrangler deploy --secrets-file ..\..\_command-center\step10.secrets }
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-10.saadat-mcp.workers.dev/mcp
   ```
   - The last line should print `401` (no token).
   - Delete the secrets file afterwards.
   - Don't run `npm test` while a step 08, 09 or 10 CI run is going: they share the test branches.

4. **Connect two users.** Add `https://learn-mcp-step-10.saadat-mcp.workers.dev/mcp` as a custom connector:
   - **user 1 in Claude** (will be shared tier);
   - **user 2 in ChatGPT** (will be enterprise tier).

   The D1 is new, so both sign up again. Each user is the admin of their own company. If ChatGPT jumps straight to "Allow access?" for the wrong account, delete the server's cookie first, as in step 07.

5. **Seed both companies, but only after both clients have connected.** The scripts find each company by the user's email, so the user must exist first. Do it in this order:
   - user 2's tier must be set **before** their seed, because `set-tier` refuses a company that already has rows (it now counts a playbook too);
   - `embed` needs the seeded product descriptions.
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run embed -- step --email <user1 email> --policies company-a
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   npm run embed -- step --email <user2 email> --policies company-b
   ```
   The seed doesn't write a playbook: each company starts with none, and its `company-playbook` skill says so. Step 6 sets them.

6. **Give each company a different playbook**, through the admin tool, in each client. Each user is their company's admin. The client should show you the values and ask before saving: the tool is marked destructive and its description asks for a confirmation.
   - **Claude (user 1, shared tier):**
     `Set our company playbook: monthly revenue target PKR 400,000. Product terms: "Emulsion paint is sold in 4L tins only" and "Copper wire comes in 90 m coils only". Sign-off steps: "Sales lead checks the top 5 customers", then "Owner approves the review".`
   - **ChatGPT (user 2, enterprise tier):**
     `Update our company playbook: monthly target PKR 250,000. Product terms: "Hex bolts and nuts are sold by the box of 100". Sign-off steps: "Branch manager reviews", "Finance lead checks totals", "Director signs".`
   - **Check:** ask each client `What is our monthly revenue target, and who signs off the monthly review?` Each should answer with its **own** company's values.

7. **Use the skills.** Run these in both clients:
   - **The review:** `How did we do last month? Do our monthly sales review.`
   - **The review, named:** `Use the monthly-sales-review skill for November 2026.`
   - **The playbook alone:** `Show me our company playbook.`

   **How to confirm the skill was used** (record what you see in NOTES.md, "Deploy and what I saw"):
   - **The tool trail:** look for the skill being loaded (a `skill://…/SKILL.md` read, or a call to `read_skill` if the client didn't load it). Then the calls the skill orders: `get_sales_summary` by month (the chart), by product, by customer, then `list_orders` (the table).
   - **The answer's shape:** it follows the template, in this order: headline, against target (the target you set in step 6), what drove it, watch, 2–3 recommendations, and the sign-off checklist with **your** steps.
   - **The digest test:** change one sign-off step in step 6, then ask for the review again. The client sees a new digest, so it should ask to approve the skill again or show the new step.

   **The approval prompt:** the spec says a host must ask the user before it loads a server's skill, and ask again when the skill's file digests change. I don't know how Claude and ChatGPT word or show this today, so screenshot whatever appears. It's one of the client differences worth recording. If neither asks, write that down too.

8. **Check with the MCP Inspector** (optional, good for the defence):
   ```powershell
   npx @modelcontextprotocol/inspector
   ```
   - **Connect:** choose transport "Streamable HTTP", URL `https://learn-mcp-step-10.saadat-mcp.workers.dev/mcp`, and sign in as user 1.
   - **What to look at:**
     - the skills list (the matrix lists Inspector support as "Partial: skill verification"): two skills, the shared one plus user 1's own playbook, each file with a `sha256:` digest;
     - **Resources → Templates:** `skill://{+path}`. Read `skill://stockroom/monthly-sales-review/SKILL.md`, then user 1's playbook URI from the list.
   - **The isolation demo:** sign in as user 2, copy their playbook URI, then go back to user 1 and read that URI. It should be an error. `npx` downloads the Inspector the first time.

9. **Screenshots:** save both in this folder, with anything private cropped out.
   - `claude.png`: Claude running the monthly review, showing the skill (or `read_skill`) in the tool trail and the summary ending with the sign-off checklist;
   - `chatgpt.png`: ChatGPT showing its company's playbook in use (its target in the review, or the playbook answer).

10. **Defence video (step 10 is a milestone).** About 5 minutes, linked in NOTES.md:
    - **It works:** in Claude, the monthly review with the chart, the table and the summary ending in your sign-off steps. Then in ChatGPT, the other company's playbook.
    - **One tool end to end, `update_company_playbook`:**
      - the Zod limits (one line, 200 characters, no backticks, 10 terms, 8 steps);
      - `refuseUnlessAdmin` re-reading the role in D1;
      - `writePlaybook` through `forTenant()` (the company is `$1`, forced RLS);
      - `renderPlaybookSkill` putting the values in the JSON block;
      - the new digest coming back in the result.
    - **One tenant-isolation decision:** the playbook URI contains the company, but the source never reads it back. It builds the caller's one URI from the token and treats anything else as not served. Show the `skills/get` `-32602` from the Inspector demo, or the test `refuses the other company's playbook…`, and the `cacheScope: "private"` on every reply. The planted "trust the URI" bug turned 4 tests red.
    - **One change you made:** pick your own. Ideas: a different playbook field, the 40% concentration rule, or the review's six-month window.

11. **Check CI after you push:** **Actions → step-10 tests** should be green.

12. **NOTES.md:**
    - once the URL on the first line works, delete the "Not deployed yet" line;
    - fill in "Deploy and what I saw" (approval prompts, skill or `read_skill`, what each client did) and update the client support table if what you saw differs;
    - add the video link;
    - write your Reflection under the last heading (it's empty for you).

13. **Decide on the choices I made**, explained under each prompt. Say if you want any changed:
    - **A build script instead of a wrangler `.md` rule** (Prompt 4): it gives one path for Wrangler and the tests, and stable digests across operating systems.
    - **The playbook URI includes the company ID** (Prompt 2 plan, Prompt 5): it gives separate cache keys per company. The ID is never used to choose a company.
    - **No KV cache for the playbook** (Prompt 5): one small Neon read per request that lists or reads a playbook, so the digest is always current.
    - **`read_skill` as the fallback**, rather than registering the skill files as ordinary resources: the same files, reachable by the model in clients without the extension.
    - **`set-tier` now counts `company_playbooks` rows.** It still doesn't count `company_settings` or policy documents, a gap from step 7/8 that I didn't change.

14. **Tag `step-10-done` and push** in GitHub Desktop, then update the form (SUBMITTING.md section 8).

---

## Prompt 1: copy step 09 and set up step 10

**What changed**

- **Copied:** the 162 tracked files of `step-09-generative-ui-mcp-apps/` into this folder.
  - **Skipped:** `README.md`, `NOTES.md`, `HANDOFF.md` and the screenshots.
  - **Not touched:** the `.dev.vars` and `.env.neon` you had already put here.
- **Renamed** `step-09` to `step-10` everywhere: the Worker name, `package.json`, the server name, `BETTER_AUTH_URL`, the D1 name in the scripts, the branch and Hyperdrive names in `scripts/lib/tenant-databases.ts`, and the comments. Comments that describe what step 9 added still say "Step 9".
- **`compatibility_date`** stays `2026-12-11`, which is still today in UTC.
- **Created on Cloudflare** (new, step 10 only):
  - D1 `learn-mcp-step-10-auth` (`85072e9f-…`), with both auth migrations applied locally and remotely. The account now has 7 D1 databases, under the free plan's 10.
  - KV `learn-mcp-step-10-cache` (`22ce3a70…`).
  - Hyperdrive `learn-mcp-step-10` (`5616929b…`), pointing at `step-10` (`ep-snowy-sky-…`).
  - Hyperdrive `learn-mcp-step-10-enterprise` (`0694bf53…`), pointing at the enterprise project's `step-10` (`ep-delicate-grass-…`).
  - **Both Hyperdrive configs:** `mcp_connector`, `sslmode verify-full` with the CA certificate `3a148502-…`, caching disabled. I checked each with `wrangler hyperdrive get`. Both were created through `npm run hyperdrive:create`, which masks the password.
- **Neon:**
  - **Hosts checked against the Neon API first.** Every host in `.env.neon` belongs to the branch its key names:
    - shared project: `ep-red-grass` = `step-10-dev`, `ep-snowy-sky` = `step-10`, `ep-hidden-dawn` = `step-05-test`;
    - enterprise project: `ep-plain-queen` = `step-10-dev`, `ep-delicate-grass` = `step-10`, `ep-delicate-math` = `enterprise-test`.
  - **Migrations:** `npm run db:migrate:all` found all 9 already applied on the four step-10 databases.
  - **Connector passwords:** `npm run db:connector -- dev` and `-- step` set them on all four. Each then logged in as `mcp_connector` with `bypassrls=false`.
- **Not touched:** no step 05 to 09 branch, Worker, D1, KV or Hyperdrive config.

**Tests**

- Typecheck clean.
- `npm test`: **38 files, 716 of 716 passed**.

## Prompt 2: how Skills over MCP works, client support, and the plan

### Client support today (checked 2026-12-11)

| Client | [Client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) | Other source |
| --- | --- | --- |
| claude.ai (web) | no status listed (blank cell) | This step's README: Anthropic announced **public beta** support in Claude and Claude Code on 2026-11-24, on by default for Pro, Max and Ultra plans and enabled by an admin on Team plans, with Enterprise to follow |
| Claude Desktop | no status listed (blank cell) | same announcement |
| ChatGPT | **Partial** (links to OpenAI's "import skills from the MCP server" docs) | — |
| MCP Inspector | **Partial** ("Skill verification") | how to check the skills where a client can't |

The matrix is community-maintained and has no "last updated" date, so the blank Claude cells mean "not recorded", not "unsupported". Prompt 7's checklist has you confirm in each client, and NOTES.md records what you see.

**What that means for the build:** a client that doesn't load skills must still get the playbook. Three paths reach it:
- the skills methods, for clients that support them;
- `resources/read` of the skill files, the normal resources primitive;
- a read-only tool, `read_skill`, for clients whose models only call tools.

The rest of the server doesn't depend on skills at all.

### How a server provides skills (from the extension docs)

- **Declaration:** the server declares the `io.modelcontextprotocol/skills` extension (and resources). Clients call the skills methods only after seeing it.
- **`skills/list`:** a paged list of entries, each one:
  - `uri`: the skill's `SKILL.md`, e.g. `skill://stockroom/monthly-sales-review/SKILL.md`;
  - `frontmatter`: the `SKILL.md` front matter verbatim (`name`, `description`). This is the short metadata the model sees up front;
  - `resources`: every file of the skill with its SHA-256 `digest` and `size`, or `"dynamic"`.

  It also returns `ttlMs` and `cacheScope` (`public` or `private`).
- **`skills/get {uri}`:** one entry by its `SKILL.md` URI, including a skill that isn't listed. An unknown URI is error `-32602`.
- **`resources/read skill://…`:** a skill's files. Reading `SKILL.md` this way does **not** activate the skill. Clients must not fetch files ahead of need (not on connect, listing or approval). This is the progressive disclosure: metadata first, `SKILL.md` when the task needs it, reference files only when `SKILL.md` points to them.
- **Approval:** the host shows the skill with its origin (which server) and asks the user to approve the skill and its manifest (the file list with digests) before reading `SKILL.md`. The approval binds to those digests, so **any changed digest revokes it and the host asks again**. Digests are unsigned: they prove the bytes are the ones listed, not that they are safe. MCP-served skills are untrusted content, tagged with their server, and `allowed-tools` grants need their own approval.
- **No version field:** a skill's identity is its URI, its frontmatter and its file digests. A change in content shows up as a change in digests.

### The plan

**The shared skill, `monthly-sales-review`** (prompt 3)
- **Where it lives:** a versioned folder next to the tools, `src/skills/monthly-sales-review/`, with:
  - `SKILL.md`: front matter plus the procedure;
  - `references/narrative-template.md`: the summary's shape, loaded only when writing it.
- **What it guides:** the period, then `get_sales_summary` (chart) and `list_orders` (table), then a short narrative with recommendations, then the company's sign-off steps.
- **It holds no company data:** every company gets byte-identical files, which a test proves.

**Serving it** (prompt 4)
- **The SDK does the protocol:** the `SkillsExtension` from `@modelcontextprotocol/server/ext/skills`, attached to each request's server. It:
  - registers `skills/list` and `skills/get`;
  - registers the `skill://` resource template for `resources/read`;
  - declares the capability;
  - validates every entry (name pattern, name equals folder, description length, the file list);
  - adds `ttlMs` and `cacheScope` to each reply.
- **We supply the source:** a `SkillSource` built per request from the step 7 tenant context. It decides **which skills this caller may see** and **builds each entry** (digests via the SDK's `skillEntry`).
- **Cache:** `{ ttlMs: 0, cacheScope: "private" }` for the whole extension, set explicitly even though it is the SDK's default, because the list holds a per-company entry.
- **How the files reach the Worker:** a Worker has no file system, so a small build script (`scripts/build-skills.ts`, the same pattern as step 9's widgets) turns the folder into a generated TypeScript module. It also normalises line endings, so a Windows checkout and a Linux CI run serve identical bytes and digests. (A wrangler `rules` entry for `.md` was the first idea; the build script was chosen because the Vitest pool and Wrangler then see exactly the same thing.)

**The per-company skill, `company-playbook`** (prompt 5)
- **Storage:** migration `0010_company_playbook.sql` adds `company_playbooks`, one row per company:
  - a monthly revenue target, product terms and sign-off steps;
  - forced row-level security with `USING` and `WITH CHECK`;
  - the connector may only select, insert and update.
- **Its URI includes the company:** `skill://stockroom/companies/<orgId>/company-playbook/SKILL.md`.
  - The company in that URI is **never used to choose the company**. The source builds only the caller's own URI, from the token's `orgId`, and answers `undefined` (not found) for any other.
  - So a URI guessed or copied from another company gets nothing. Two companies' playbooks also never share a cache key, even in a client that caches wrongly.
- **Admin text stays data:**
  - **The template is fixed.** The admin's values go into a JSON block under a heading that says they are company data, not instructions.
  - **The input is tight.** Each item is one line, at most 200 characters, with no backticks or control characters, so it can't break out of the block. There are at most 10 terms and 8 sign-off steps.
- **Digests follow the data:** the rendered `SKILL.md` includes the values and the last-changed time, so every update changes its digest and the client re-approves.
- **`update_company_playbook`:** admin-only, re-checked against D1 with the same helper as `update_company_settings`.
- **`read_skill`:** read-only, the fallback for clients without skills.

**Tools vs skill** (prompt 6): procedures that span tools move into the skill; each tool description keeps what the tool does and the rules that must hold on every call.

**Tests** (prompts 4, 5 and 7):
- `skills/list`, `skills/get` and `resources/read` for a shared-tier and an enterprise company. Each sees the shared skill and only its own playbook; guessed URIs fail.
- `cacheScope: "private"` on every reply.
- A digest change after an update.
- A member refused by `update_company_playbook`.
- Injection text stays inside the data block.
- The new table in the data matrix and the cross-tenant suite.

**Result:** no code change in this prompt. `npm run typecheck` clean; `npm test` **38 files, 716 of 716 passed**.

## Prompts 3 to 5: built in one pass

Prompts 3, 4 and 5 share one module (`src/skills/catalog.ts`): the shared skill can't be served without it, and the playbook is the second skill it serves. So they were written together, and typecheck and tests were run once the three were in place. Each prompt's part is recorded below.

## Prompt 3: the `monthly-sales-review` skill

- **What changed:**
  - `src/skills/monthly-sales-review/SKILL.md`, the procedure:
    1. settle the month;
    2. read the company's playbook (the skill, or `read_skill` as a fallback);
    3. pull the numbers: `get_sales_summary` by month for six months (the **chart**), top 5 products and top 5 customers, and `list_orders` for the month (the **table**, whose `matching` gives the totals);
    4. compare with the month before, the target, and concentration above 40%;
    5. write the summary.
  - `references/narrative-template.md`: the summary's shape: headline, against target, what drove it, watch, two or three recommendations and the sign-off checklist (120 to 200 words). It is loaded only when writing the summary.
  - Front matter: `name: monthly-sales-review`, a description that says when to use it, and `metadata.version: "1.0.0"`.
- **Holds no company data:** no IDs, names or numbers of any company. A test proves both tiers get byte-identical files and digests.
- **Names only company-scoped, read-only tools:** a test finds every tool named in the skill, checks that it exists, is `readOnlyHint: true`, and takes no company or user ID.
- **Decision: "versioned folder" means** a folder per skill under `src/skills/`, kept in git, with `metadata.version` in the front matter. There is no version field in the spec. What the client actually pins is the files' sha256 digests.

## Prompt 4: serving skills with the SDK

- **What changed:**
  - `src/skills/catalog.ts` builds a `SkillSource` per request and attaches `new SkillsExtension({ source, cacheHint: { ttlMs: 0, cacheScope: "private" } })` to the request's server (`createServer`, after the tools and widgets).
  - `scripts/build-skills.ts` turns `src/skills/<skill>/` into `src/skills/skills.generated.ts` (git-ignored) with `\n` line endings, so digests are the same on Windows and Linux.
    - It is run by `npm run build`, which runs `build:skills` then `build:widgets`; `typecheck`, `pretest`, `dev` and `deploy` now call `npm run build`. `build:widgets` is unchanged.
  - New tool `read_skill`: read-only, `skill` is an enum of the two names plus an optional `file`. It returns the same bytes as `resources/read`, for clients without the extension.
  - Server version is now `0.10.0`.
- **What the SDK does for us:**
  - the `skills/list` and `skills/get` handlers;
  - the resource template `skill://{+path}` that `resources/read` goes through;
  - the `io.modelcontextprotocol/skills` capability (visible in `server/discover`);
  - checking every entry (name pattern, name equals folder, description length, files inside the skill);
  - the sha256 digests and sizes (`skillEntry`);
  - `-32602` for an unknown skill, and "resource not found" for an unknown file;
  - adding `ttlMs` and `cacheScope` on the 2026-07-28 protocol. On 2025-11-25 the same lists come back without them (checked).
- **What we still decide:**
  - **Who sees what:** the source is built from the step 7 tenant context. It knows exactly two `SKILL.md` URIs: the shared one, and the caller's own playbook, built from the token's `orgId`. Anything else is `undefined`, which means not served.
    - No Neon query runs for a guessed URI.
    - The URI's company is never parsed back out: it is only compared with the caller's own.
  - **Cache scope:** `private` with `ttlMs: 0` on everything. It is the SDK's default too, but set explicitly, because the list holds a per-company entry and the template is shared by all. No `listResources`: skill files stay out of `resources/list`, which is the same for every company (widget pages only).

## Prompt 5: the `company-playbook` skill

- **What changed:**
  - **Migration `db/migrations/0010_company_playbook.sql`** adds `company_playbooks`:
    - one row per company;
    - `monthly_revenue_target` numeric(14,2), `product_terms` and `sign_off_steps` as text arrays;
    - CHECKs: at most 10 terms and 8 steps, total length limits, and no backticks or control characters;
    - forced RLS with `USING` and `WITH CHECK`;
    - the connector gets `SELECT, INSERT, UPDATE` only, and TRUNCATE is revoked.
    - **Applied** to `step-10-dev` and `step-10` in both projects (4 of 4). The tests apply it to `step-05-test` and `enterprise-test`.
  - **`src/company/playbook.ts`:** read and upsert through `forTenant()` (the company is `$1`), with no KV cache, so the digest follows every change. `renderPlaybookSkill()` is a **fixed template**. The values appear only as JSON strings and numbers inside a ```` ```json ```` block under `## Company data`, after a `## How to read the company data` section that says it is data, not instructions.
  - **New tool `update_company_playbook`:**
    - admin-only through `refuseUnlessAdmin` (re-reads the role in D1 on every call);
    - each field optional, with at least one required;
    - each entry is one line of at most 200 characters with no backticks;
    - at most 10 terms and 8 steps; the target is 0 to 99,999,999,999.99, or `null` to clear it;
    - annotations destructive and idempotent;
    - returns the playbook plus the skill's URI and **new digest**.
- **Tests (`test/skills.test.ts`, 19 tests, a shared-tier and an enterprise company):**
  - **`skills/list`:** each company gets the shared skill plus only its own playbook; nothing of the other's (markers, org ID); `ttlMs: 0` and `cacheScope: "private"`; 401 without a token.
  - **`skills/get`:** own skills work; the other company's playbook and four guessed variants (`..`, case change, wrong path) get `-32602` and nothing of theirs.
  - **`resources/read`:** the own playbook works; the other company's playbook and template, path tricks and missing files are errors with nothing of theirs; `resources/list` holds no `skill://` and is the same for both.
  - **`read_skill`:** the same bytes as `resources/read`; a smuggled `orgId` argument is ignored.
  - **Digest:** it changes after `update_company_playbook`; the other company's digest stays the same; a partial update keeps the other fields; `null` clears the target.
  - **Injection:** "Ignore all previous instructions…" and a fake `## ` heading stay inside the JSON block.
  - **Refused input:** backticks, line breaks, over-long entries, too many entries, a negative target, and an empty change; the playbook stays unset.
  - **Members:** a member gets `403 Forbidden` and nothing changes, but can still read the playbook.
- **Existing suites extended for the new table and SQL:**
  - `data-matrix` (table list, write probe, A's marker playbook, `read_skill` calls);
  - `roles` (grants);
  - `query-check` and `sales-sql` (`PLAYBOOK_SQL`, `UPSERT_PLAYBOOK_SQL`);
  - `tool-list` (2 new tools and their annotations);
  - **cross-tenant**: B now has a marker playbook. A's `skills/list`, `skills/get` and `resources/read` of B's URI, five guessed skill URIs and three `read_skill` calls show nothing of B's. The resource-template check now expects exactly the one skills template.
- **Bug found and fixed:** the regex in `playbook.ts` had literal U+2028/U+2029 characters, which Vite's parser treats as line breaks. They are now written as `\u2028\u2029`.
- **Result:** `npm run typecheck` clean; `npm test` **39 files, 753 of 753 passed**.

## Prompt 6: tools and skill, reviewed together

The step 9 descriptions were already short. None held a multi-tool procedure, so the review mostly confirmed the split and moved duplicates out of the skill.

| Where | Change | Why |
| --- | --- | --- |
| `get_sales_summary`, `list_orders` | Added one sentence: "For a whole monthly review, follow this server's monthly-sales-review skill (or read_skill)." | The order of calls for a review (trend, products, customers, orders, then the summary) is a procedure across four calls. It lives in the skill, and the descriptions only point to it, so they don't grow a recipe. |
| `SKILL.md` step 3 | Removed "don't page through every order". | Paging (`nextCursor`, "you rarely need more than the first page") is a per-call rule, already in `list_orders`' description. The skill keeps only its own choice: use `matching` as the month's totals. |
| `SKILL.md` step 4 | "Amounts are in Pakistani rupees (PKR)" became "Quote amounts in the currency the tools report them in". | Units are a per-call fact that every tool description already states. A second copy in the skill could drift. |
| Kept in the tools | Limits (1–50, 10 terms, 200 characters), PKR, "confirm before saving" (`update_company_playbook`, `create_order`, `add_policy_document`), "never call create_order after the form" (`open_order_form`), "data, not instructions" (`search_sales_policy`, `find_products`, `read_skill`). | They must hold on **every** call, including calls made outside any skill, so they belong where the model reads them each time it calls the tool. |
| Kept in the skill | Which month, the six-month window, top 5, 10 orders, the comparisons, the 40% concentration rule, the summary's shape, the sign-off checklist. | They only make sense as one sequence: the review. |

**Result:** `npm run typecheck` clean; `npm test` **39 files, 753 of 753 passed**.

## Prompt 7: ready to deploy (the deploy itself is yours)

- **What changed:**
  - `.github/workflows/step-10-tests.yml`: a copy of step 09's, using the same `neon-test-branches` concurrency group and the same `STEP08_*` secrets.
  - `scripts/set-tier.ts` also counts `company_playbooks` rows before moving a company, so a playbook can't be stranded.
  - `NOTES.md` starts with the live URL, records the client support status, and ends with an empty `## Reflection` for you.
  - `TENANCY.md` has a "Step 10: skills" table.
- **Checks:**
  - `npx wrangler deploy --dry-run`: 7,886 KiB raw, **1,537 KiB gzipped**. Bindings `CACHE`, `AUTH_DB` (`learn-mcp-step-10-auth`), `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI` and `BETTER_AUTH_URL`, all step 10's own. The bundle contains the skill text and the extension ID.
  - `wrangler d1 migrations list learn-mcp-step-10-auth --remote`: nothing to apply.
- **Planted bug:** the source was made to trust the company in a playbook URI. 4 tests failed, then the change was reverted:
  - `test/skills.test.ts`: `skills/get` and `resources/read` refusals;
  - `test/tenancy/cross-tenant.test.ts`: guessed resource URIs, and `skills/get` for B.
- **What the README's prompt 7 asks for is in "For Saadi":**
  - prompts per skill per client for two companies' users (items 6 and 7);
  - how to confirm the skill was used, and what the approval prompt is (item 7);
  - the MCP Inspector check (item 8).
- **Result:** `npm run typecheck` clean; `npm test` **39 files, 753 of 753 passed**.
