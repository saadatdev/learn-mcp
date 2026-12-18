# Release checklist: Mission Hours (step 21)

How a change reaches the nonprofits: tested, tried on staging, watched and, if it goes wrong, rolled back in one command. Run every command from `step-21-capstone-mcp-app/`. As everywhere in this bootcamp, Claude runs the `cf` and npm commands and you approve each one; you set secrets yourself, in your own terminal.

## The two environments

| | Staging | Production |
|---|---|---|
| Worker | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| `/mcp` URL | https://learn-mcp-step-21-staging.saadat-mcp.workers.dev/mcp | https://learn-mcp-step-21.saadat-mcp.workers.dev/mcp |
| D1 (sign-in, nonprofits, roles, tenant registry) | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| KV (settings cache) | `learn-mcp-step-21-staging-cache` | `learn-mcp-step-21-cache` |
| Neon (`stockroom-shared-3`, schema `missionhours`) | branch `step-21-dev` (also `npm run dev`) | branch `step-21` |
| Hyperdrive (verify-full, Neon's CA, caching off) | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| Metrics dataset | `learn_mcp_step_21_staging_tool_calls` | `learn_mcp_step_21_tool_calls` |
| Secrets | `BETTER_AUTH_SECRET`, `CONFIRM_SECRET` on this Worker | `BETTER_AUTH_SECRET`, `CONFIRM_SECRET` on this Worker (different values) |

All names and IDs live in [`environments.ts`](environments.ts); `test/environments.test.ts` proves the two share nothing. Each Hyperdrive config logs in as `mcp_connector` with that branch's own password. There are no queues, Durable Objects or Workflows to create.

## First deploy of each environment (by hand, once)

1. D1: `npm run auth:migrate:local`, then `npm run auth:migrate:staging` and `npm run auth:migrate:production`.
2. Neon: `npm run db:migrate:dev -- --dry-run`, then `npm run db:migrate:dev`; the same with `db:migrate:step`. Then `npm run db:connector -- dev` and `-- step` if the connector passwords were never set.
3. Deploy: `npm run deploy:staging` (and later `npm run deploy:production`).
4. Secrets: run `npx cf workers secrets update BETTER_AUTH_SECRET --worker learn-mcp-step-21-staging` and the same for `CONFIRM_SECRET`, in your own terminal, pasting a newly generated value at the prompt. Repeat for `learn-mcp-step-21` with **different** values.
5. Sign in once from Claude to each server, then load sample data: `npm run db:seed -- staging --email <you> --org harbor` (and `--org riverside`), or `-- step` for production.
6. `npm run smoke -- staging` (and `production`).

After this, CI can deploy (`.github/workflows/step-21-tests.yml`): versions keep the Worker's secrets.

## Versioning and the changelog

- The version is in `src/server.ts` (`0.21.0`). Clients see it with the server's name (the Worker's name).
- **Patch** for a fix, **minor** for a new tool, field, prompt or screen, **major** for anything that breaks a client (a renamed field, a removed tool, a changed input).
- Add a dated entry at the top of [CHANGELOG.md](CHANGELOG.md): what changed for staff, any migration, anything they must do (reconnect for a new scope).

## Expand, deploy, contract (migrations)

A rollback changes **code only**. D1, Neon and KV stay as the newer version left them, so every migration must work with the version before it:

1. **Expand:** add tables, columns (nullable or with a default) and indexes; never rename or drop in the same release. Apply to `step-21-dev` first (`npm run db:migrate:dev`), check staging, then `step-21` (`npm run db:migrate:step`). D1: `auth:migrate:local`, then `auth:migrate:staging`, then `auth:migrate:production`.
2. **Deploy** the code that uses the new shape.
3. **Contract:** in a later release, once no running version needs the old shape, drop it.

Never edit an applied migration: the runner checks each file's checksum and stops if one changed.

## Before the release

- [ ] `npm run typecheck`, `npm run check:architecture` and `npm test` pass.
- [ ] Version bumped and the changelog written.
- [ ] Every migration is expand-only, and applied to `step-21-dev` first.
- [ ] Deployed to **staging** (`npm run deploy:staging`) and `npm run smoke -- staging` passes.
- [ ] **Eval gate** on staging: `npm run evals -- --min-pass-rate 0.9` with `EVAL_MCP_URL` set to staging's `/mcp` and a test user's token. Below the gate blocks the release.
- [ ] One ★ check in Claude and ChatGPT on staging: "What's on my plate today?" shows the brief screen.
- [ ] `npm run release -- status production` shows what's serving now. Write the version ID down: it's your rollback target.

## Releasing to production

**All at once:**

```powershell
npm run deploy:production
npm run smoke -- production
```

**Gradually** (a risky change):

```powershell
npm run versions:upload:production                                                # uploads; traffic doesn't move yet
npm run release -- status production                                              # note the new version's ID
npm run release -- split production --new <new version id> --percent 10           # dry run: read the plan
npm run release -- split production --new <new version id> --percent 10 --yes     # 10% new, 90% old
# watch for at least 30 minutes (below), then:
npm run release -- promote production --to <new version id> --yes                 # 100% new
```

## What to watch after each release (the first hour)

Logs, traces and metrics are explained in [OBSERVABILITY.md](OBSERVABILITY.md). To watch live: `npx cf observability tail --worker learn-mcp-step-21`.

| Watch | Where | Roll back if |
|---|---|---|
| Smoke test | `npm run smoke -- production` | any check fails |
| Tool errors | `audit` lines with `errorType` `internal` or `exception`, and `tool_error` lines (each has a reference) | more than 1% of calls, or any new kind |
| Refusals | `errorType` `forbidden` / `refused` | a jump for one tool (a scope or role mistake) |
| Database | `db_connection_error` lines | any, for more than a minute |
| Latency | tool-call `ms`, the `db.transaction` spans; metrics SQL in OBSERVABILITY.md | p95 more than about double the last release's |
| Clients | the ★ check in Claude and ChatGPT | a tool missing or a screen blank |

## Rolling back

```powershell
npm run release -- rollback production         # dry run: shows which version it would go back to
npm run release -- rollback production --yes   # all traffic to that version, in seconds
npm run smoke -- production
```

- With no `--to`, it goes back to the last version that served all traffic before the current one. To pick one yourself, pass `--to <version id>` (`npm run release -- status production` lists them).
- **It changes code only.** If a migration was expand-only, the old code still works. If it broke the old code, roll forward with a fix instead.
- **Secrets aren't rolled back.** If a secret changed since the target version, Cloudflare refuses the rollback.
- Write in CHANGELOG.md what was rolled back and why, and tell Kate in one line.

## Adding a custom domain

Set `customDomain` for production in `environments.ts` (for example `mcp.<client-domain>`). The origin, and so every token's audience, moves with it: everyone reconnects once. Update the URL in NOTES.md, CLIENT.md and the connector.
