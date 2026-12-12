# Release checklist (step 20)

How a change reaches Stockroom's customers: tested, watched and, if it goes wrong, rolled back in one command. Run every command from `step-20-billing-and-distribution/`.

Step 18 taught two environments (staging and production). **Steps 19 and 20 keep one**, production, so it uses half the bootcamp account's resources; the release, smoke and rollback scripts are the same and point at it. To bring staging back, add a second entry to `ENVIRONMENTS` in [`environments.ts`](environments.ts) as step 18 does.

## The environment

| | Production |
|---|---|
| Worker | `learn-mcp-step-20` |
| `/mcp` URL | https://learn-mcp-step-20.saadat-mcp.workers.dev/mcp |
| D1 (sign-in, companies, tenant registry) | `learn-mcp-step-20-auth` |
| KV (settings cache) | `learn-mcp-step-20-cache` |
| Neon | `stockroom-shared-3` and `stockroom-enterprise-3`, branch `step-20` (`step-20-dev` for `npm run dev`) |
| Hyperdrive | `learn-mcp-step-20`, `learn-mcp-step-20-enterprise` |
| Queues | `learn-mcp-step-20-{order-imports,events}` and their `-dlq` |
| Workflow, Durable Objects | `learn-mcp-step-20-sales-report`; `UserState`, `EventHub`, `CompanyUsage` (step 20) of this Worker (created by the first deploy) |
| Metrics dataset | `learn_mcp_step_20_tool_calls` (created by the first write) |
| Secrets | `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`, set on this Worker |

All names and IDs live in [`environments.ts`](environments.ts); `test/environments.test.ts` checks them. The Hyperdrive configs use `sslmode verify-full` with Neon's CA (`3a148502-…`) and **caching off**, and log in as `mcp_connector`, with a different password on each branch.

## Versioning and the changelog

- The server's version is in `src/server.ts` (`0.19.0`). Clients see it with the server's name, which is the Worker's name.
- Bump it for every release: **patch** for a fix, **minor** for a new tool or field, **major** for anything that breaks a client (a renamed field, a removed tool, a changed input).
- Add a dated entry at the top of [CHANGELOG.md](CHANGELOG.md): what changed for users, any migration, and anything clients must do (reconnect, new scope).
- A breaking change ships in two releases. First add the new field and keep the old one, and say in the changelog when the old one goes. Remove it in a later release.

## Expand, deploy, contract (migrations)

A rollback changes **code only**. D1, Neon, KV and queued messages stay as the newer version left them. Every migration must therefore work with the version before it:

1. **Expand:** add tables, columns (nullable or with a default) and indexes. Never rename or drop in the same release. Apply to the dev branches, then to production's (`npm run db:migrate:dev`, then `npm run db:migrate:step`, which apply to both Neon projects), and `npm run auth:migrate:remote` for D1 (`auth:migrate:local` first).
2. **Deploy** the code that uses the new columns.
3. **Contract:** in a later release, once no running version needs the old shape, drop it.

Step 20 adds one migration, `0016_billing.sql` (plans, company plans, checkout sessions, Stripe events), expand-only: new tables, nothing renamed or dropped. All four branches have 0001 to 0016, and D1 has 0001 and 0002.

## Before the release

- [ ] The tests pass (`npm test`), with the cross-tenant suite (`test/tenancy/`), the typecheck and the architecture check.
- [ ] Version bumped and the changelog written.
- [ ] Every migration is expand-only.
- [ ] **Eval gate:** `npm run evals -- --min-pass-rate 0.9`, with `EVAL_MCP_URL` set to the deployed `/mcp` and a test user's token. A pass rate below the gate blocks the release.
- [ ] `npm run release -- status production` shows what's serving now. Write the version ID down: it's your rollback target.

## Releasing

**All at once:**

```powershell
npm run deploy
npm run smoke
```

**Gradually** (a risky change, or many users):

```powershell
npm run versions:upload                            # uploads the new version; traffic doesn't move yet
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
npx cf observability tail --worker learn-mcp-step-20
```

| Watch | Where | Roll back if |
|---|---|---|
| Smoke test | `npm run smoke` | any check fails |
| Tool errors | `tool_call` lines with `errorType` `internal` or `exception`, `tool_error` and `dashboard_panel_error` lines (each has a reference) | more than 1% of calls, or any new kind |
| Refusals | `errorType` `forbidden` / `refused` / `rate_limited` | a sudden jump for one tool (a scope or role mistake) |
| Queues | `unknown_queue`, `import_dead_letter`, events `abandoned` | any `unknown_queue` (a queue wired to the wrong Worker) |
| Latency | tool-call `ms`, the `execute_tool` and `db.transaction` spans; metrics SQL in OBSERVABILITY.md | p95 more than about double the last release's (`show_dashboard` runs one transaction per panel, so expect it to be the slowest read) |
| Clients | one ★ row from TEST-PLAN.md in Claude and in ChatGPT | a tool missing or a widget blank |

## Rolling back

```powershell
npm run release -- rollback production         # dry run: shows which version it would go back to
npm run release -- rollback production --yes   # all traffic to that version, in seconds
npm run smoke
```

- With no `--to`, it goes back to the last version that served all traffic before the current one. To pick one yourself, pass `--to <version id>` (`npm run release -- status production` lists them).
- **It changes code only.** If a migration was expand-only, the old code still works. If a migration broke the old code, roll forward with a fix instead.
- **Secrets aren't rolled back.** If a secret changed since the target version, Cloudflare refuses the rollback.
- Write in CHANGELOG.md what was rolled back and why.

## Secrets

- The Worker holds its own `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`, sent with the first deploy (`--secrets-file`) or set with `npx cf workers secrets update <NAME> --worker learn-mcp-step-20`, run in your own terminal so the value never enters a chat.
- Step 20: the four optional Stripe values (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`), test mode only, set the same way. Without them billing answers "isn't configured" and the limits still apply ([BILLING.md](BILLING.md#turning-billing-on)). They are not declared in `cloudflare.config.ts`, so a deploy never needs them.
- Rotating `BETTER_AUTH_SECRET` signs everyone out. Rotating `CONFIRM_SECRET` only voids confirmations in flight.
