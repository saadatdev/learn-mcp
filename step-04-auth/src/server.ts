import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { type Identity, userScope } from "./auth/identity";
import { notesStore } from "./notes/store";
import { registerSummarizeNotesPrompt } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";
import { registerWhoAmI } from "./tools/who-am-i";

/** What one request's server is built with. */
export type ServerHooks = {
  /**
   * The verified caller: user and company from the access token, role from
   * the membership table, checked before this request reached MCP.
   */
  identity: Identity;
  /** Call after a note is created or deleted, so this user's listening clients re-list resources. */
  onNotesChanged: () => void;
};

/**
 * The factory that createMcpHandler calls on every request.
 *
 * It builds a brand-new McpServer each time, so nothing from one request
 * (arguments, results, client details) can leak into another. The notes
 * themselves live in the NOTES KV namespace, never in memory.
 */
export function createServer({ identity, onNotesChanged }: ServerHooks): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-04", version: "0.2.0" },
    // The prompt list never changes, so say so: otherwise the SDK declares
    // prompts.listChanged: true by default and clients wait for news that never comes.
    { capabilities: { prompts: { listChanged: false } } },
  );

  // The factory isn't handed the Worker's env, so read the binding from
  // cloudflare:workers here, per request. The store is bound to this caller's
  // key prefix (org:<orgId>:user:<userId>), taken from the verified identity,
  // so no tool can reach another person's notes, whatever the model sends.
  const notes = notesStore(env.NOTES, userScope(identity));

  // Tools: the model decides when to call them.
  registerListNotes(server, notes);
  registerGetNote(server, notes);
  registerCreateNote(server, notes, onNotesChanged);
  registerDeleteNote(server, notes, onNotesChanged);
  // Tools receive the caller from here; none of them takes a user or company as input.
  registerWhoAmI(server, identity);
  // Admin-only: it checks the role on every call, not just when listed.
  registerListCompanyMembers(server, identity);

  // Resources: the app or the user decides which notes to attach.
  registerNoteResources(server, notes);

  // Prompts: the user picks one from the client's menu.
  registerSummarizeNotesPrompt(server);

  return server;
}
