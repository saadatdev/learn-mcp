# Verification: step 17 (Stockroom: testing and observability), 23 Dec 2026, commit `ceef0d1`

Live server: https://learn-mcp-step-17.saadat-mcp.workers.dev/mcp. Method: [Agentic Application Verification](../docs/agentic-app-verification.md).

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck` (skills, widgets, `cf workers types`, `tsc`, widgets `tsc`); `scripts/check-architecture.sh` (10 rules in [ARCHITECTURE.md](ARCHITECTURE.md)); my review of the diffs | pass; 10 of 10 rules; the planted `pg` import in a tool was caught (exit 1) and reverted | [NOTES.md](NOTES.md) "Architecture check"; CI [step-17 tests run](https://github.com/saadatdev/learn-mcp/actions/runs/51242177245) |
| 2. Automated tests | Vitest in the Workers runtime: 58 files, 1,265 tests incl. the cross-tenant, isolation, observability and MCP integration suites; the 30-case eval set | local: 1,263 of 1,265 in the full parallel run, the 2 others (rate-limit timing) green on an isolated rerun. **CI on `ceef0d1`: failed** on 3 KV cross-tenant tests (timing, below); fix ported, CI to rerun on the next push. **Evals 30 of 30** | [NOTES.md](NOTES.md) "Tests", [evals/results.md](evals/results.md), CI run above |
| 3. Browser | **not run for step 17's own server**: the built-in browser can't drive claude.ai, and ChatGPT has no step-17 connector. The same tools and widgets, deployed as step 18, were checked in a real browser (see step 18) | not run here | [../step-18-deploy-and-test/VERIFICATION.md](../step-18-deploy-and-test/VERIFICATION.md); manual screenshots in this folder |
| 4. Domain | 12 oracle cases on company A, answers from my own SQL on the `step-17` Neon branch, match rule: money exact to the paisa | **12 of 12**; the deliberate wrong-rule case is caught | [verification/oracle.md](verification/oracle.md), [verification/oracle.sql](verification/oracle.sql) |

## Browser driver and why

**Claude's built-in browser** (the browser pane in the Claude desktop app), with an agent typing the prompts and reading the page text, the console and the screenshots, while I signed in myself. I first tried claude.ai, but the built-in browser does not let an agent click or type on Claude's own sites, so the agent drove **ChatGPT** (chatgpt.com) instead: a real client my users use, with the deployed server attached as a connector. Playwright against basic-host would test a reference host rather than a real client, and Chrome DevTools for agents needs a separate install.

For step 17 there was nothing for it to drive: my step-17 connector exists only in claude.ai, which the agent can't operate, and adding it to ChatGPT would mean a new OAuth connection. Step 18 is this server plus the release setup, so its level 3 covers the same widgets.

## What failed and what I changed

- Level 2: two rate-limit tests failed in the full parallel run and passed alone. Cause: timing under load, not a logic bug; recorded in HANDOFF.md.
- **Level 2, CI:** the step-17 workflow's run on `ceef0d1` failed 3 tests in `test/tenancy/cross-tenant.test.ts` ("KV keys"): B's settings were no longer in KV because the cache entry from setup expires after 300 s and the CI runner reached these tests later than that. Not a leak: A never got B's data. I ported step 18's fix (commit `c4875da`): each test has B cache its own settings again right before looking in KV. The next push reruns CI.
- Level 2, earlier in the step: four real bugs found by the new tests and fixed (secret tails leaking through `scrubText`, and three more, see [BUGS.md](BUGS.md)).
- Level 4: nothing failed. To prove the comparison works I added a case with a deliberately wrong date rule (October without its last day, PKR 486,290); it is flagged as a mismatch against the server's PKR 502,900.

## What this does not prove

- Neither client was driven by an agent for this step's server; both were checked by hand (screenshots in this folder).
- The evals are tool choice by one model, one run each, not repeated.
- Real customer volumes: the oracle uses the 121-order seed, not a client's real data.
- Company B (the enterprise tier) is not in the oracle; its isolation is covered by the cross-tenant tests, not by business answers.
- Level 3 for this step's own deployment (see the table).
