Live MCP URL: https://learn-mcp-step-14.saadat-mcp.workers.dev/mcp

# Step 14 notes: long-running work with MCP Tasks

[HANDOFF.md](HANDOFF.md) has the exact PowerShell deploy and seed commands, the two client test prompts, and the screenshot checklist. [TENANCY.md](TENANCY.md) has the isolation record, including step 14's Tasks section and planted-bug checks 10–12. [BUGS.md](BUGS.md) records the SDK v2 `tasks/update` wire-lifting bug found and fixed during testing.

## Databases and resources

| What | Name / ID | Notes |
|---|---|---|
| Worker | `learn-mcp-step-14` | built with Vite (`vite.config.ts`), configured in `cloudflare.config.ts`, deployed via `cf deploy` |
| Workflow | `learn-mcp-step-14-sales-report` → class `SalesReportWorkflow`, binding `SALES_REPORTS` | `limits: { steps: 300 }`; one instance per report/task, keyed by `reportId` (= `taskId`) |
| Queues (from step 12) | `learn-mcp-step-14-order-imports` → `ORDER_IMPORTS`; `learn-mcp-step-14-order-imports-dlq` | step 14's own queue names |
| Durable Object (from step 11) | `exports.UserState` (SQLite storage) | rate limits (`WRITE_LIMIT = 20` / `60s`, covers `generate_sales_report`) and per-user state |
| D1 (sign-in, tenant registry) | `learn-mcp-step-14-auth` (`0be44fff-e89b-400d-882a-aa5e65b323d9`) → `AUTH_DB` | migrations in `migrations/`, applied via `npm run auth:migrate:remote` |
| Shared business database | Neon `stockroom-shared-2`, branches `step-14` and `step-14-dev` | all 14 migrations applied (`0014_report_tasks.sql` adds `period_start`, `period_end`, `task`, and `confirming` stage) |
| Dedicated (enterprise) database | Neon `stockroom-enterprise-2`, branches `step-14` and `step-14-dev` | all 14 migrations applied; `mcp_connector` has no `UPDATE` grant on `period_*` or `task` |
| Hyperdrive | `learn-mcp-step-14` (`fbe4dafd…`) → `HYPERDRIVE`; `learn-mcp-step-14-enterprise` (`c3645434…`) → `HYPERDRIVE_ENTERPRISE` | `mcp_connector`, `sslmode: verify-full` with Neon's CA, query caching disabled |
| KV (settings cache) | `abdf799d24e942928d8b0777d268d477` → `CACHE` | keys `org:<orgId>:settings` only |

## MCP Tasks (`io.modelcontextprotocol/tasks`, SEP-2663) & client support

Step 14 implements the **2026-07-28** MCP Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663) on top of step 13's `SalesReportWorkflow`:

- **Protocol surface (`src/tasks/protocol.ts`, `src/tasks/report-tasks.ts`):**
  - `server/discover` declares `capabilities.extensions["io.modelcontextprotocol/tasks"] = {}`.
  - When a client declares the extension in `_meta["io.modelcontextprotocol/clientCapabilities"]`, `generate_sales_report` inserts the Neon row (`task = true`) first and immediately returns a flat `CreateTaskResult` (`{ resultType: "task", taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs: null, pollIntervalMs: 3000 }`).
  - Three task methods: `tasks/get` (returns a `DetailedTask` with `resultType: "complete"`), `tasks/update` (delivers `confirm_period` elicitation answers and returns an empty ack), and `tasks/cancel` (cancels active tasks and returns an empty ack; leaves terminal tasks including `awaiting_approval` unchanged). There is no `tasks/list` or `tasks/result`.
  - Clients that did not declare the extension receive `-32021` (`MissingRequiredClientCapability`) on all three `tasks/*` methods before any database lookup.
