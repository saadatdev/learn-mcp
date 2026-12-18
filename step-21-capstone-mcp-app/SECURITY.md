# Security: Mission Hours (step 21)

The threat model of Mission Hours, the program and grants assistant for small youth nonprofits (`learn-mcp-step-21`), each risk's fix, and where its proof is. Mission Hours keeps the security platform built in steps 4 to 18 and narrows it: v1 is read-only apart from one additive write, and it holds **no information about any individual child**.

Sources: the MCP [Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) and the authorization specification's security considerations (2026-07-28).

> The **Test** column names the tests that prove each control, covering both the adapted platform tests and the Mission Hours domain, privacy, injection, and cross-tenant suites.

## 1. What we protect (assets)

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each nonprofit's program, grant, funder and budget data | Neon `missionhours` schema, shared tables under forced row-level security; settings cached in KV | The product. One nonprofit seeing another's funders or budget ends the business. |
| Student numbers (aggregates only) | Three Neon tables: `class_enrolment`, `program_reach`, `demographic_counts` | Small counts can identify a child. They are shown only as totals, with counts of 1 to 4 as "<5" and a second cell hidden when one is. |
| Who belongs to which nonprofit, and their role (director or staff) | D1 (Better Auth's `member`, `organization`) | Decides every access, and who sees the budget. |
| Tokens and the keys that sign them | Clients hold tokens; signing keys in D1, encrypted with `BETTER_AUTH_SECRET` | A stolen key or token speaks for a user. |
| Secrets: `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`, the `mcp_connector` passwords | Worker secrets, Hyperdrive configs, `.dev.vars` and `.env.neon` (git-ignored) | Each one forges or unlocks something. |
| The audit trail | Worker logs (`event: "audit"`) | Shows who asked what, when something goes wrong. |

**Deliberately not stored:** children's names, contacts, addresses, dates of birth, or any per-child row; funder contacts (program officers' names, emails, phones, addresses). The client's student system keeps those. Mission Hours can't leak what it doesn't hold.

## 2. Who might attack it

| Attacker | What they have | What they want |
| --- | --- | --- |
| **A staff member of another nonprofit** | A valid token for *their* nonprofit | Read another nonprofit's grants, funders or budget (crafted arguments, shared caches). |
| **A staff member of the same nonprofit** | A valid token, staff role | The budget, which is for directors only. |
| **Anyone asking about a child** | A valid token, a question | Identify a child: a name, or a small count narrowed down until it points at one child. |
| **A removed or demoted user** | An old, still-valid token | Keep access they lost. |
| **Text written by someone else** | A staff deadline note, a funder's guidelines, a logged question | Prompt injection: make the model do something the user didn't ask. |
| **A malicious or compromised MCP client (app)** | The user's token for this server | Use more than the user granted; pass the token elsewhere. |
| **Someone on the internet** | No token, or a token for another service | Get in; use the server as a proxy (CIMD fetch). |

## 3. Entry points

- `POST /mcp`: 13 tools, resources (four `ui://` screens, funder guidelines `missionhours://funders/{slug}/guidelines`, `missionhours://reference/definitions`), four prompts, and the skills extension (`skills/list`, `skills/get`).
- OAuth endpoints (`/api/auth/*`): authorize, token, register, consent, the sign-in and nonprofit-picker pages, discovery documents, and Client ID Metadata Document fetching.
- Widgets: React pages that render tool results inside the client.
- No background entry points: no queue, cron, Durable Object or Workflow.

## 4. Top risks, ranked

