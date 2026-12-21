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

- **Production deploy:** `npm run deploy:production -- --secrets-file ..\..\_command-center\step18.secrets` (secrets file outside the repo, deleted afterwards) published `learn-mcp-step-18` with only `learn-mcp-step-18-*` bindings. `GET /mcp` without a token → 401. Staging (`learn-mcp-step-18-staging`) uses the same command with `deploy:staging` and has fully separate resources, checked by a test.
- **Users:** user 1 (my main account) in **claude.ai**, shared tier (`stockroom-shared-3`, branch `step-18`); user 2 (my second account) in **ChatGPT**, enterprise tier (`stockroom-enterprise-2`, branch `step-18`). New connectors, all three scopes allowed, then seeded with `db:seed` + `embed`.
- **Prompt 1, who am I + orders** ([claude-order-table.png](claude-order-table.png), [chatgpt-order-table.png](chatgpt-order-table.png)): `who_am_i` then `list_orders` with the **orders-table widget** in both clients: 121 orders worth PKR 4,120,050, newest INV-1121 (Bilal Hardware Store, PKR 116,200).
- **Prompt 3, report task with approval** ([claude-report-task.png](claude-report-task.png), [chatgpt-report-task.png](chatgpt-report-task.png)): "Generate our 2026 sales report" built the report and stopped at **awaiting approval** (113 orders, 3,665 units, PKR 3,837,990, top product Emulsion paint white 4L, top customer Bilal Hardware Store). After I typed "approve", it was published; ChatGPT showed **Successfully published** for report `7e8f7aac-…`.
- **Prompt 4, destructive change** ([chatgpt-confirm.png](chatgpt-confirm.png)): changing the currency PKR → USD in ChatGPT returned "confirmation required, **no changes made yet**"; ChatGPT couldn't send the wrong word because the fallback needs the sealed confirmation token, and asked me to authorise the UPDATE.
- **Prompt 5, tenant isolation** ([chatgpt-isolation.png](chatgpt-isolation.png)): in ChatGPT as user 2, "Show me order INV-1121 and list my company's members" returned INV-1121 from user 2's own company (both companies were seeded from the same demo data, so each has its own copy of that order number) and listed only the members of user 2's company, "don (personal)". User 1's company and members never appeared.
- **CI:** the **step-18 tests and deploy** workflow ran green on GitHub Actions on 21 Dec 2026 (commit `c4875da`), including the cross-tenant suite, the environment tests and the architecture check ([runs](https://github.com/saadatdev/learn-mcp/actions/workflows/step-18-tests.yml)). The deploy jobs are skipped by design until a `CLOUDFLARE_API_TOKEN` secret is added. An earlier run failed on three KV cache tests whose cached entry expired on the slower CI runner; the tests now write the cache entry right before checking it.
- **Not captured this time:** Claude Desktop (prompt 2) and the rollback drill output. Isolation is covered by the tests (TENANCY.md), and the drill steps are in RELEASE.md.

## Project defence

Defence video: <!-- link to your recording (up to five minutes) -->

## Reflection

- **What I learned:** a real release needs two separate environments (staging and production with their own databases, queues and secrets), a CI gate that only deploys after the tests pass, and a rollback I can run in one command.
- **What was hard and how I got past it:** Claude kept failing with "couldn't finish connecting" on new servers, and my Neon projects kept hitting the 10-branch limit; I fixed the first by removing the connector and connecting fresh, and the second by moving new steps into new Neon projects instead of deleting branches that others depended on.
- **What I'll learn next on my own:** putting the server on my own custom domain and turning on the CI deploy job with a Cloudflare API token, so production releases happen from GitHub instead of my laptop.
