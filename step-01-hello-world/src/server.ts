import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

/**
 * The factory that createMcpHandler calls on every request.
 *
 * It builds a brand-new McpServer each time, so nothing from one request
 * (arguments, results, client details) can leak into another. Anything that
 * must last between calls belongs in a store (KV, D1, Neon), never in memory.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
