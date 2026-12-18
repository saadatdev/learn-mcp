# Bugs found during testing (step 21, Mission Hours)

## 1. Small-group suppression did not enforce the floor of 5 in `src/domain/privacy.ts`

- **Found by:** `test/privacy.test.ts` (`never lets min_group_size drop below 5`, `enforces the floor of 5 even if a lower minGroupSize is passed`, `suppresses small totals and keeps 0 and 5+ exact`).
- **What happened:** `suppress()`, `suppressGroup()`, `suppressedTotal()`, and `suppressionNote()` accepted any `minGroupSize` value (e.g. `2` or `3`) without clamping it to at least `5`, so `suppress(3, 3)` returned `3` and `suppress(1, 2)` returned `"<2"`. While `org_settings.min_group_size` has a Postgres `CHECK (min_group_size BETWEEN 5 AND 20)` and a Zod `.min(5)` check, `src/domain/privacy.ts` itself documented that `min_group_size` is never below 5 and is the single module responsible for suppression (ARCHITECTURE.md rule 9).
- **Fix:** Clamped `minGroupSize` with `Math.max(5, Math.trunc(minGroupSize))` in `suppress()` and `suppressionNote()` (which `suppressGroup()` and `suppressedTotal()` also call).
- **Fixed:** `src/domain/privacy.ts`
