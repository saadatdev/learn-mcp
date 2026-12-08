import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MAX_NOTES, type NotesStore, noteBodySchema, noteSchema, noteTagSchema, noteTitleSchema } from "../notes/store";
import { toolError, withStoreErrors } from "./errors";

const inputSchema = z.object({
  title: noteTitleSchema.describe('A short title for the note, 1 to 100 characters, for example "Call Acme about late order".'),
  body: noteBodySchema.describe("The text of the note, 1 to 5,000 characters."),
  tag: noteTagSchema
    .default("general")
    .describe(
      'What the note is about: "customer", "supplier", "order", "product", or "general" for anything else. ' +
        'Defaults to "general".',
    ),
});

export function registerCreateNote(server: McpServer, notes: NotesStore, onNotesChanged: () => void): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title, its text and a tag, and return the new note's id. " +
        "Use this when the user asks you to write something down, save it, note it or remember it for later. " +
        "Every call creates a separate note; it does not change an existing one.",
      inputSchema,
      outputSchema: noteSchema,
      // It writes data but overwrites nothing, and calling it twice makes two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    // Not idempotent, so a blind retry could save the note twice: check first.
    withStoreErrors(
      "create_note",
      "The note may or may not have been saved. Check with list_notes before trying again, so it isn't saved twice.",
      async ({ title, body, tag }) => {
        const result = await notes.create({ title, body, tag });

        if (result === "full") {
          return toolError(
            `You already have ${MAX_NOTES} notes, the most one person can keep, so this note was not saved. ` +
              "Delete notes that are no longer needed with delete_note, then try again.",
          );
        }

        // A new note is a new note:// resource: tell listening clients to re-list.
        onNotesChanged();
        return {
          content: [{ type: "text", text: `Saved note "${result.title}" [${result.tag}] with id ${result.id}.` }],
          structuredContent: result,
        };
      },
    ),
  );
}
