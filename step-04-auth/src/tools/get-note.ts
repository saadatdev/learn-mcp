import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type NotesStore, noteIdSchema, noteSchema } from "../notes/store";
import { toolError, withStoreErrors } from "./errors";

const inputSchema = z.object({ id: noteIdSchema });

export function registerGetNote(server: McpServer, notes: NotesStore): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Read one saved note in full: its title, tag, text and creation time. " +
        "Use this when the user wants to see what a note says. It needs the note's id; " +
        "if you don't have it, find it with list_notes first.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    withStoreErrors("get_note", "Nothing was changed; try again in a moment.", async ({ id }) => {
      const note = await notes.get(id);

      if (note === null) {
        return toolError(
          `No note has the id "${id}". It may have been deleted, or, if it was just created, ` +
            "it can take up to a minute to appear everywhere. Use list_notes to see the current ids.",
        );
      }
      if (note === "unreadable") {
        return toolError(
          `The note with id "${id}" exists but can't be read, because it is stored in an unexpected format. ` +
            "Its text can't be recovered here; it can be removed with delete_note if the user wants that.",
        );
      }

      return {
        content: [{ type: "text", text: `"${note.title}" [${note.tag}], created ${note.createdAt}:\n\n${note.body}` }],
        structuredContent: note,
      };
    }),
  );
}
