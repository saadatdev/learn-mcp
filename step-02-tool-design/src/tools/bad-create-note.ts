import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ⚠️ A DELIBERATELY BAD version of create_note, kept only for comparison with
// ./create-note.ts (see tool-design-comparison.md in the step folder).
// It is never registered in server.ts, so it is never deployed, and the
// tools/list test fails if anyone registers it. Everything below is a
// mistake on purpose; don't copy it.

// Mistake: one loose field that accepts anything. z.any() is deliberate here:
// it is exactly the loose schema this file exists to show.
export const badInputSchema = z.object({ data: z.any() });

export function registerBadCreateNote(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // Mistake: a vague name. Save what, where? It matches "save a file",
    // "save my preferences" and "save this chat" just as well as "save a note".
    "save",
    {
      // Mistakes: no title, no description, no output schema, no annotations.
      inputSchema: badInputSchema,
    },
    async ({ data }) => {
      const id = crypto.randomUUID();
      // Written outside the "note:" prefix, so trying this out can't damage real notes.
      await kv.put(`bad-note:${id}`, JSON.stringify(data));
      // Mistake: a bare "ok", with no id the model could use in a follow-up call.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
