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
  { era = ERAS[1], id = 1, name }: { era?: Era; id?: number; name?: string } = {},
): Promise<RpcReply<Result>> {
  return (await send(method, params, { era, id }, name)) as unknown as RpcReply<Result>;
}

function mcpRequest(method: string, body: unknown, era: Era, name?: string): Request {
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
      ...era.headers,
      ...modernHeaders,
    },
    body: JSON.stringify(body),
  });
}

async function send(
  method: string,
  params: Record<string, unknown>,
  { era, id }: { era: Era; id: number },
  name?: string,
): Promise<ToolReply> {
  const response = await exports.default.fetch(
    mcpRequest(
      method,
      { jsonrpc: "2.0", id, method, params: { ...params, ...(era.meta ? { _meta: era.meta } : {}) } },
      era,
      name,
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

/** One JSON-RPC message that arrived on a subscriptions/listen stream. */
export type StreamMessage = {
  id?: number | string;
  method?: string;
  params?: { _meta?: Record<string, unknown>; [key: string]: unknown };
  result?: Record<string, unknown>;
};

/**
 * Open a subscriptions/listen stream (2026-07-28 only) the way a client does,
 * and read its Server-Sent Events one JSON-RPC message at a time. The stream
 * stays open until close() is called.
 */
export async function openListenStream(notifications: Record<string, unknown>, id: number | string = "listen-1") {
  const era = ERAS[1];
  const response = await exports.default.fetch(
    mcpRequest(
      "subscriptions/listen",
      { jsonrpc: "2.0", id, method: "subscriptions/listen", params: { notifications, _meta: era.meta } },
      era,
    ),
  );
  if (response.status !== 200 || !response.body) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  /** The next message on the stream, skipping keep-alive comments. Fails after `timeoutMs`. */
  async function next(timeoutMs = 5_000): Promise<StreamMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // An SSE event ends with a blank line; its JSON is on the "data:" lines.
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trimStart())
          .join("\n");
        if (data) return JSON.parse(data) as StreamMessage;
        continue; // a comment frame (": keepalive") or an event without data
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`No message on the listen stream within ${timeoutMs} ms`);
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`No message on the listen stream within ${timeoutMs} ms`)), remaining),
        ),
      ]);
      if (chunk.done) throw new Error("The listen stream closed");
      buffer += chunk.value.replace(/\r\n/g, "\n");
    }
  }

  return { response, next, close: () => reader.cancel() };
}