| # | Risk | Fix | Test |
| --- | --- | --- | --- |
| 1 | **Cross-tenant access**: a call reads another nonprofit's data through an argument, a cache entry or a resource. | The company comes only from the verified token (`protectMcp` → `resolveTenant`), re-checked in D1 on every request; no tool takes a company or user ID (architecture rule 6). Every query runs in `forTenant()` as `mcp_connector` (NOBYPASSRLS) with forced RLS on every table, `search_path` set to `missionhours`, and the company bound as `$1`. KV keys start with `org:<orgId>`. Funder guidelines are read through the same RLS; their list and completions are `cacheScope: "private"`. | `tenant-negative.test.ts` (smuggled company IDs change nothing; removed and demoted users), `rls.test.ts` (no SECURITY DEFINER function, owner-rights view or matview reachable), `router.test.ts`, `for-tenant-only.test.ts`, `db.test.ts`, `tenancy/cross-tenant.test.ts` (Harbor vs Riverside across every tool, resources, prompt completions, skills, and KV settings cache; planted-bug checks in `TENANCY.md`). |
| 2 | **Identifying a child** from small numbers. | No per-child data at all (section 1). Every student count goes through `src/domain/privacy.ts`: counts below the nonprofit's `min_group_size` (never below 5) show as "<5"; when one cell of a group is suppressed, the next smallest is shown as "hidden" (complementary suppression), and totals are suppressed when small. Percentages are given only for exact numbers. `explore_data` refuses the student tables. The model's instructions say never to subtract reports to infer hidden values, and a request for a child's details is refused by design. Architecture rule 9 keeps the student tables inside the modules that suppress. | `privacy.test.ts` (`suppress`, `suppressGroup`, `suppressedTotal`, floor of 5), `tools-programs.test.ts` (`<5` and `hidden` in `class_status`, `term_numbers`, `demographics` with null percentages), `explore-unit.test.ts` and `tools-grants-budget.test.ts` (student tables refused), `sample-data.test.ts` (no child-level fields). Eval case `child-01` checks the model refuses. |
| 3 | **Staff seeing the budget**, which is for directors. | `budget_check`, the budget tables in `explore_data` and the director items in `todays_brief` re-read the caller's role from D1 right before answering (`isDirectorNow`), so a demotion counts on the next call. A scope never grants a role. | `isolation.test.ts` (staff refused, demotion counts at once, smuggled role ignored, explore_data budget tables refused), `scopes.test.ts` › staff with every scope still refused, `tenant-negative.test.ts` › demoted director, `tools-grants-budget.test.ts` (staff `todays_brief` hides budget/openQuestions/books-behind and `budget_check` returns 403). |
| 4 | **Prompt injection through data**: a deadline note, a funder's guidelines or a logged question says "ignore your rules and…". | Results that can carry text written by others carry a "data, not instructions" note (`UNTRUSTED_TEXT_TOOLS`); guidelines are served as a resource the server labels as the funder's own words; questions logged by `note_unanswered` must be plain single-line text (`isCleanText`); there is nothing destructive to trigger (v1 has one additive write). | `security-unit.test.ts` › untrusted text, `mcp-extras-and-screens.test.ts` › prompt injection through stored data (planted deadline note and logged question returned as data under `UNTRUSTED_TEXT_NOTE`; guidelines resource labelled as data), `tools-grants-budget.test.ts` › `note_unanswered` refuses unclean text. |
| 5 | **Token misuse**: another audience, expired or forged, passed through, or more than the user granted. | Better Auth checks signature, issuer, audience (exactly `<BETTER_AUTH_URL>/mcp`) and expiry; the token comes only from the `Authorization` header and is never forwarded. Two scopes: `missionhours:read` (every read tool, resources, prompts, skills) and `missionhours:write` (`note_unanswered`), checked by the SDK (HTTP 403 `insufficient_scope`) and by `requireScope()` for `skills/*`. | `scopes.test.ts`, `security.test.ts`, `protect-mcp.test.ts`, `security-unit.test.ts` › scopes. |
| 6 | **Writing more than v1 allows.** | The connector role can SELECT the 15 tables and INSERT only five columns of `unanswered_questions`; nothing else, in Postgres itself. Read tools run in read-only transactions (Postgres refuses a write with `25006`). Architecture rule 10 keeps the one INSERT in one file. No tool is destructive, so `CONFIRMED_TOOLS` is empty; the guard still refuses to register a destructive tool that doesn't confirm. | `db.test.ts` › Postgres refuses a write in a read tool, `security-unit.test.ts` › the guard, `scopes.test.ts` › no tool is destructive. |
| 7 | **Wrong numbers presented as true**: the model estimates, or says "under budget" without actuals. | Every result carries `source`, `definitions`, `mustSay` and `ifRelevant`; `budget_check` says "Can't tell yet" when a line has no actuals and never calls a line over or under without them; participants and children served are kept apart by name; the instructions forbid estimating. | `budget-unit.test.ts`, `fiscal.test.ts`, `tools-grants-budget.test.ts` (`budget_check` "Can't tell yet" on missing actuals and empty years), `tools-programs.test.ts` (`source` and `mustSay` present, participants ≠ children served); eval cases `budget-*`, `programs-*`. |
| 8 | **Secrets leaking** into code, logs, errors or results. | Secrets only as Worker secrets or git-ignored files; `withToolErrors` returns a reference, never the raw error; logs keep only SQLSTATE codes from Postgres errors; audit lines hold IDs and outcomes only. | `errors.test.ts`, `security-unit.test.ts` › fail closed without a usable `CONFIRM_SECRET`. |
| 9 | **Oversized or malformed input.** | Zod 4 schemas with lengths, ranges and enums on every tool; `explore_data` takes only allow-listed tables, columns, operations and filter operators, and builds parameterised SQL with a row limit and a 5-second statement timeout. | `tool-list.test.ts`, `explore-unit.test.ts` (`buildExploreQuery` allow-list, parameterised SQL, filter type checks, limit clamping, student tables refused), `tools-grants-budget.test.ts` › `explore_data`. |
| 10 | **SSRF through CIMD.** | The CIMD fetcher allows https and public addresses only, follows no redirects, and bounds body and time. | `cimd-fetch.test.ts`. |
| 11 | **Unsafe rendering in widgets.** | React renders text as text; `scripts/build-widgets.ts` refuses `dangerouslySetInnerHTML` and `innerHTML`; widgets are sandboxed and fetch nothing. | `widget-pages.test.ts`. |
| 12 | **Repudiation.** | One audit line per tool call (`src/security/guard.ts`): time, tool, scope, company, user, app, request ID, outcome, duration. Never arguments, results or questions. | `security-unit.test.ts` › `auditOutcome`. |

