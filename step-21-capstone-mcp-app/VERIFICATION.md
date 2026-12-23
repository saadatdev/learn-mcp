# Verification: step 21 capstone (Mission Hours), 23 Dec 2026, commit `ceef0d1`

Production: https://learn-mcp-step-21.saadat-mcp.workers.dev/mcp. Sample nonprofits only (Harbor Writers, Riverside Readers). Method: [Agentic Application Verification](../docs/agentic-app-verification.md). This file is part of what I hand the client.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck`; `scripts/check-architecture.sh` | pass; 10 of 10 rules (local) | [NOTES.md](NOTES.md) "Evaluation results" |
| 2. Automated tests | full suite on Neon test pair D (31 files incl. privacy, fiscal-year, budget, explore and all 13 tools); the 25-case eval set | 329 of 329 (local); **evals 24 of 25**; **CI not green** (see below) | [NOTES.md](NOTES.md), [evals/results.md](evals/results.md) |
| 3. Browser | an agent in Claude's built-in browser drove ChatGPT with the production connector: a who-am-I, today's brief, program numbers, and a request for **another nonprofit's** (Harbor Writers') deadlines | the connector is signed in to my empty personal workspace, so it showed only empty states (0 deadlines, no reach records, "can't tell" budget) and **no Harbor data leaked**; one date-edge issue found (below) | [verification/browser/](verification/browser/) and its [log](verification/browser/log.md) |
| 4. Domain | 10 oracle cases taken from the client's acceptance tests in [CLIENT.md](CLIENT.md) plus money, ranking, fiscal-year and cross-tenant cases; my own SQL on the `step-21` branch; match rule: money to the cent, counts and dates exact | **10 of 10**; the deliberate "add the programs" case (169 vs 155) is caught | [verification/oracle.md](verification/oracle.md), [verification/oracle.sql](verification/oracle.sql) |

## Browser driver and why

**Claude's built-in browser** (the browser pane in the Claude desktop app), with an agent typing the prompts and reading the page text, the console and the screenshots, while I signed in myself. I first tried claude.ai, but the built-in browser does not let an agent click or type on Claude's own sites, so the agent drove **ChatGPT** (chatgpt.com) instead: a real client my users use, with the deployed server attached as a connector. Playwright against basic-host would test a reference host rather than a real client, and Chrome DevTools for agents needs a separate install.

The ChatGPT connector for step 21 is signed in to my personal workspace (no sample data), not to a sample nonprofit, so level 3 checked the empty states and the cross-nonprofit refusal rather than Harbor's numbers. Harbor's numbers were checked over MCP at level 4.

## What failed and what I changed

- **CI:** the step-21 workflow fails at its first step because the repository secret `STEP21_TEST_DATABASE_URL` (test pair D) is not set, so GitHub never ran the suite. The same suite passes locally. Fix: add the secret, rerun.
- **Evals:** budget-03 (a staff member asks about the budget): the model called no tool because `budget_check` says "Directors only", so the server never got to give its refusal. Next: reword the description so anyone may call it and staff get a short refusal, then rerun the case.
- **Level 4:** nothing failed.

- **Level 3, date edge:** in ChatGPT the deadlines screen showed the window **2026-12-23 to 2027-03-23** while its source line said "as of today (2026-12-22)". ChatGPT most likely passed its own date as `from` (already 23 Dec in UTC and Pakistan, still 22 Dec in New York), so a deadline due on the nonprofit's "today" would drop out of the window. The server's own default (no `from`) uses New York's date correctly (level 4, case 3). Next: make the description say more firmly to leave `from` out for "today", or clamp a `from` of tomorrow to the nonprofit's today.

## What this does not prove

- That the client's real numbers are right: everything here is sample data. At acceptance she reruns these checks on staging against her own numbers.
- Acceptance test 5's staff refusal live (no staff user connected; covered by the tests).
- claude.ai at level 3: an agent can't operate Claude's own site, so Claude was checked by hand (screenshots in this folder).
- Level 3 with a sample nonprofit's real figures: needs the ChatGPT connector reconnected with Harbor Writers or Riverside Readers chosen.
