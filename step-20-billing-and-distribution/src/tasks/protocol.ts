import { CLIENT_CAPABILITIES_META_KEY, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";

// The MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663), as this
// server speaks it: the wire shapes of the extension's 2026-07-28 schema
// (https://github.com/modelcontextprotocol/ext-tasks, schema/2026-07-28), and
// the two checks every task request needs. No business logic here: what a task
// IS on this server (a sales-report Workflow run) is in report-tasks.ts.
//
// The lifecycle, in one picture:
//
//   tools/call generate_sales_report ──► { resultType: "task", taskId, status: "working", ... }
//   tasks/get    { taskId }              ──► the task now: working, input_required (with
//                                            inputRequests), completed (with result),
//                                            failed (with error) or cancelled
//   tasks/update { taskId, inputResponses } ──► {} (answers an input_required task)
//   tasks/cancel { taskId }              ──► {} (cooperative: the status follows later)
//
// The server is stateless, so it keeps no task in memory: every answer is read
// from the report row in Neon and the Workflow instance behind it, and any copy
// of the Worker gives the same answer.

/** The extension's identifier, in capabilities and in the client's per-request envelope. */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

/** How often a client should poll tasks/get (the extension's pollIntervalMs). A report step takes a second or two. */
export const POLL_INTERVAL_MS = 3_000;

/**
 * How long a task is kept (ttlMs). null: unlimited. The task is the report's
 * row in Neon, which this server never deletes, so tasks/get keeps answering
 * for it; the Workflow's own run history may be purged sooner, and that is
 * fine because the row, not the run, is the source of truth.
 */
export const TASK_TTL_MS = null;

export const TASK_STATUSES = ["working", "input_required", "completed", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** The fields every task carries (the extension's Task). */
export type Task = {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. */
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
};

/** One request the server needs the client to answer (here only elicitation/create, form mode). */
export type ElicitationInputRequest = {
  method: "elicitation/create";
  params: {
    mode: "form";
    message: string;
    requestedSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  };
};

/** A task with its status-specific fields (the extension's DetailedTask), as tasks/get returns it. */
export type DetailedTask =
  | (Task & { status: "working" })
  | (Task & { status: "input_required"; inputRequests: Record<string, ElicitationInputRequest> })
  | (Task & { status: "completed"; result: Record<string, unknown> })
  | (Task & { status: "failed"; error: { code: number; message: string; data?: unknown } })
  | (Task & { status: "cancelled" });

/**
 * The handle tools/call returns instead of its normal result (CreateTaskResult):
 * flat, the Task's fields plus resultType "task". The SDK passes a tools/call
 * resultType other than "complete" through to the wire as it is.
 */
export type CreateTaskResult = Task & { resultType: "task" };

// ---------------------------------------------------------------- requests

/** tasks/get and tasks/cancel: just the task ID. Kept short: a real ID is a UUID. */
export const taskIdParams = z.object({ taskId: z.string().min(1).max(100) });

/**
 * tasks/update: the task ID and the answers, keyed by the inputRequests keys
 * the server sent. @modelcontextprotocol/server lifts `params.inputResponses`
 * onto `ctx.mcpReq.inputResponses` (and `droppedInputResponseKeys`) before
 * validating `params`, so `inputResponses` stays optional on `params`.
 */
export const updateTaskParams = z.object({
  taskId: z.string().min(1).max(100),
  // The values come from the client: untrusted, checked by whoever reads them.
  inputResponses: z.record(z.string().max(100), z.unknown()).optional(),
});

/** The client's answer to an elicitation (the MCP ElicitResult): untrusted, so checked strictly. */
export const elicitResultSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

// ---------------------------------------------------------------- errors

/**
 * The error for a task that doesn't exist OR isn't the caller's: the same
 * words and code either way (-32602, as the extension requires for tasks/get),
 * so a task ID of another company, or of a colleague, can't be told from a
 * made-up one.
 */
export function taskNotFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

// ---------------------------------------------------------------- what the client declared

/**
 * The client capabilities THIS request declared. In protocol 2026-07-28 there
 * is no session: each request carries its own capabilities in its _meta
 * envelope, and the SDK lifts them into ctx.mcpReq.envelope. Read loosely and
 * defensively: anything missing or malformed counts as "not declared".
 */
type EnvelopeCarrier = { mcpReq: { envelope?: unknown } };

function declaredCapabilities(ctx: EnvelopeCarrier): Record<string, unknown> {
  const envelope = ctx.mcpReq.envelope;
  if (typeof envelope !== "object" || envelope === null) return {};
  const capabilities = (envelope as Record<string, unknown>)[CLIENT_CAPABILITIES_META_KEY];
  return typeof capabilities === "object" && capabilities !== null ? (capabilities as Record<string, unknown>) : {};
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Did this request declare the Tasks extension? A task handle may only ever go to a client that did. */
export function clientSupportsTasks(ctx: EnvelopeCarrier): boolean {
  const extensions = declaredCapabilities(ctx).extensions;
  return isObject(extensions) && isObject(extensions[TASKS_EXTENSION_ID]);
}

/**
 * Did this request declare form elicitation? An input request may only ask the
 * client for something it said it can do. `elicitation: {}` (no modes listed)
 * means form, as the spec keeps it for older clients.
 */
export function clientSupportsFormElicitation(ctx: EnvelopeCarrier): boolean {
  const elicitation = declaredCapabilities(ctx).elicitation;
  if (!isObject(elicitation)) return false;
  return Object.keys(elicitation).length === 0 || isObject(elicitation.form);
}

/**
 * Step 20: did this request declare URL-mode elicitation (elicitation.url)?
 * Unlike form mode, an empty elicitation object does NOT include it: a client
 * must say it can open a URL for the user.
 */
export function clientSupportsUrlElicitation(ctx: EnvelopeCarrier): boolean {
  const elicitation = declaredCapabilities(ctx).elicitation;
  return isObject(elicitation) && isObject(elicitation.url);
}

/**
 * tasks/get, tasks/update and tasks/cancel MUST be refused with -32021 when the
 * request didn't declare the extension, before anything else is looked at.
 */
export function requireTasksCapability(ctx: EnvelopeCarrier): void {
  if (!clientSupportsTasks(ctx)) {
    throw new MissingRequiredClientCapabilityError(
      { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
      "Missing required client capability: declare the io.modelcontextprotocol/tasks extension to use tasks/get, tasks/update or tasks/cancel.",
    );
  }
}
