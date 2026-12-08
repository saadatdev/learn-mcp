import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type NotesStore, noteIdSchema } from "../notes/store";
import { toolError, withStoreErrors } from "./errors";

const inputSchema = z.object({ id: noteIdSchema });

const outputSchema = z.object({
  deleted: z
    .object({
      id: noteIdSchema,
      title: z.string().nullable().describe("The deleted note's title, or null if the note was unreadable."),
    })
    .describe("The note that was deleted."),
});

export function registerDeleteNote(server: McpServer, notes: NotesStore, onNotesChanged: () => void): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one saved note by its id. This cannot be undone. " +
        "Use this when the user asks to delete, remove or throw away a specific note. " +
        "It needs the note's id; if you don't have it, find it with list_notes first.",
      inputSchema,
      outputSchema,
      // Destructive: hosts should confirm first. Idempotent: deleting the same
      // note again changes nothing more (the second call just reports it's gone).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withStoreErrors("delete_note", "Try again in a moment; deleting the same note twice is safe.", async ({ id }) => {
      const deleted = await notes.delete(id);

      if (deleted === null) {
        return toolError(
          `No note has the id "${id}", so nothing was deleted. It may already be gone. Use list_notes to see the current ids.`,
        );
      }

      // Its note:// resource is gone: tell listening clients to re-list.
      onNotesChanged();
      const what = deleted.title === null ? "an unreadable note" : `note "${deleted.title}"`;
      return {
        content: [{ type: "text", text: `Deleted ${what} (id ${deleted.id}).` }],
        structuredContent: { deleted },
      };
    }),
  );
}
