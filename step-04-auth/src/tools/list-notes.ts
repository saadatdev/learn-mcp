import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MAX_NOTES, type NotesStore, noteSummarySchema, noteTagSchema } from "../notes/store";
import { withStoreErrors } from "./errors";

const LIMIT_RULE = "Must be a whole number from 1 to 50.";
const OFFSET_RULE = `Must be a whole number from 0 to ${MAX_NOTES}; use the nextOffset from the previous page.`;

const inputSchema = z.object({
  tag: noteTagSchema
    .optional()
    .describe("Only list notes with this tag. Leave it out to list notes with any tag."),
  limit: z
    .int({ error: LIMIT_RULE })
    .min(1, { error: LIMIT_RULE })
    .max(50, { error: LIMIT_RULE })
    .default(20)
    .describe("How many notes to return, from 1 to 50. Defaults to 20."),
  offset: z
    .int({ error: OFFSET_RULE })
    .min(0, { error: OFFSET_RULE })
    .max(MAX_NOTES, { error: OFFSET_RULE })
    .default(0)
    .describe("How many of the newest matching notes to skip, for the next page. Defaults to 0."),
});

const outputSchema = z.object({
  notes: z.array(noteSummarySchema).describe("The notes on this page, newest first, without their text."),
  total: z.int().describe("How many notes match, across all pages."),
  nextOffset: z
    .int()
    .nullable()
    .describe("The offset to pass for the next page, or null if this is the last page."),
});

export function registerListNotes(server: McpServer, notes: NotesStore): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the saved notes, newest first, with each note's id, title, tag and creation time, " +
        "but not its text. Use this when the user wants to see, browse or count their notes, " +
        "optionally only those with one tag, or when you need a note's id. " +
        "To read what a note says, use get_note with the id.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    withStoreErrors("list_notes", "Nothing was changed; try again in a moment.", async ({ tag, limit, offset }) => {
      const all = await notes.list();
      const matching = tag ? all.filter((note) => note.tag === tag) : all;
      const page = matching.slice(offset, offset + limit);
      const end = offset + page.length;
      const nextOffset = end < matching.length ? end : null;

      const what = tag ? `notes tagged "${tag}"` : "notes";
      let text: string;
      if (matching.length === 0) {
        text = `There are no ${what} yet.`;
      } else if (page.length === 0) {
        text = `There are ${matching.length} ${what}, but none after offset ${offset}.`;
      } else {
        // Ids go in the text too, so the model can call get_note or delete_note next.
        const lines = page.map((n) => `- "${n.title}" [${n.tag}] id ${n.id}, created ${n.createdAt}`);
        text =
          `Showing ${offset + 1} to ${end} of ${matching.length} ${what}, newest first:\n${lines.join("\n")}` +
          (nextOffset === null ? "" : `\nMore notes: call list_notes again with offset ${nextOffset}.`);
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes: page, total: matching.length, nextOffset },
      };
    }),
  );
}
