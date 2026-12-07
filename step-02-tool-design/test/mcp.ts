import { exports } from "cloudflare:workers";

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

export type Era = (typeof ERAS)[number];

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
export async function listTools(era: Era = ERAS[1]): Promise<ListedTool[]> {
  const reply = (await send("tools/list", {}, { era, id: 1 })) as { result?: { tools: ListedTool[] } };
  return reply.result?.tools ?? [];
}

/** Call one tool and return the JSON-RPC reply. Defaults to the 2026-07-28 protocol. */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  { era = ERAS[1], id = 1 }: { era?: Era; id?: number } = {},
): Promise<ToolReply> {
  return send("tools/call", { name, arguments: args }, { era, id }, name);
}

async function send(
  method: string,
  params: Record<string, unknown>,
  { era, id }: { era: Era; id: number },
  toolName?: string,
): Promise<ToolReply> {
  // The 2026-07-28 protocol repeats the method (and, for tools/call, the tool name) in headers.
  const modernHeaders: Record<string, string> = era.meta
    ? { "mcp-method": method, ...(toolName ? { "mcp-name": toolName } : {}) }
    : {};
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        // Real clients always send Host; the handler checks it to block DNS rebinding.
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...era.headers,
        ...modernHeaders,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: { ...params, ...(era.meta ? { _meta: era.meta } : {}) },
      }),
    }),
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