- **Client support status:** per the [MCP Extensions Client Matrix](https://modelcontextprotocol.io/extensions/client-matrix), **neither Claude nor ChatGPT declares `io.modelcontextprotocol/tasks` yet**. Both gracefully use the built-in fallback:
  1. `generate_sales_report` returns an ordinary `generateOutput` tool result (`task = false`) linked via `_meta.ui` to the **`TaskStatus`** widget (`widgets/task-status.tsx`), which polls `get_report_status { reportId }` every 3 seconds through the host with the user's token and stops on terminal or waiting stages (with a manual "Check now" button).
  2. For periods over 12 months (`> CONFIRM_ABOVE_MONTHS`), clients without Tasks + form elicitation receive the **two-call fallback** (`isError: true` asking the model to confirm with the user and call again with `confirmLongPeriod: true`), while Tasks + form-elicitation clients pause in `input_required` and resume on `tasks/update`.
  3. All four step 13 tools (`start_sales_report`, `get_report_status`, `approve_report`, `cancel_sales_report`) continue to work on both step 13 and step 14 reports.

### Stage-to-task mapping (`taskFromReport`)

| Report stage (Neon) | Task status | Payload |
|---|---|---|
| `starting`, `reading` | `working` | `statusMessage` with pages & orders read so far |
| `confirming` | `input_required` | `inputRequests.confirm_period` (`elicitation/create`, required boolean `confirm`) |
| `awaiting_approval`, `published` | `completed` | `result`: text + `structuredContent` matching `get_report_status` |
| `refused`, `expired` | `completed` | `result` with `isError: true` (tool-level outcome, not protocol error) |
| `cancelled` | `cancelled` | `statusMessage` with reason |
| `failed`, or Workflow errored/terminated while row is non-final | `failed` | `error`: JSON-RPC `InternalError` (`-32603`) with reason |

## Bug caught & fixed during testing (`BUGS.md`)

Testing `tasks/update` end to end through `/mcp` exposed a real SDK v2 wire behavior in `@modelcontextprotocol/server@2.4.0`: `liftWireOnlyMaterial()` strips `params.inputResponses` off `params` into `ctx.mcpReq.inputResponses` (and records non-object entries in `ctx.mcpReq.droppedInputResponseKeys`) before Zod validates `params`. Updating `src/tasks/protocol.ts` and `src/tasks/report-tasks.ts` to read from `ctx.mcpReq.inputResponses` / `droppedInputResponseKeys` (preserving every security and malformed-input check) fixed `tasks/update` cleanly.

## Watching live runs

```powershell
npx cf workflows instances list --workflow-name learn-mcp-step-14-sales-report
npx cf workflows instances get <reportId> --workflow-name learn-mcp-step-14-sales-report
```

## Tenant isolation, run-time authority & tests

- **Isolation:** `findTask()` enforces UUID format, `org_id = $1` + forced RLS, and `task = true` before any `env.SALES_REPORTS` call. `tasks/get` and `tasks/cancel` allow starter or current company admin; `tasks/update` allows **only the starter**. All unauthorized/missing/malformed lookups return the identical `-32602 "Failed to retrieve task: Task not found"`.
- **Run-time authority:** `check-confirmation` (`applyConfirmation`) and `confirmation-timed-out` (`confirmationTimedOut`) re-check the starter's membership in D1 after the wait; if the starter was removed while waiting in `input_required`, the task is marked `cancelled` (`REMOVED_WHILE_WAITING`) and zero orders are read. Demoting an admin immediately revokes colleague task visibility and cancellation.
- **Planted bugs ([TENANCY.md](TENANCY.md)):**
  - Bug 10 (`tasks/update` passing `anyInCompany: true`): turned 1 test red in `test/report-tasks.test.ts` (company admin's `tasks/update` succeeded instead of `-32602`).
  - Bug 11 (`findTask` bypassing the company check): turned 1 test red in `test/report-tasks.test.ts` (Company C read Company A's task instead of `-32602`).
  - Bug 12 (skipping D1 membership re-check on Step 14 confirmation steps): turned 2 tests red in `test/report-tasks.test.ts` (removed starter's answer continued to `reading`; timeout marked `expired` instead of `cancelled`).
- **Verification:** `npm run typecheck` passed (0 errors across skills, widgets, `cf workers types`, Worker `tsc`, and `tsc -p widgets`); `npm test` passed **50 files, 966 tests** (including `test/task-mapping.test.ts` [14 tests] and `test/report-tasks.test.ts` [19 tests]).

## Deploy and what I saw

- **Deploy:** `npm run auth:migrate:remote`, `npm run build`, then `npx cf deploy --secrets-file ..\..\_command-center\step14.secrets` (outside the repo, deleted afterwards). `GET /mcp` without a token → **401**.
- **Users:** user 1 (my main account) in **Claude**, shared tier (`stockroom-shared-2`, branch `step-14`); user 2 (my second account) in **ChatGPT**, enterprise tier (new project `stockroom-enterprise-2`, branch `step-14`, `tenant:set-tier` before its seed). Both seeded with `db:seed` + `embed`.
- **Neither client supports the Tasks extension yet**, so both used the fallback path (the two-call confirmation and the TaskStatus widget), as planned in BUILD-NOTES.md.
- **18-month report, 2025-07 to 2026-12:**
  - **First call** ([claude-start.png](claude-start.png), [chatgpt-start.png](chatgpt-start.png)): `generate_sales_report` refused to start a period longer than 12 months without confirmation, and nothing was started. Claude asked me in words; ChatGPT showed Yes/No buttons.
  - **After my yes** ([claude.png](claude.png)): the second call with `confirmLongPeriod: true` started the Workflow and opened the **TaskStatus widget** in Claude: Started ✓ → Reading orders ✓ → **Ready for approval**, with **PKR 4,120,050 from 121 orders (3,998 units)** and the top products (Emulsion paint white 4L PKR 753,600, Copper wire PKR 736,000, PPR pipe PKR 566,400).
  - **Approve → published** ([chatgpt.png](chatgpt.png)): `approve_report` sent the approval event and `get_report_status` showed **PUBLISHED** for report `31bd912e-…`, period July 2025 to December 2026.
- Claude took my approve message as the yes for the 18-month period, so it started the report, waited for approval and then approved it in one turn. ChatGPT did the confirm and the approval as separate turns.

## Reflection

- **What I learned:** Returning a task handle right away lets a long multi-month report run in a Workflow without blocking the chat, while any stateless Worker instance can answer `tasks/get`, `tasks/update` and `tasks/cancel` from the Neon row. Asking for confirmation on periods over 12 months works both inside the task (`input_required`) and through a two-call `confirmLongPeriod: true` fallback for clients like Claude and ChatGPT that do not support MCP Tasks yet.
- **What was hard, and how I got past it:** Integration testing through `/mcp` showed every `tasks/update` call failing because `@modelcontextprotocol/server` lifts `inputResponses` off `params` onto `ctx.mcpReq.inputResponses` before our handler runs (`BUGS.md`). I updated `src/tasks/protocol.ts` and `src/tasks/report-tasks.ts` to read the answers from `ctx.mcpReq.inputResponses` and `droppedInputResponseKeys` while keeping every company, starter-only and membership check intact.
- **What I will learn next on my own:** I will test the native `io.modelcontextprotocol/tasks` lifecycle and in-task `input_required` form elicitation against a live Tasks-capable MCP host as soon as client support ships.
