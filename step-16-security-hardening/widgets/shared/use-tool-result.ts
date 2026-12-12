import { useCallback, useState } from "react";
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { z } from "zod";

// The one way a widget talks to its host, shared by all three widgets. It uses
// only the standard MCP Apps API (@modelcontextprotocol/ext-apps), never
// anything Claude- or ChatGPT-specific, so the same widget works in both.
//
//   host ──ontoolresult──► widget      the result of the tool that opened it
//   widget ──callServerTool──► host ──tools/call──► our /mcp
//
// A call back goes out as a normal tools/call with the user's own token, so
// the server checks it exactly like a call the model makes: token, current
// membership and role (protectMcp), then the company's data only (forTenant).
// The widget never sends a company or user ID, and couldn't choose one.

/** What the widget knows about its tool result so far. */
export type ToolState<T> =
  | { status: "waiting" } // the tool is still running, or the host hasn't sent the result yet
  | { status: "ready"; data: T }
  | { status: "error"; message: string } // the tool returned an error, or data we can't read
  | { status: "cancelled" };

/** The shape of a tool result as the host passes it on. */
type ToolResultLike = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  // Unknown until the tool's schema has checked it.
  structuredContent?: unknown;
};

/** The text of a result: for error results it is the server's message to the user. */
export function textOf(result: ToolResultLike): string {
  return (result.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

/**
 * Check a result against the tool's own output schema (src/contracts/). An
 * error result keeps the server's wording, which already says what to do.
 */
export function readResult<S extends z.ZodType>(result: ToolResultLike, schema: S): ToolState<z.infer<S>> {
  if (result.isError) return { status: "error", message: textOf(result) || "The server reported an error." };
  const parsed = schema.safeParse(result.structuredContent);
  if (!parsed.success) {
    return {
      status: "error",
      message: "This screen received data it can't read. The text answer in the chat has the same information.",
    };
  }
  return { status: "ready", data: parsed.data };
}

/**
 * Call one of our tools from the widget, through the host. Returns the checked
 * result, or a message to show if the host refused the call or the network failed.
 */
export async function callTool<S extends z.ZodType>(
  app: App,
  name: string,
  args: Record<string, unknown>,
  schema: S,
): Promise<ToolState<z.infer<S>>> {
  try {
    return readResult(await app.callServerTool({ name, arguments: args }), schema);
  } catch (error) {
    // The host may refuse (for example if the user declines the call) or the connection may drop.
    const reason = error instanceof Error && error.message ? ` (${error.message})` : "";
    return { status: "error", message: `The request didn't go through${reason}. Try again, or ask in the chat instead.` };
  }
}

/**
 * Connect to the host, follow its theme and styles, and receive the result of
 * the tool that opened this widget, checked against `schema`.
 */
export function useToolResult<S extends z.ZodType>(name: string, schema: S) {
  const [state, setState] = useState<ToolState<z.infer<S>>>({ status: "waiting" });
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "0.9.0" },
    capabilities: {},
    // Handlers must be in place before the connection finishes, or the first result could be missed.
    onAppCreated: (created) => {
      created.ontoolresult = (result) => setState(readResult(result, schema));
      created.ontoolcancelled = () => setState({ status: "cancelled" });
    },
  });
  // The host's colours, fonts and light or dark theme (CSS variables and data-theme on <html>).
  useHostStyles(app, app?.getHostContext());

  /** The host's language, for numbers and dates; English if it doesn't say. */
  const locale = app?.getHostContext()?.locale ?? "en-US";
  const update = useCallback((next: ToolState<z.infer<S>>) => setState(next), []);
  return { app, connected: isConnected, connectError: error, state, setState: update, locale };
}
