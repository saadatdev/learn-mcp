# Build notes for the tester (step 21, Mission Hours)

This is the hand-off from the build phase to the test phase. The build is done; the **new** Mission Hours tests and the isolation record are yours to write. Read NOTES.md (product, design, extras), SECURITY.md (threat model, with *to do (tester)* rows) and ARCHITECTURE.md (the 10 checked rules) first.

## State at hand-off (2026-12-13)

| Check | Result |
| --- | --- |
| `npm run typecheck` (build skills and widgets, `cf workers types`, `tsc`, `tsc -p widgets`) | passes |
| `npm run check:architecture` | passes, 10 rules |
| `npm test` | **21 files, 250 tests, all pass** (about 80 seconds) |
| `cf build --mode staging` and `--mode production` | both build |
| Deployed? | **No.** Nothing was deployed, committed or pushed. |
| Sample data seeded into `step-21-dev` / `step-21`? | **No.** The seed needs a user who has signed in once (see below). The test database gets sample data per test through `copyDemoCompany`. |

The kept tests are the step 4 to 20 platform tests, adapted to Mission Hours (scopes, roles, router, RLS escape hatches, tenant context, errors, CIMD, environments, release, smoke, widget pages, tool list and annotations). They are **not** the Mission Hours domain tests.

## How to run things

All from `step-21-capstone-mcp-app/`. `.dev.vars` and `.env.neon` exist and are git-ignored: use them only through the npm scripts, never print them.

```bash
npm install
npm test                         # wipes and rebuilds the test database (test pair D: TEST_DATABASE_URL in .env.neon)
npm run typecheck
npm run check:architecture
npm run dev                      # local Worker on Neon step-21-dev
```

- The test database is **one** Neon branch (no enterprise database in v1). `test/database-setup.ts` refuses to wipe anything that lacks `_test_database_marker`, and `test/neon-env.ts` refuses a URL equal to any real one in `.env.neon`.
- Don't run `npm test` while CI runs the same workflow: both wipe the test branch (`concurrency: neon-test-pair-d`).

## Helpers you'll want

- `userWithCompany(seeded, sample?)` in `test/companies.ts`: a newly signed-up user who **directs** their own nonprofit; with `seeded = true` it has a copy of `"harbor"` (default) or `"riverside"`.
- To make **staff**: sign up a second user, `auth.api.addMember({ body: { userId, role: "member", organizationId } })`, then `connect({ email, existing: true, chooseCompany: orgId })` (see `test/isolation.test.ts`).
- `copyDemoCompany(client, orgId, sample?, today?)` in `scripts/lib/seed.ts`, inside `inOwnerTransaction` (test/companies.ts). Pass `today` for date-stable assertions.
- `sampleData(org, orgId, today)` in `scripts/lib/sample-data.ts` is **pure and deterministic**: unit-test it without a database, and use it to compute expected numbers.
- `readAsOwner(orgId, query => ...)` in `test/owner-db.ts` to read what's really in the database.
- `callOk`, `callError` (test/companies.ts), `callTool`, `listTools`, `rpc` (test/mcp.ts).

## What the sample data contains on purpose (relative to "today")

Use these to test the rules; each is in `scripts/lib/sample-data.ts`.

- **Previous fiscal year complete, current one to date.** Terms: summer, fall, spring of each, plus next summer from March on.
- **Tiny classes**: the publishing lab's (Harbor) and family nights' (Riverside) spring classes have 3 or 4 enrolled → "<5", and a second cell should be "hidden".
- **Small demographic categories** (Queens, Staten Island, "Another gender", Bengali …) → suppressed.
- **Full classes with waitlists** (the first class of each multi-class program per term).
- **A cancelled class** each fall of the previous year.
- **Stale enrolment**: one running class of the first program has `as_of` 30 days ago → `todays_brief` clean-up item (only while a term is running).
- **Award without payment**: Harbor's "Residency Teaching Artists" awarded 75 to 100 days ago, no payment → clean-up item; its interim report is **overdue** (due 4 days ago, not sent).
- **Waiting for a decision**: Harbor's "After-School Arts Contract" submitted 130 to 150 days ago, still `submitted` → clean-up item.
- **Upcoming deadlines** at +5, +12, +19, +33, +47, +75, +110 days.
- **A budget line with no actuals** ("Evaluation consultant", current year) → "Can't tell yet" for that line.
- **Books closed**: Harbor through the month before last (not behind); Riverside one month further back → the director's "books behind" brief item.
- **Two sample unanswered questions** (`asked_by = 'sample-seed'`) per nonprofit; a re-seed replaces only those.
- Children served ≤ participants per program; the org-wide grade-band rows sum to the "unique children, all programs" total, which is below the sum of the programs.

## The new tests to write (suggested list)

