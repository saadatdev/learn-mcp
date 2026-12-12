# Step 16: bugs found by the tests

Found while testing the step 16 build. Each entry names the test that shows it, what failed, and where. The test stays in the suite as proof.

## 1. `isCleanText` refuses harmless text with a spaced `<` (low)

- **Test:** `test/security-unit.test.ts` › untrusted text › "isCleanText refuses control, invisible and direction-changing characters, and markup" (the good-names half).
- **What failed:** `isCleanText("a < b and c > d")` returned `false` (`expected false to be true`).
- **Where:** `src/security/untrusted.ts:62`. The markup pattern `/<\s*\/?\s*[a-z!?]/i` let spaces sit between `<` and the letter. HTML only opens a tag when the letter (or `/`, `!`, `?`) comes straight after `<`, so `< b` is text in every browser. The check refused display names such as "Fittings < b grade" and protected nothing.
- **Fix:** the pattern is now `/<\/?[a-z!?]/i`. `<script>`, `</b>`, `<img src=x>`, `<!--` and `<?xml` are still refused (same test, bad-names half).

Fixed: src/security/untrusted.ts
