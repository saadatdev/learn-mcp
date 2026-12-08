// Tool errors are returned to the model as results with isError: true, never
// thrown. A thrown error reaches the model as its raw message (a JSON parse
// error, a KV failure), which it can't act on and which leaks internals. A
// returned error says what went wrong and what to do next.

export type ToolError = { isError: true; content: Array<{ type: "text"; text: string }> };

/** A recoverable error result with one plain-English message for the model. */
export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

/** True for Cloudflare's "KV ... limit exceeded for the day" errors on the free plan. */
function isDailyLimitError(error: unknown): boolean {
  return error instanceof Error && /limit exceeded/i.test(error.message);
}

/**
 * Wrap a tool handler so an unexpected failure (KV down, a daily limit, a
 * bug) becomes a clear error result. The full error goes to the Worker's logs
 * with a short reference; the model gets the reference and what to do next.
 *
 * `nextStep` is per tool, because the safe next step differs: reading again
 * is always safe, but retrying create_note could save the same note twice.
 */
export function withStoreErrors<Args extends unknown[], Result>(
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

      if (isDailyLimitError(error)) {
        return toolError(
          "The notes store has reached Cloudflare's daily usage limit, so this can't be done right now. " +
            "The limit resets at 00:00 UTC; tell the user to try again after that.",
        );
      }
      return toolError(`The notes store couldn't complete this ${tool} call (error reference ${reference}). ${nextStep}`);
    }
  };
}
