import { log } from "../observability/log";
import { recordCaughtError } from "../observability/trace";

// Tool errors are returned to the model as results with isError: true, never
// thrown. A thrown error reaches the model as its raw message (a Postgres
// error, a dropped connection), which it can't act on and which leaks
// internals. A returned error says what went wrong and what to do next.

export type ToolError = {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
  /** Step 16: machine-readable markers (a confirmation token, a rate limit) for the client and the audit log. */
  _meta?: Record<string, unknown>;
};

/**
 * Step 17: what kind of failure a tool error is, for the tool-call log and the
 * metrics (src/security/guard.ts), never for the client:
 *   refused    the tool explained why it can't do this (bad input, not found,
 *              nothing to change): the model can act on the message
 *   forbidden  the caller's role doesn't allow it (src/tools/admin-only.ts)
 *   internal   the server failed (withToolErrors below): the database, a
 *              timeout, a bug; the details are in the tool_error log line
 * Rate limits and confirmations are told apart by their _meta instead.
 */
export type ToolErrorType = "refused" | "forbidden" | "internal";

/**
 * Where a result keeps its ToolErrorType. A symbol, and not enumerable, so it
 * never reaches JSON (the client never sees it) or a test's toEqual.
 */
export const ERROR_TYPE: unique symbol = Symbol.for("missionhours.errorType");

/** Mark a tool error with its type (see ToolErrorType). */
export function withErrorType<T extends object>(result: T, type: ToolErrorType): T {
  Object.defineProperty(result, ERROR_TYPE, { value: type, enumerable: false });
  return result;
}

/** The type a tool error was marked with, if any. */
export function errorTypeOf(result: unknown): ToolErrorType | undefined {
  return typeof result === "object" && result !== null ? ((result as { [ERROR_TYPE]?: ToolErrorType })[ERROR_TYPE] ?? undefined) : undefined;
}

/** A recoverable error result with one plain-English message for the model. */
export function toolError(text: string, type: ToolErrorType = "refused"): ToolError {
  return withErrorType({ isError: true as const, content: [{ type: "text" as const, text }] }, type);
}

/** SQLSTATE codes are five digits or capital letters, e.g. 23505 or 42501. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * What may be logged about an error. A Postgres error's message and its
 * `detail` can quote row values ("Key (email)=(ali@...) already exists"), and
 * logs are read by more people than the database is, so for those only the
 * SQLSTATE code and the names of the constraint and table are kept. Other
 * errors (our own bugs, timeouts) keep their message and stack.
 */
export function loggableError(error: unknown): Record<string, string | undefined> | string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && SQLSTATE.test(error.code)) {
    const { code, constraint, table } = error as { code: string; constraint?: unknown; table?: unknown };
    return {
      kind: "postgres",
      code,
      constraint: typeof constraint === "string" ? constraint : undefined,
      table: typeof table === "string" ? table : undefined,
    };
  }
  return error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error);
}

/**
 * Wrap a tool handler so an unexpected failure (the database unreachable, a
 * timeout, a bug) becomes a clear error result. The error goes to the Worker's
 * logs with a short reference (see loggableError for what is kept); the model
 * gets the reference and what to do next, never the raw error (which could
 * name tables, columns or hosts, or quote rows).
 *
 * `nextStep` is per tool, because the safe next step can differ by tool.
 */
export function withToolErrors<Args extends unknown[], Result>(
  tool: string,
  nextStep: string,
  handler: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | ToolError> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      const reference = crypto.randomUUID().slice(0, 8);
      log.error({ event: "tool_error", tool, reference, error: loggableError(error) });
      // Step 17: the result hides the failure from the model, so put it on the trace.
      recordCaughtError(error, { "missionhours.error_reference": reference });
      return toolError(`The ${tool} call failed on the server (error reference ${reference}). ${nextStep}`, "internal");
    }
  };
}
