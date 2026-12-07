import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Proves the server keeps no state between requests: 20 greet calls arrive at
// the same time, in the same Worker isolate, and every reply must carry the
// name from its own request and no other.

const NAMES = [
  "Ada", "Bilal", "Chen", "Dina", "Emeka", "Fatima", "Goran", "Hana", "Ibrahim", "Jun",
  "Kofi", "Leila", "Mateo", "Nadia", "Omar", "Priya", "Quinn", "Rosa", "Sami", "Tariq",
];

// The two ways a client can talk to the server: the 2025 protocol (sent by
// most clients today) and the 2026-07-28 protocol, where the version and
// client details travel in _meta and the method is repeated in a header.
const ERAS = [
  { era: "2025-11-25", headers: { "mcp-protocol-version": "2025-11-25" }, meta: undefined },
  {
    era: "2026-07-28",
    headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "greet" },
    meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "0.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  },
] as const;

type GreetResult = {
  id: number;
  result?: {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent?: { greeting: string };
  };
  error?: unknown;
};

/** The server may answer as plain JSON or as one Server-Sent Event; read either. */
async function readJsonRpc(response: Response): Promise<GreetResult> {
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in SSE response: ${body}`);
    return JSON.parse(data.slice("data: ".length)) as GreetResult;
  }
  return JSON.parse(body) as GreetResult;
}

function greetRequest(id: number, name: string, era: (typeof ERAS)[number]): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // Real clients always send Host; the handler checks it to block DNS rebinding.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...era.headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name }, ...(era.meta ? { _meta: era.meta } : {}) },
    }),
  });
}

describe("the MCP server keeps no state between requests", () => {
  it.each(ERAS)("20 concurrent greet calls each get their own name ($era)", async (era) => {
    // Fire all 20 at once, so their handling overlaps inside the same isolate.
    const responses = await Promise.all(
      NAMES.map((name, i) => exports.default.fetch(greetRequest(i + 1, name, era))),
    );

    for (const response of responses) {
      // Show the server's reason if a request is refused, not just the status.
      if (response.status !== 200) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      }
      // No protocol session: the server must never hand out a session ID.
      expect(response.headers.get("mcp-session-id")).toBeNull();
    }

    const replies = await Promise.all(responses.map(readJsonRpc));

    replies.forEach((reply, i) => {
      const name = NAMES[i]!;
      const expected = `Hello, ${name}! Welcome to Stockroom's MCP server.`;

      // Each reply answers its own request with exactly its own name, so a
      // greeting meant for any other caller would fail these exact matches.
      expect(reply.id).toBe(i + 1);
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent).toEqual({ greeting: expected });
      expect(reply.result?.content).toEqual([{ type: "text", text: expected }]);
    });
  });
});
