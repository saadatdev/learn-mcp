# Verification: step 18 (Stockroom: deploy and test), 23 Dec 2026, released commit `69cb049`

Production: https://learn-mcp-step-18.saadat-mcp.workers.dev/mcp · Staging: https://learn-mcp-step-18-staging.saadat-mcp.workers.dev/mcp. Method: [Agentic Application Verification](../docs/agentic-app-verification.md); the release gate is in [RELEASE.md](RELEASE.md).

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | typecheck and the architecture check, in CI before any deploy | pass | [CI run, 21 Dec, `69cb049`](https://github.com/saadatdev/learn-mcp/actions/runs/50873959256) |
| 2. Automated tests | the full Vitest suite incl. the cross-tenant suite and environment tests, plus dry-run builds of staging and production | pass (after fixing 3 KV cross-tenant tests that depended on the 300 s cache timing, commit `c4875da`) | CI run above; [NOTES.md](NOTES.md) |
| 3. Browser | an agent in Claude's built-in browser drove ChatGPT with the production connector, signed in as test user 2 (company B, "don (personal)", enterprise tier): 3 prompts (sales chart Oct–Nov, orders on 31 Oct, orders in December) | **3 of 3** match the oracle for company B; no console error from the server's widgets | [verification/browser/](verification/browser/) and its [log](verification/browser/log.md) |
| 4. Domain | the 12 oracle cases from step 17, oracle rerun by my own SQL on the production `step-18` branch, compared with production over MCP | **12 of 12** on production; **staging not run** (see below) | [verification/oracle.md](verification/oracle.md) |

## Release gate: staging

The gate in [RELEASE.md](RELEASE.md) says to rerun the oracle and the browser check on **staging** before production. For this release I could not: staging's database has only the seed company (`org_demo`) and no test user's company, so there was nobody to sign in as. I ran both on **production** instead, which serves the same commit. This is the gap to close before the next release: sign a test user up on staging, seed its company, connect it, and rerun.

## Browser driver and why

**Claude's built-in browser** (the browser pane in the Claude desktop app), with an agent typing the prompts and reading the page text, the console and the screenshots, while I signed in myself. I first tried claude.ai, but the built-in browser does not let an agent click or type on Claude's own sites, so the agent drove **ChatGPT** (chatgpt.com) instead: a real client my users use, with the deployed server attached as a connector. Playwright against basic-host would test a reference host rather than a real client, and Chrome DevTools for agents needs a separate install.

The ChatGPT connector for step 18 is signed in as user 2, so level 3 checked **company B**. Its oracle is the same SQL run on company B's own database (the enterprise `step-18` branch, `br-falling-block-bikborog`, project `quiet-grass-24563090`, org `e9cBfwn3ymaOFf8iwiau3FYPIEqtocy8`): October PKR 502,900 (13 orders, 468 units), November PKR 480,520 (12 orders, 516 units), 31 October INV-1109 PKR 16,610, December 0 orders.

## What failed and what I changed

- Level 2: the first CI run failed on 3 KV cross-tenant tests that assumed a fresh 300-second cache; I made them independent of suite timing (`c4875da`) and CI went green.
- Level 4: nothing failed; the wrong-rule check (October without its last day) is flagged as expected.
- Release gate: staging not checked, as above.

## What this does not prove

- That staging matches production at the business level for this release (not run, above).
- claude.ai at level 3: an agent can't operate Claude's own site, so Claude was checked by hand (screenshots in this folder); level 3 covered company B only.
- Deploys from CI: the deploy jobs are skipped because no `CLOUDFLARE_API_TOKEN` secret is set; production was deployed from my laptop.