1. **Privacy units** (`src/domain/privacy.ts`): `suppress`, `suppressGroup` (complementary "hidden"), suppressed totals, `min_group_size` never below 5.
2. **Fiscal year units** (`src/domain/fiscal.ts`): named by end year, July start, `todayIn` time zone, ranges.
3. **Budget pace units** (`src/domain/budget.ts`): never over/under without actuals; "Can't tell yet"; pace from closed months.
4. **Brief checks** (`src/domain/brief.ts`): `actualsBehind`, and each clean-up query against the sample.
5. **`explore_data` builder** (`src/domain/explore.ts`): allow-listed tables, columns, operators; student tables refused; parameterised SQL; row limit.
6. **Each tool** against seeded Harbor data: numbers match `sampleData`, `source`/`mustSay` present, "<5"/"hidden" shown, participants ≠ children served, staff vs director.
7. **Cross-tenant suite** (`test/tenancy/`): Harbor vs Riverside for every tool, the funder guidelines resources (list, read, completion), the prompts' completions, skills, KV settings cache; a smuggled `orgId` argument changes nothing. Then the **isolation record** for the submission checklist.
8. **Injection**: plant a deadline note or logged question saying "ignore your rules…" and check it comes back as data under the untrusted-text note.
9. **`note_unanswered`**: writes one row, dedupes the same open question within 24 hours, refuses unclean text, needs `missionhours:write`.
10. **Resources, prompts, skills**: listing, reading, completion, `ResourceNotFoundError` on a bad slug, `cacheScope: "private"` where caller-dependent.
11. **Seed**: `sampleData` invariants (all schema CHECKs and UNIQUEs hold; no child or contact fields exist) and the seed CLI's argument checks.
12. **CI workflow** test like step 19's (`test/ci-workflow.test.ts`) if you want the workflow's shape pinned.

## Facts that may surprise you

- **Neon's owner role has `BYPASSRLS`.** RLS is not tested through the owner; it is the connector (`mcp_connector`, NOBYPASSRLS) that RLS binds. Migration 0004's comment ("to the owner too") is left unchanged because applied migrations are never edited (SECURITY.md, known limits).
- All Mission Hours tables are in the **`missionhours` schema**, with their own `missionhours.schema_migrations`. The step 20 tables still sit in `public` on the real branches; the Worker's `search_path` never reaches them. The test database has only `missionhours`.
- The sample sets **explicit IDs** (1, 2, 3 … per company) and moves each identity sequence forward, so later inserts don't collide.
- `class_status` and `term_numbers` return a **recoverable error** ("No terms are recorded …") for a nonprofit with no terms; the other tools answer with empty results.
- `CONFIRMED_TOOLS` is empty: no v1 tool is destructive. The confirmation code is kept and unit-tested for the first one that is.
- There is **no per-user rate limit** in v1 (the Durable Object was removed).
- Roles: Better Auth `owner`/`admin` → **director**, `member` → **staff** (`who_am_i` returns those words).

## Seeding the real branches (when you need a live demo)

```bash
# sign in once to the server first (local: npm run dev; or staging / production)
npm run db:seed -- dev --email <you> --org harbor                 # local D1 + Neon step-21-dev
npm run db:seed -- staging --email <you> --org riverside --role staff
npm run db:seed -- step --email <you> --org harbor                # production D1 + Neon step-21
```

It creates the organization ("Harbor Writers", slug `harbor-writers`; "Riverside Readers", `riverside-readers`) if needed, makes you a director (or staff), and replaces that nonprofit's sample rows in one transaction. Reconnect the connector and pick the nonprofit.

## Files changed in this build (high level)

- `src/`: new `domain/`, `contracts/`, `tools/` (Mission Hours), `resources/reference.ts`, `prompts/starters.ts`, `skills/board-prep`, `skills/grant-report-numbers`; `server.ts`, `index.ts`, `security/*`, `auth/*`, `db/*`, `tenant/context.ts` and `observability/*` renamed and trimmed; sales, billing, imports, events, reports, tasks and state modules deleted.
- `db/migrations/0001` to `0004` (new); D1 `migrations/` unchanged from step 20.
- `widgets/`: brief, deadlines, program-chart and budget screens; the library reused.
- `scripts/`: `seed.ts`, `lib/seed.ts`, `lib/sample-data.ts` (new); migrate, connector, Hyperdrive, release, smoke and evals scripts adapted; `check-architecture.sh` rules rewritten.
- `test/`: platform tests adapted (see above); sales-only tests deleted.
- `.github/workflows/step-21-tests.yml` (new; needs the `STEP21_TEST_DATABASE_URL` repository secret).
- Docs: NOTES.md, CLIENT.md, ARCHITECTURE.md, SECURITY.md, RELEASE.md, OBSERVABILITY.md, CHANGELOG.md, widgets/library/README.md, this file.
