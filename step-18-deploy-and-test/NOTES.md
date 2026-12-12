Live MCP URL: https://learn-mcp-step-18.saadat-mcp.workers.dev/mcp

Staging MCP URL: https://learn-mcp-step-18-staging.saadat-mcp.workers.dev/mcp

# Step 18 notes: deploy and test

Where the rest is:

- [HANDOFF.md](HANDOFF.md): the exact PowerShell deploy commands, the seed commands, the client test prompts and the screenshot list.
- [RELEASE.md](RELEASE.md): the release checklist, the rollback steps and the custom-domain steps.
- [TEST-PLAN.md](TEST-PLAN.md): the cross-client test plan.
- [CHANGELOG.md](CHANGELOG.md): what changed for users.
- [TENANCY.md](TENANCY.md): the isolation record, with step 18's section and planted bugs 19 to 22.

## What step 18 adds

- **Two environments, from one config.**
  - [environments.ts](environments.ts) holds every name and ID, and `cloudflare.config.ts` picks one set with `--mode staging|production`.
  - **Production** is `learn-mcp-step-18`, on the `step-18` Neon branches.
  - **Staging** is `learn-mcp-step-18-staging`, on the `step-18-dev` branches.
  - Each has its own D1 sign-in database, KV cache, two Hyperdrive configs (verify-full, caching off), four queues, Workflow, Durable Objects and metrics dataset. They share nothing, so a staging token, setting or message can't reach production.
- **workers.dev, with a documented path to a custom domain.** The account has no custom domain. RELEASE.md shows how one would be added: one `customDomain` field in `environments.ts`, and the origin, OAuth audience and issuer follow it.
- **A guard on queue names.** The Worker knows its own queue names (`src/environment.ts`). A consumer refuses any message from another queue and retries it, instead of processing another environment's or another step's message.
- **Release scripts.**
  - `npm run smoke -- staging|production` checks the deployed server: `401` with the right challenge, OAuth metadata for this origin, and the tools with a test token.
  - `npm run release -- status|rollback|split|promote` reads deployments and prints the `cf` command. With `--yes` it runs it; without, it is a dry run.
  - `npm run evals -- --min-pass-rate 0.9` is the release gate.
- **CI/CD.** `.github/workflows/step-18-tests.yml` runs typecheck, the architecture check, the full suite and dry-run builds of both environments. Only after those pass, and only on `main`, it deploys staging, smoke-tests it, runs the eval gate, then deploys production (behind the `production` environment's approval). It skips cleanly when `CLOUDFLARE_API_TOKEN` isn't set.

## Tests

- **New tests:**
  - `test/environments.test.ts`
  - `test/environment-queues.test.ts`
  - `test/smoke.test.ts`
  - `test/release.test.ts`
  - `test/ci-workflow.test.ts`
- **The earlier suites** are copied from step 17.
- **Counts** are in [HANDOFF.md](HANDOFF.md).
- **Planted bugs 19 to 22,** each caught: [TENANCY.md](TENANCY.md).

## Deploy and what I saw

<!-- Staging deploy, smoke test, production deploy, the rollback drill, and what each client did. -->

## Screenshots

<!-- claude-*.png, claude-desktop-*.png, chatgpt-*.png, claude.png, chatgpt.png: one line each on what it shows. -->

## Project defence

Defence video: <!-- link to your recording (up to five minutes) -->

## Reflection

<!-- Three lines in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
