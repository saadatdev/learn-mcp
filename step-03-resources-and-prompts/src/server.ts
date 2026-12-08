import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotesPrompt } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/** What the server can tell the outside world about, without holding a reference to the handler. */
export type ServerHooks = {
  /** Call after a note is created or deleted, so listening clients re-list resources. */
  onNotesChanged: () => void;
};

/**
 * The factory that createMcpHandler calls on every request.
 *
 * It builds a brand-new McpServer each time, so nothing from one request
 * (arguments, results, client details) can leak into another. The notes
 * themselves live in the NOTES KV namespace, never in memory.
 */
export function createServer({ onNotesChanged }: ServerHooks): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-03", version: "0.1.0" },
    // The prompt list never changes, so say so: otherwise the SDK declares
    // prompts.listChanged: true by default and clients wait for news that never comes.
    { capabilities: { prompts: { listChanged: false } } },
  );

  // The factory isn't handed the Worker's env, so read the binding from
  // cloudflare:workers here, per request, and pass it on.
  const kv = env.NOTES;

  // Tools: the model decides when to call them.
  registerListNotes(server, kv);
  registerGetNote(server, kv);
  registerCreateNote(server, kv, onNotesChanged);
  registerDeleteNote(server, kv, onNotesChanged);

  // Resources: the app or the user decides which notes to attach.
  registerNoteResources(server, kv);

  // Prompts: the user picks one from the client's menu.
  registerSummarizeNotesPrompt(server);

  return server;
}