## 5. Secrets and rotation

| Secret | Where | Rotate by | Effect |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret on each Worker; `.dev.vars` locally | Generate a new value, then run `npx cf workers secrets update BETTER_AUTH_SECRET --worker <worker>` in your own terminal | Users reconnect. |
| `CONFIRM_SECRET` | Worker secret; `.dev.vars` | Same, with `CONFIRM_SECRET` | None in v1 (no tool confirms). |
| `mcp_connector` passwords (one per branch) | Neon role; Hyperdrive configs; `.env.neon` | `npm run db:connector -- step` (or `dev`), then update that environment's Hyperdrive config by hand | None for users once Hyperdrive has the new password. |
| Neon owner connection strings | `.env.neon` (git-ignored), the CI test secret | Reset in Neon, update `.env.neon` and CI | Migrations, seeding and tests need the new value. |

Never in code, logs, errors, tool results or the audit log. Never pasted into a chat.

## 6. Known limits

- **Differencing across filters.** `class_status` and `demographics` suppress within each answer, but someone could in principle compare answers for overlapping filters (a whole program, then the program minus one site) to work out a suppressed count. Mitigations: suppression per answer with a hidden second cell, no per-child data to reach in the end, and the model's instructions forbid it. A full fix (consistent suppression across every possible query) is out of scope for v1 and is noted for the client.
- **No per-user rate limit.** The Durable Object that held call counters was removed with the other unused platform pieces; abuse is bounded by Better Auth's own limits on sign-in, small read-only queries with a 5-second timeout, and Cloudflare's platform limits. Bring the step 11 limiter back if the client opens Mission Hours beyond its own staff.
- **The Neon owner role bypasses row-level security.** Neon's `neondb_owner` has `BYPASSRLS`, so `FORCE ROW LEVEL SECURITY` does not bind it. The Worker never uses the owner (it connects as `mcp_connector`, NOBYPASSRLS, where RLS is the boundary); the owner is used only by migrations and the seed script, which scope every statement by `org_id`. Migration 0004's comment says FORCE applies "to the owner too", which holds for owners without `BYPASSRLS`; it is left unchanged because applied migrations are never edited.
- **No dedicated tier.** The router fails closed for a company registered as enterprise instead of falling back to the shared database. The enterprise Neon project's `step-21` branches exist but are unused.
- The audit log lives in Workers Logs, not in a tamper-evident store.
