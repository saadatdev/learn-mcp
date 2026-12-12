# Step 14 Bugs Found by Tester

Testing stopped here per instructions (`BUGS.md` written, no changes made to `src/`, `scripts/`, `migrations/`, or config).

## Bug 1: `tasks/update` always fails with `-32602` because `@modelcontextprotocol/server` strips `params.inputResponses` before schema validation

### Failing tests (`test/report-tasks.test.ts`, 5 failed / 14 passed)

Command: `npx vitest run test/report-tasks.test.ts` (against test pair B).

1. `MCP Tasks lifecycle: working, input_required, update, completed, decline, timeout, enterprise > pauses a >12 month task in input_required, continues on tasks/update accept, and builds all 18 months` (`test/report-tasks.test.ts:399`)
2. `MCP Tasks lifecycle: working, input_required, update, completed, decline, timeout, enterprise > cancels the task without reading any orders when the user declines in tasks/update` (`test/report-tasks.test.ts:438`)
3. `cancellation and capability enforcement > refuses tasks/get, tasks/update, and tasks/cancel with -32021 when the client did not declare Tasks` (`test/report-tasks.test.ts:552`)
4. `task isolation: across users in the same company and across companies > a member cannot get, update, or cancel a colleague's task; an admin can get and cancel, but CANNOT tasks/update` (`test/report-tasks.test.ts:683`)
5. `task isolation: across users in the same company and across companies > another company (shared or enterprise) gets -32602 Task not found from tasks/get, tasks/update, and tasks/cancel` (`test/report-tasks.test.ts:722`)

*(All 14 other tests in `test/report-tasks.test.ts`, all 14 tests in `test/task-mapping.test.ts`, all 96 tests in `test/sales-sql.test.ts`, and all tests in `test/query-check.test.ts` passed.)*

### What fails

Every `tasks/update` JSON-RPC call over `/mcp` — regardless of whether the request is valid (`accept` / `decline` / unknown key), missing the Tasks client capability (should return `-32021`), or sent by another user or company (should return `-32602 "Failed to retrieve task: Task not found"`) — fails before the `tasks/update` handler ever executes with:

```json
{
  "code": -32602,
  "message": "Invalid params for tasks/update: inputResponses: Invalid input: expected record, received undefined"
}
```

### Suspected files & lines

- **`src/tasks/protocol.ts:84-88`** (`updateTaskParams`):
  ```ts
  export const updateTaskParams = z.object({
    taskId: z.string().min(1).max(100),
    inputResponses: z.record(z.string().max(100), z.unknown()),
  });
  ```
- **`src/tasks/report-tasks.ts:188-203`** (`server.setRequestHandler("tasks/update", { params: updateTaskParams }, ...)`):
  reads `params.inputResponses[CONFIRM_INPUT_KEY]` instead of the lifted request context.

### Root cause in `@modelcontextprotocol/server@2.4.0`

In `node_modules/@modelcontextprotocol/server/dist/src-DdvbAHrR.mjs:6089-6137`, `liftWireOnlyMaterial()` treats `"inputResponses"` and `"requestState"` as reserved wire-only keys on **every** client-initiated request:

```js
const RETRY_PARAMS_KEYS = ["inputResponses", "requestState"];
// ...
for (const key of retryKeys) {
  if (key === "inputResponses") lifted.inputResponses = nextParams[key];
  if (key === "requestState") lifted.requestState = nextParams[key];
  delete nextParams[key];
}
```

It deletes `params.inputResponses` **before** validating `params` against `updateTaskParams`, and passes the partitioned entries on `ctx.mcpReq.inputResponses` (plain-object values) and `ctx.mcpReq.droppedInputResponseKeys` (non-plain-object or `{ method, result }`-wrapped values, see `partitionInputResponses()` at lines `6520-6529` and `6973-6991`).

### Suggested fix for the builder

1. In `src/tasks/protocol.ts:84-88`, remove the required `inputResponses` field from `updateTaskParams` (use `taskIdParams`, or make `inputResponses` optional if unit callers pass it on `params`), since the SDK strips `params.inputResponses` before schema validation.
2. In `src/tasks/report-tasks.ts:188-203`, read the lifted responses from `ctx.mcpReq.inputResponses` (falling back to `params.inputResponses` only if present):
   - If `ctx.mcpReq.inputResponses === undefined && ctx.mcpReq.droppedInputResponseKeys === undefined`, reject with `-32602` if `inputResponses` was omitted entirely (optional, check spec).
   - If `ctx.mcpReq.droppedInputResponseKeys?.includes(CONFIRM_INPUT_KEY)` (e.g. client sent `{ confirm_period: "yes" }`), throw `ProtocolError(ProtocolErrorCode.InvalidParams, ...)` so malformed values still return `-32602` instead of being silently ignored as `undefined`.
   - Otherwise validate `ctx.mcpReq.inputResponses?.[CONFIRM_INPUT_KEY]` with `elicitResultSchema` as today.
3. Also note for the builder: under MCP 2026-07-28 (`MCP_NAME_HEADER_SOURCE`), `tasks/get`, `tasks/update`, and `tasks/cancel` require the `Mcp-Name: <taskId>` HTTP header (our test helpers in `test/report-tasks.test.ts` now send it).

Once fixed, re-run `npx vitest run test/report-tasks.test.ts` (all 19 should pass), then resume the tester for the planted-bug checks, CI workflow, `TENANCY.md`, `NOTES.md`, `HANDOFF.md`, and the full `npm test` run.

### Fixed

Fixed by the tester with explicit permission (only these two `src/` files changed; all security checks unchanged):

- **`src/tasks/protocol.ts` (`updateTaskParams`):** made `inputResponses` optional on `params` because `@modelcontextprotocol/server`'s `liftWireOnlyMaterial()` strips it from `params` before Zod validation.
- **`src/tasks/report-tasks.ts` (`tasks/update` handler):** reads answers from `ctx.mcpReq.inputResponses` (falling back to `params.inputResponses`), and checks `ctx.mcpReq.droppedInputResponseKeys` so malformed non-object/wrapped values for `confirm_period` still return `-32602 InvalidParams`. Every security check (`requireTasksCapability`, `findTask(..., { anyInCompany: false })`, `report.stage === "confirming"`, `elicitResultSchema`) remains untouched.
