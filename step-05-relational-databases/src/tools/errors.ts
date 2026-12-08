// Tool errors are returned to the model as results with isError: true, never
// thrown. A thrown error reaches the model as its raw message (a Postgres
// error, a dropped connection), which it can't act on and which leaks
// internals. A returned error says what went wrong and what to do next.

export type ToolError = { isError: true; content: Array<{ type: "text"; text: string }> };

/** A recoverable error result with one plain-English message for the model. */
export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Wrap a tool handler so an unexpected failure (the database unreachable, a
 * timeout, a bug) becomes a clear error result. The full error goes to the
 * Worker's logs with a short reference; the model gets the reference and what
 * to do next, never the raw error (which could name tables, columns or hosts).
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
      console.error(
        JSON.stringify({
          event: "tool_error",
          tool,
          reference,
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error),
        }),
      );
      return toolError(`The ${tool} call failed on the server (error reference ${reference}). ${nextStep}`);
    }
  };
}
