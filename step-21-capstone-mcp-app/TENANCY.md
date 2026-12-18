# Tenant Isolation Record: Mission Hours (step 21)

Proof that **Harbor Writers** and **Riverside Readers** never see each other's data in `learn-mcp-step-21`, and that the isolation and privacy checks actually catch regressions when broken.

## 1. Isolation boundaries verified

| Layer | Boundary | Test coverage |
| --- | --- | --- |
| Token & D1 membership | Company (`orgId`) and role come only from the verified token and are re-checked in D1 on every request; no tool takes an `orgId` or `userId`. | `test/tenant-negative.test.ts`, `test/isolation.test.ts`, `test/tenant-context.test.ts`, `test/protect-mcp.test.ts` |
| Neon Postgres (RLS) | Shared `missionhours` schema (15 tables), `FORCE ROW LEVEL SECURITY` on every table, `app.tenant_id` set transaction-locally via `forTenant()` as `mcp_connector` (`NOBYPASSRLS`), no `SECURITY DEFINER` / owner-rights views / matviews. | `test/db.test.ts`, `test/rls.test.ts`, `test/for-tenant-only.test.ts`, `test/router.test.ts` |
| Every Mission Hours tool | `todays_brief`, `program_numbers`, `class_status`, `term_numbers`, `demographics`, `grant_deadlines`, `grant_money`, `funder_history`, `budget_check`, `explore_data` (all 10 allow-listed tables), `note_unanswered` (live canary write), plus smuggled `orgId` arguments. | `test/tenancy/cross-tenant.test.ts` |
| Resources, prompts, skills | Funder guidelines (`resources/list`, `resources/read`, `completion/complete`), starter prompt completions (`grant_report_numbers`, `term_review` with Harbor-only canary term), and shared skills (`skills/list`, `read_skill` contain zero tenant data). | `test/tenancy/cross-tenant.test.ts`, `test/mcp-extras-and-screens.test.ts` |
| Workers KV settings cache | `src/tenant/cache.ts` keys every entry with `org:<orgId>:<part>`, keeping each nonprofit's `org_settings` (e.g. `min_group_size`) separate. | `test/tenancy/cross-tenant.test.ts` |

## 2. Planted-bug checks

Each check broke one real guard in `src/`, verified that the targeted tests went red, then reverted the change and confirmed green in the full suite.

| # | Planted bug in `src/` | Tests that went red | Failure observed | Reverted & green? |
| --- | --- | --- | --- | --- |
| 1 | **`src/tenant/cache.ts`**: changed `const key = tenantKey(tenant, part)` to `const key = part` (dropping the `org:<orgId>:` KV prefix). | `test/tenancy/cross-tenant.test.ts` › `KV settings cache (org:<orgId>:settings) keeps each nonprofit's settings separate` | `expected 12 to be 5` — Harbor's cached `minGroupSize` (12) leaked into Riverside's `readSettings()` call. | Yes |
| 2 | **`src/tools/director-only.ts`**: changed `isDirectorNow()` to `return true` unconditionally (bypassing the director role check). | `test/isolation.test.ts` (4 of 5 tests failed: `refuses staff with a clear 403-style error and shows them no numbers`, `follows the role in the database, not the role when the person connected`, `ignores any company or role the model tries to pass in`, `staff can't read the budget tables through explore_data either`) | `expected undefined to be true` — staff and demoted directors received `budget_check` and `explore_data` (`budget_lines`) results instead of `403 Forbidden`. | Yes |
| 3 | **`src/domain/privacy.ts`**: changed `suppress()` to `return n` (disabling small-group `<5` suppression). | `test/privacy.test.ts` (9 of 13 tests failed) and `test/tools-programs.test.ts` (3 tests failed: `class_status`, `term_numbers`, `demographics`) | `class_status` returned `[9, 7, 8, 15, 13, 14, 16, 2]` and `term_numbers` returned `[24, 58, 2]` instead of `"<5"` and `"hidden"`; `demographics` exposed raw counts `<5`. | Yes |
