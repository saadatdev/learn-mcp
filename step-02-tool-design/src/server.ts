import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * The factory that createMcpHandler calls on every request.
 *
 * It builds a brand-new McpServer each time, so nothing from one request
 * (arguments, results, client details) can leak into another. The notes
 * themselves live in the NOTES KV namespace, never in memory.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  // The factory isn't handed the Worker's env, so read the binding from
  // cloudflare:workers here, per request, and pass it to the tools.
  const kv = env.NOTES;
  registerListNotes(server, kv);
  registerGetNote(server, kv);
  registerCreateNote(server, kv);
  registerDeleteNote(server, kv);

  return server;
}
