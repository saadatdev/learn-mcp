# Step 14 build notes (for the tester)

These notes describe what was built in `step-14-tasks/`: what each new file does, the security rules your tests should prove, the edge cases, and the README prompts left for you. The copied step 13 suite was kept green; this step's **new** tests, evals, CI workflow and the NOTES/TENANCY/HANDOFF write-ups are yours.

## What the build covers

README prompts **1 to 5** are built: copy and resources, the plan, the task-based `generate_sales_report`, progress, cancellation and the in-task confirmation, and the TaskStatus widget. Prompt **6** (tests, deploy, test plan) is left for you; see [Left for you](#left-for-you).

Nothing was committed, pushed or deployed. Migration `0014_report_tasks.sql` is applied to all four step-14 branches: shared and enterprise, `step-14` and `step-14-dev`. The test databases get it automatically.

## The Tasks extension in one paragraph

This step implements `io.modelcontextprotocol/tasks`, the 2026-07-28 version (SEP-2663). A tool call can return a **CreateTaskResult**: a flat object `{ resultType: "task", taskId, status, statusMessage?, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs? }`. The client then calls three methods:

- **`tasks/get`** returns a DetailedTask with `resultType: "complete"`. The status is one of:
  - `working`
  - `input_required`, with `inputRequests`
  - `completed`, with `result`
  - `failed`, with `error`
  - `cancelled`
- **`tasks/update { taskId, inputResponses }`** answers an input request. It returns an empty ack.
- **`tasks/cancel { taskId }`** asks for cancellation. It returns an empty ack, and the cancellation is eventually consistent.

There is no `tasks/list` and no `tasks/result`. The [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) lists **no Tasks support in Claude or ChatGPT** yet, so in those clients the fallback is the TaskStatus widget plus the step 13 tools.

## New and changed files

| File | What it does |
| --- | --- |
| `db/migrations/0014_report_tasks.sql` | Adds three columns to `reports`: `period_start` and `period_end` (dates, end exclusive) and `task` (boolean, default false). Adds a check: both period dates null or both set, each the 1st of a month, at most 36 months, start year = `year`. Adds the stage `confirming`. No new grants: the connector cannot UPDATE `period_*` or `task`. |
| `src/contracts/sales-report.ts` (new) | Pure Zod schemas, with no Worker imports: `STAGES`, `statusOutput` (get_report_status's output, moved here from `src/tools/sales-reports.ts`), and `generateOutput`. Both the server and the widget use them. |
| `src/reports/params.ts` | Period helpers: `MAX_PERIOD_MONTHS = 36`, `CONFIRM_ABOVE_MONTHS = 12`, `CONFIRM_EVENT`, `CONFIRM_TIMEOUT = "1 day"` and `CONFIRM_INPUT_KEY = "confirm_period"`, plus `periodSchema`, `monthsIn`, `addMonths`, `periodFromMonths`, `periodOf` and `confirmationSchema`. Workflow params gain optional `period` and `confirm`. |
| `src/reports/sql.ts` | `REPORT_COLUMNS` (adds `task`, `period_from`, `period_to` and `updated_at`), `INSERT_PERIOD_REPORT_SQL` and `TASK_FOR_CALLER_SQL`. |
| `src/reports/runs.ts` | `findTask` (see the rules below), `startPeriodRun` (the row first, then the Workflow; if the Workflow can't start, the row is marked failed) and `sendConfirmation`. Still the only file that touches `env.SALES_REPORTS`, `.sendEvent(` and `.terminate(`. |
| `src/reports/steps.ts`, `workflow.ts` | New steps `ask-confirmation`, `wait-for-confirmation` (`step.waitForEvent`, 1 day), `check-confirmation` and `confirmation-timed-out`. The page reads and `computeReport` now work over a period, not only a calendar year. |
| `src/reports/aggregate.ts` | The months are keyed `YYYY-MM` (they were `MM`) so a period can cross years. One existing test expectation was updated for this. |
| `src/tasks/protocol.ts` (new) | The extension's types and constants (`POLL_INTERVAL_MS = 3000`, `TASK_TTL_MS = null`), the params schemas, `taskNotFound()` (-32602), and the capability checks `clientSupportsTasks`, `clientSupportsFormElicitation` and `requireTasksCapability` (-32021). |
| `src/tasks/report-tasks.ts` (new) | `taskFromReport` (maps a report stage to a task status), `createTaskResult`, `confirmationRequest` (the elicitation form), and `registerReportTasks`, which adds the `tasks/get`, `tasks/update` and `tasks/cancel` handlers and declares the extension. |
| `src/tools/generate-sales-report.ts` (new) | The `generate_sales_report` tool (below). |
| `src/tools/sales-reports.ts` | Exports `statusOf`, `statusText` and `periodLabel` for the task code, shows the period, and knows the `confirming` stage. The four step 13 tools are unchanged. |
| `widgets/task-status.tsx` (new) | The TaskStatus widget (below), registered in `scripts/build-widgets.ts` and `src/ui/widgets.ts`. |
| `src/server.ts` | Registers `generate_sales_report` and `registerReportTasks`. |

### The stage to task-status mapping (`taskFromReport`)

| Report stage (Neon) | Task status | What it carries |
| --- | --- | --- |
| `starting`, `reading` | `working` | A progress `statusMessage` (pages and orders read so far) |
| `confirming` | `input_required` | `inputRequests.confirm_period`, a form-mode `elicitation/create` with one required boolean, `confirm` |
| `awaiting_approval`, `published` | `completed` | `result`: text plus `structuredContent`, the same view `get_report_status` returns |
| `refused`, `expired` | `completed` | `result` with `isError: true`. This is a tool-level outcome, not a protocol error, as the extension requires. |
| `cancelled` | `cancelled` | A `statusMessage` with the reason |
| `failed`, or a Workflow run that **errored or was terminated** while its row isn't final | `failed` | `error`: JSON-RPC InternalError with the reason |

### `generate_sales_report`

- **Inputs:**
  - `from`, `to`: `YYYY-MM`, required.
  - `confirmLongPeriod`: boolean, optional.
- **Validation:**
  - `from` must be in 2000 or later.
  - `to` must not be before `from`, and must not be after the current UTC month.
  - The period is at most 36 months.
- **Role check:** the caller's role is re-checked in D1 before anything is written. Members and admins may start a report.
- **When the request declared the Tasks extension** (`_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]`):
  - It returns a CreateTaskResult at once. `taskId` is the report ID, which is also the Workflow instance ID.
  - The row (`task = true`) is written **before** the handle is returned.
- **Otherwise:** it returns an ordinary result whose `structuredContent` is `generateOutput` (`reportId`, `from`, `to`, `months`, `stage`, `nextStep`). The row has `task = false`.
- **More than 12 months:**
  - If the client declared Tasks **and** form elicitation, the run starts with `confirm: true`. The task goes `input_required` and waits for `tasks/update`.
  - Any other client gets the **two-call fallback**: an `isError` result asking the model to check with the user and call again with `confirmLongPeriod: true`. Nothing is started.
- **No `outputSchema`, on purpose.** McpServer rejects a result without `structuredContent` when an output schema is declared, and a task handle has none. For this reason the tool isn't in `EXPECTED_ANNOTATIONS` in `test/tool-list.test.ts`, whose test requires an output schema.
- **Annotations:** `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`.
- **Other wiring:**
  - It is rate-limited through `limitWrites`, like `start_sales_report`.
  - `_meta.ui` points at the `task-status` widget.

### TaskStatus widget

- It opens with `generate_sales_report`'s ordinary result and checks it against `generateOutput`.
- It then calls `get_report_status { reportId }` through the host every 3 seconds. It stops when the report is finished, when it waits on a person (`confirming`, `awaiting_approval`), or after 10 minutes. A "Check now" button stays available.
- It shows the steps (Started, Reading orders, Ready for approval, Published), the current step in words, any reason, and then the totals and the top 5 products.
- It sends only the reportId. Each check is an ordinary `tools/call` with the user's token.

## Security rules to prove

### Who can reach a task (`findTask`, in SQL, under row-level security)

- **Company:** a task is looked up only in the caller's company. The company comes from the verified token through `forTenant`, so RLS applies, and `TASK_FOR_CALLER_SQL` also filters `org_id = $1`.
- **Only task rows:** a report started by `start_sales_report`, or by `generate_sales_report` from a client without Tasks (`task = false`), is **not a task**.
- **Malformed IDs:** a taskId that isn't a UUID is rejected before any SQL runs.
- **`tasks/get` and `tasks/cancel`:** the starter, or an **admin** of the same company. The admin check uses the role re-read from D1 for this request (`seesAllRuns`).
- **`tasks/update`:** **only the starter**. An admin can read an `input_required` task but cannot answer it.
- **Every refusal looks the same.** These all give the identical error `-32602 "Failed to retrieve task: Task not found"`:
  - another company's task
  - a colleague's task, asked for by a member
  - a non-task report
  - a malformed ID
  - an ID that doesn't exist
- **Capability first:** a request that didn't declare the extension gets `-32021` (MissingRequiredClientCapability) from all three methods, before any lookup.
- **No raw errors:** an unexpected error becomes InternalError with a reference. The raw error is logged, never returned.

### What is re-checked at run time (in the Workflow, not at request time)

- **`check-starter`** (as in step 13): the starter is still a member before anything is read.
- **`check-confirmation`** runs when the answer arrives. It checks that:
  1. The payload parses (`userId`, `requestId`, `confirmed`).
  2. `payload.userId === envelope.userId`, so the answer comes from the person who started the run.
  3. That user is **still a member** of the company (D1, at that moment). If they were removed while the task waited, the report is **cancelled** with the reason "removed from the company while it waited for their confirmation".
  4. `confirmed` is true. Otherwise the report is cancelled with a reason.

  Only then does `confirming` move on to `reading`.
- **`confirmation-timed-out`** (after 1 day): the report is marked `expired`, or `cancelled` if the starter has been removed meanwhile.
- **Publishing:** the approver and the starter are re-checked as in step 13.

## Edge cases worth a test

- **`awaiting_approval` counts as a completed task.** `tasks/cancel` on it is a no-op ack, because a terminal task never changes. `cancel_sales_report` can still stop it.
- **`tasks/cancel` on a final report** (published, refused, expired, cancelled, failed) is also an ack that changes nothing.
- **`tasks/cancel` on `starting`, `reading` or `confirming`** marks the row `cancelled` and then terminates the Workflow instance (`cancelRun`, the same path as `cancel_sales_report`).
- **`tasks/update` that doesn't apply** is ignored with an ack: the report isn't `confirming`, or `confirm_period` is missing or an unknown key.
- **A malformed `confirm_period` value** (not `{ action, content? }`) gets `-32602`.
- **Declining cancels the report.** `action: "decline"` or `"cancel"`, or `confirm: false`, are final answers.
- **Delivery failures are only logged.** If `sendConfirmation` can't reach the instance, `tasks/update` still acks and logs `delivered: false`.
- **The SDK adds `content: []`** to the task handle on the wire (`normalizeContentlessToolResult`). Expect it to be there.
- **`tasks/*` are not rate-limited.** Only `generate_sales_report` is (`limitWrites`).
- **A run that errored or was terminated outside our code** shows as a `failed` task even while its row is still `reading`, so a client never polls for ever.
- **The step 13 tools still work.** `get_report_status` reads `generate_sales_report` reports too, task or not, and shows `from` and `to`.

## Existing tests changed (only where the new code changed what they expect)

- `test/report-aggregate.test.ts`: the `page.months` keys are now `YYYY-MM`.
- `test/tool-list.test.ts`: `generate_sales_report` is added to the exact names list. It is not in `EXPECTED_ANNOTATIONS`, because it has no output schema.
- `test/widgets.test.ts`: `TOOL_FOR` gains `"task-status": "generate_sales_report"`. The step 9 rule that each widget tool's description points to the others stays on the three step 9 screens.
- `test/widget-pages.test.ts`: the build now makes four widgets.
- `test/rate-limit.test.ts`: `generate_sales_report` is added to the list of write tools that the rate limit must refuse. Nothing is started.
- `test/sales-reports.test.ts`: the empty-year summary now includes `from: "2020-01"` and `to: "2020-12"`.

After these changes, `npm run typecheck` passes and `npm test` passes: 48 files and 930 tests, in about 5 minutes against test pair B.

## Left for you

From README prompt 6, and the checklist's tenant and run-time items:

1. Tests for `generate_sales_report` itself. Suggested cases:
   - its validation (`to` before `from`, a future `to`, more than 36 months, `from` before 2000)
   - a removed caller is refused
   - the task handle vs the plain result, depending on the declared capability
   - the two-call fallback above 12 months
   - its annotations and widget `_meta`
2. **Tenant isolation:** a task ID from another company gets `-32602` from `tasks/get`, `tasks/cancel` and `tasks/update`. Test the shared tier and the enterprise tier.
3. A member can't get or cancel a colleague's task, an admin can, and only the starter can `tasks/update`.
4. `-32021` without the capability, for all three methods.
5. **Cancelling a task terminates its Workflow run.** Use `introspectWorkflow(env.SALES_REPORTS)`, as `test/sales-reports.test.ts` does.
6. **Authority at run time:** remove the user while the task waits in `input_required`. The answer, or the timeout, must cancel the task with the reason, not continue.
7. Tests for `taskFromReport` across every stage, including an errored or terminated run.
8. The CI workflow. Then the deploy (by the learner), the per-client test plan, and the `NOTES.md`, `TENANCY.md` and HANDOFF entries.

### How to send a Tasks request in a test

`test/mcp.ts` sends `ERAS[1].meta`, which declares no capabilities. For a Tasks client, send the same envelope with:

```ts
"io.modelcontextprotocol/clientCapabilities": {
  extensions: { "io.modelcontextprotocol/tasks": {} },
  elicitation: { form: {} }, // only if the test needs the in-task confirmation
}
```

Then call `tools/call` (`generate_sales_report`), `tasks/get`, `tasks/update` and `tasks/cancel` through `rpc(...)`. You may need a small helper or a widened `Era` type, because `ERAS` is `as const`.

## Commands

Run these from `step-14-tasks/`. `.env.neon` points at test pair B.

```bash
npm run typecheck   # build (skills + widgets), cf workers types, tsc, tsc -p widgets
npm test            # the full suite in the Workers runtime (about 5 to 7 minutes); pretest builds first
npx vitest run test/sales-reports.test.ts   # one file
```

The Miniflare lines "Engine was never started" and "instance.not_found" in the output are noise from Workflow instances that tests never start. They are not failures.
