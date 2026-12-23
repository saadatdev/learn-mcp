# Release checklist (step 18)

How a change reaches Stockroom's customers: tested, staged, watched and, if it goes wrong, rolled back in one command. Run every command from `step-18-deploy-and-test/`. The exact first-deploy commands for this account are in [HANDOFF.md](HANDOFF.md).

## The two environments

| | Production | Staging |
|---|---|---|
| Worker | `learn-mcp-step-18` | `learn-mcp-step-18-staging` |
| `/mcp` URL | https://learn-mcp-step-18.saadat-mcp.workers.dev/mcp | https://learn-mcp-step-18-staging.saadat-mcp.workers.dev/mcp |
| Who uses it | paying customers | you, before every release |
| D1 (sign-in, companies, tenant registry) | `learn-mcp-step-18-auth` | `learn-mcp-step-18-staging-auth` |
| KV (settings cache) | `learn-mcp-step-18-cache` | `learn-mcp-step-18-staging-cache` |
| Neon (both projects) | branch `step-18` | branch `step-18-dev` (also `npm run dev`'s) |
| Hyperdrive | `learn-mcp-step-18`, `learn-mcp-step-18-enterprise` | `learn-mcp-step-18-staging`, `learn-mcp-step-18-staging-enterprise` |
| Queues | `learn-mcp-step-18-{order-imports,events}` and their `-dlq` | `learn-mcp-step-18-staging-{order-imports,events}` and their `-dlq` |
| Workflow, Durable Objects | `learn-mcp-step-18-sales-report`; `UserState`, `EventHub` of this Worker | `learn-mcp-step-18-staging-sales-report`; this Worker's own |
| Metrics dataset | `learn_mcp_step_18_tool_calls` | `learn_mcp_step_18_staging_tool_calls` |
| Secrets | `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`, set on this Worker | the same names, set on this Worker |

All names and IDs live in [`environments.ts`](environments.ts), and `cloudflare.config.ts` picks one column with `--mode`. `test/environments.test.ts` fails if the two columns ever share a value. The Hyperdrive configs all use `sslmode verify-full` with Neon's CA (`3a148502-…`) and **caching off**, and log in as `mcp_connector`, with a different password on each branch.

## Versioning and the changelog

- The server's version is in `src/server.ts` (`0.18.0`). Clients see it with the server's name, which is the Worker's name, so a client connected to staging shows `learn-mcp-step-18-staging`.
- Bump it for every release: **patch** for a fix, **minor** for a new tool or field, **major** for anything that breaks a client (a renamed field, a removed tool, a changed input).
- Add a dated entry at the top of [CHANGELOG.md](CHANGELOG.md): what changed for users, any migration, and anything clients must do (reconnect, new scope).
- A breaking change ships in two releases. First add the new field and keep the old one, and say in the changelog when the old one goes. Remove it in a later release (practice question 6).

## Expand, deploy, contract (migrations)

A rollback changes **code only**. D1, Neon, KV and queued messages stay as the newer version left them. Every migration must therefore work with the version before it:

1. **Expand:** add tables, columns (nullable or with a default) and indexes. Never rename or drop in the same release. Apply to staging's branches, then to production's (`npm run db:migrate:dev`, then `npm run db:migrate:step`, which apply to both Neon projects), and `npm run auth:migrate:<staging|production>` for D1 (CI does D1 for you).
2. **Deploy** the code that uses the new columns.
3. **Contract:** in a later release, once no running version needs the old shape, drop it.

Step 18 adds no migration: all four branches already had migrations 0001 to 0015, and both D1 databases have 0001 and 0002.

## Before the release

- [ ] CI is green on the commit (**Actions → step-18 tests and deploy**). That run includes the cross-tenant suite (`test/tenancy/`), the environment tests, the architecture check and both `--dry-run` builds.
- [ ] Version bumped and the changelog written.
- [ ] Every migration is expand-only, and it's applied to staging first.
- [ ] **Staging deployed** (CI on `main`, or by hand with `npm run deploy:staging`), and `npm run smoke -- staging` passes.
- [ ] **Eval gate on staging:** `npm run evals -- --min-pass-rate 0.9`, with `EVAL_MCP_URL` set to staging's `/mcp` and a staging test user's token. CI runs this when its secrets are set; otherwise run it by hand. A pass rate below the gate blocks the release.
- [ ] **The cross-client plan on staging,** at least the rows marked ★ in [TEST-PLAN.md](TEST-PLAN.md), in Claude and ChatGPT.
- [ ] `npm run release -- status production` shows what's serving now. Write the version ID down: it's your rollback target.

- [ ] **Verification gate on staging** ([Agentic Application Verification](../docs/agentic-app-verification.md)): rerun the oracle comparison in [verification/oracle.md](verification/oracle.md) (my own SQL on the staging branch vs the staging server's answers over MCP, money exact to the paisa) and the browser check (Claude's built-in browser on claude.ai with the staging connector, as a test user), then update [VERIFICATION.md](VERIFICATION.md) for the commit being released. Any mismatch stops the release.

## Releasing

**All at once** (the default, and what CI does):

```powershell
npm run deploy:production
npm run smoke -- production
```

**Gradually** (a risky change, or many users):

```powershell
npm run versions:upload:production                 # uploads the new version; traffic doesn't move yet
npm run release -- status production               # note the new version's ID
npm run release -- split production --new <new version id> --percent 10          # dry run: read the plan
npm run release -- split production --new <new version id> --percent 10 --yes    # 10% new, 90% old
# watch for at least 30 minutes (below), then:
npm run release -- promote production --to <new version id> --yes                # 100% new
```

With a split, two versions serve one Worker. Each request goes to one of them, so both must work with the same data, which is the expand rule again. A Durable Object runs one version at a time. A Workflow run that is already going continues on the code that started it.

## What to watch after each release (the first hour)

Logs and traces are explained in [OBSERVABILITY.md](OBSERVABILITY.md). To watch live:

```powershell
npx cf observability tail --worker learn-mcp-step-18
```

| Watch | Where | Roll back if |
|---|---|---|
| Smoke test | `npm run smoke -- production` | any check fails |
| Tool errors | `tool_call` lines with `errorType` `internal` or `exception`, `tool_error` lines (each has a reference) | more than 1% of calls, or any new kind |
| Refusals | `errorType` `forbidden` / `refused` / `rate_limited` | a sudden jump for one tool (a scope or role mistake) |
| Queues | `unknown_queue`, `import_dead_letter`, events `abandoned` | any `unknown_queue` (a queue wired to the wrong Worker) |
| Latency | tool-call `ms`, the `execute_tool` and `db.transaction` spans; metrics SQL in OBSERVABILITY.md | p95 more than about double the last release's |
| Requests and CPU | dashboard → Workers & Pages → `learn-mcp-step-18` → Metrics | errors climbing, CPU near its limit |
| Clients | one ★ row from TEST-PLAN.md in Claude and in ChatGPT | a tool missing or a widget blank |

## Rolling back

```powershell
npm run release -- rollback production         # dry run: shows which version it would go back to
npm run release -- rollback production --yes   # all traffic to that version, in seconds
npm run smoke -- production
```

- With no `--to`, it goes back to the last version that served all traffic before the current one. To pick one yourself, pass `--to <version id>` (`npm run release -- status production` lists them).
- **It changes code only.** If a migration was expand-only, the old code still works. If a migration broke the old code, roll forward with a fix instead.
- **Secrets aren't rolled back.** If a secret changed since the target version, Cloudflare refuses the rollback. Only override that (`npx cf workers deployments create ... --bypass-deployment-checks`) if the old version works with the new secret.
- Then fix the bug on a branch, let CI test it, and release again through staging.
- Write in CHANGELOG.md what was rolled back and why.

## The rollback drill (do once, on staging)

Practise on staging, where no customer is affected:

1. Deploy staging twice, so it has two versions: `npm run deploy:staging`, change nothing, then `npm run deploy:staging` again.
2. `npm run release -- status staging`: two versions, and "A rollback now would go to …".
3. `npm run release -- rollback staging`: read the dry run.
4. `npm run release -- rollback staging --yes`, then `npm run release -- status staging`: the older version serves 100%.
5. `npm run smoke -- staging` passes.
6. Record the times and version IDs in NOTES.md.

## Secrets per environment

- Each Worker holds its own `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`, sent with the first deploy (`--secrets-file`) or set with `npx cf workers secrets update <NAME> --worker <worker>`, run in your own terminal. Later versions keep them, so CI never needs them.
- Staging may reuse production's values while this is a bootcamp server: no data is shared, since a token is bound to its own origin and each D1 holds its own signing keys. A real client's production should have its own values: changing a secret on one Worker then can't affect the other.
- Rotating `BETTER_AUTH_SECRET` signs everyone out of that environment. Rotating `CONFIRM_SECRET` only voids confirmations in flight.
- **CI's Cloudflare token:** create it under My Profile → API Tokens → Create Token → Custom, for this account only, with Workers Scripts Edit, D1 Edit, Queues Edit, Workers KV Storage Read, Hyperdrive Read and Account Settings Read. If a deploy says `Authentication error` for some resource, add that permission and nothing broader.

## Adding a custom domain

This Cloudflare account has no domain yet, so both environments stay on `workers.dev`. To add one later, for example `mcp.stockroom.example` for production:

1. Add the domain's zone to this Cloudflare account (its nameservers must point to Cloudflare).
2. In `environments.ts`, change production's `undefined` to `"mcp.stockroom.example"`. That sets `domains` in `cloudflare.config.ts`, and `cf deploy` attaches the domain and its certificate. It also moves `BETTER_AUTH_URL`, so tokens are issued for `https://mcp.stockroom.example/mcp`.
3. Run the tests: `test/environments.test.ts` shows the new origin, and the smoke test checks it after the deploy.
4. Deploy, then `npm run smoke -- production`.
5. **Every client must reconnect.** A token's audience is the old `workers.dev` URL, so the server refuses it at the new one (practice question 8). Tell customers before you switch, and update the URL in NOTES.md, the CI environment URL and any directory listing.
6. `workersDev` stays `true` so nothing breaks during the switch. Turn it off once every client has moved over.
