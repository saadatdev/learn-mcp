import { exports } from "cloudflare:workers";
import { connect } from "./oauth";

// Since step 4 every /mcp request needs an access token. Each test file signs
// up one user through the real OAuth flow, once, and its requests use that
// user's token unless a test passes another one.
let defaultToken: Promise<string> | undefined;
export function testToken(): Promise<string> {
  defaultToken ??= connect().then((connection) => connection.accessToken);
  return defaultToken;
}

// A tiny MCP client for the tests: it sends one tools/call to the Worker and
// reads the JSON-RPC reply. It speaks either protocol a real client might use.

export const ERAS = [
  // The 2025 protocol, which most clients send today.
  { era: "2025-11-25", headers: { "mcp-protocol-version": "2025-11-25" }, meta: undefined },
  // The 2026-07-28 protocol: version and client details travel in _meta, and
  // the method and tool name are repeated in headers.
  {
    era: "2026-07-28",
    headers: { "mcp-protocol-version": "2026-07-28" },
    meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "notes-test", version: "0.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  },
] as const;

export type Era = {
  readonly era: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly meta: Readonly<Record<string, unknown>> | undefined;
};

/** Build a 2026-07-28 Era with custom clientCapabilities (e.g. Tasks + form elicitation). */
export function eraWithCapabilities(clientCapabilities: Record<string, unknown>): Era {
  return {
    era: "2026-07-28",
    headers: { "mcp-protocol-version": "2026-07-28" },
    meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "notes-test", version: "0.0.0" },
      "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
    },
  };
}

export type ToolReply = {
  id: number;
  result?: {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    // Each test knows which tool it called, so it narrows this itself.
    structuredContent?: Record<string, unknown>;
  };
  error?: unknown;
};

/** The server may answer as plain JSON or as one Server-Sent Event; read either. */
async function readJsonRpc(response: Response): Promise<ToolReply> {
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in SSE response: ${body}`);
    return JSON.parse(data.slice("data: ".length)) as ToolReply;
  }
  return JSON.parse(body) as ToolReply;
}

/** One tool as a client sees it in tools/list. */
export type ListedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, boolean>;
};

/** Ask the server for its tool list, the way a client does when it connects. */
export async function listTools(era: Era = ERAS[1], token?: string): Promise<ListedTool[]> {
  const reply = (await send("tools/list", {}, { era, id: 1, token })) as { result?: { tools: ListedTool[] } };
  return reply.result?.tools ?? [];
}

/** The two-call confirmation token a destructive tool returned (step 16), if this reply is one. */
export function confirmationTokenOf(reply: ToolReply): string | undefined {
  const meta = (reply.result as { _meta?: Record<string, { confirmationToken?: string } | undefined> } | undefined)?._meta;
  return meta?.["missionhours/confirmation"]?.confirmationToken;
}

/**
 * Call one tool and return the JSON-RPC reply. Defaults to the 2026-07-28 protocol.
 *
 * Step 16: a destructive tool first answers "Confirmation needed" with a
 * sealed confirmationToken (the two-call fallback). Tests written before step
 * 16 are about what the tool does, not the confirmation, so by default this
 * plays the user who agrees: it repeats the call once with the token. Pass
 * `confirm: false` to get the first answer itself (the confirmation tests do).
 */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  { era = ERAS[1], id = 1, token, confirm = true }: { era?: Era; id?: number; token?: string; confirm?: boolean } = {},
): Promise<ToolReply> {
  const reply = await send("tools/call", { name, arguments: args }, { era, id, token }, name);
  const confirmationToken = confirm ? confirmationTokenOf(reply) : undefined;
  if (confirmationToken === undefined) return reply;
  return send("tools/call", { name, arguments: { ...args, confirmationToken } }, { era, id, token }, name);
}

/** A JSON-RPC reply to any method: a result, or a protocol error. */
export type RpcReply<Result = Record<string, unknown>> = {
  id: number;
  result?: Result;
  error?: { code: number; message: string; data?: unknown };
};

/**
 * Send any MCP request (resources/list, prompts/get, …) and return the reply.
 * `name` is what the 2026-07-28 protocol repeats in the Mcp-Name header: the
 * resource URI for resources/read, the prompt name for prompts/get.
 */
export async function rpc<Result = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  { era = ERAS[1], id = 1, name, token }: { era?: Era; id?: number; name?: string; token?: string } = {},
): Promise<RpcReply<Result>> {
  return (await send(method, params, { era, id, token }, name)) as unknown as RpcReply<Result>;
}

/** An MCP request as a client sends it, with its access token. */
export function mcpRequest(method: string, body: unknown, era: Era, name: string | undefined, token: string): Request {
  // The 2026-07-28 protocol repeats the method (and, for named requests, the name) in headers.
  const modernHeaders: Record<string, string> = era.meta
    ? { "mcp-method": method, ...(name ? { "mcp-name": name } : {}) }
    : {};
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // Real clients always send Host; the handler checks it to block DNS rebinding.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      ...era.headers,
      ...modernHeaders,
    },
    body: JSON.stringify(body),
  });
}

async function send(
  method: string,
  params: Record<string, unknown>,
  { era, id, token }: { era: Era; id: number; token?: string },
  name?: string,
): Promise<ToolReply> {
  const response = await exports.default.fetch(
    mcpRequest(
      method,
      { jsonrpc: "2.0", id, method, params: { ...params, ...(era.meta ? { _meta: era.meta } : {}) } },
      era,
      name,
      token ?? (await testToken()),
    ),
  );

  // Show the server's reason if a request is refused, not just the status.
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  // No protocol session: the server must never hand out a session ID.
  if (response.headers.get("mcp-session-id") !== null) {
    throw new Error("The server returned an mcp-session-id header");
  }
  return readJsonRpc(response);
}

/** The text of a reply's first content block. */
export function textOf(reply: ToolReply): string {
  return reply.result?.content[0]?.text ?? "";
}
