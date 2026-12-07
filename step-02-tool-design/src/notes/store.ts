import { z } from "zod";

// The notes live in Workers KV, never in the Worker's memory: Cloudflare runs
// many copies of this Worker in many places and can drop any of them at any
// time, so only a shared store sees every note. This file is the only one that
// touches KV; the tools call these functions and never the binding directly.

/** The tags a note can have. An enum lets the model pick only valid values. */
export const NOTE_TAGS = ["customer", "supplier", "order", "product", "general"] as const;

/**
 * A ceiling on how many notes the store holds. There is no sign-in until
 * step 4, so anyone with the URL can create notes; the cap keeps a public
 * endpoint from filling the KV namespace (and the free plan's daily writes).
 * KV counts are eventually consistent, so the cap is approximate, not exact.
 */
export const MAX_NOTES = 200;

const KEY_PREFIX = "note:";

// One schema per field, shared by the tool inputs, the tool outputs and the
// check on what comes back out of KV. The custom messages are what the model
// reads when its input is rejected, so each one says how to fix the input.
export const noteIdSchema = z
  .uuid({ error: "Must be a note id (a UUID). Get the id from list_notes or from create_note's result." })
  .describe('The note\'s id, as returned by create_note or list_notes, for example "0b9f4c2e-5d7a-4e8b-9c1f-2a3b4c5d6e7f".');

export const noteTagSchema = z.enum(NOTE_TAGS, {
  error: `Must be one of: ${NOTE_TAGS.join(", ")}. Use "general" if none fits.`,
});

const TITLE_RULE = "Required: a short title of 1 to 100 characters.";
export const noteTitleSchema = z
  .string({ error: TITLE_RULE })
  .trim()
  .min(1, { error: TITLE_RULE })
  .max(100, { error: "Too long: keep the title to 100 characters and put the details in the body." });

const BODY_RULE = "Required: the note's text, 1 to 5,000 characters.";
export const noteBodySchema = z
  .string({ error: BODY_RULE })
  .trim()
  .min(1, { error: BODY_RULE })
  .max(5000, { error: "Too long: the text can be at most 5,000 characters. Shorten it or split it into several notes." });

export const noteSchema = z.object({
  id: noteIdSchema,
  title: z.string().describe("The note's title."),
  tag: noteTagSchema.describe("What the note is about."),
  body: z.string().describe("The full text of the note."),
  createdAt: z.iso.datetime().describe("When the note was created, in ISO 8601 format (UTC)."),
});
export type Note = z.infer<typeof noteSchema>;

/** Everything but the body: what list_notes returns, and what KV keeps as each key's metadata. */
export const noteSummarySchema = noteSchema.omit({ body: true });
export type NoteSummary = z.infer<typeof noteSummarySchema>;

export type NewNote = Pick<Note, "title" | "tag" | "body">;

function noteKey(id: string): string {
  return `${KEY_PREFIX}${id}`;
}

/**
 * Every note's summary, newest first. The summary is stored as KV metadata,
 * so one list call is enough and no note has to be fetched in full.
 */
export async function listNotes(kv: KVNamespace): Promise<NoteSummary[]> {
  const summaries: NoteSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list<unknown>({ prefix: KEY_PREFIX, cursor });
    for (const key of page.keys) {
      // Never trust stored data blindly: skip (and log) a key whose metadata doesn't fit.
      const parsed = noteSummarySchema.safeParse(key.metadata);
      if (parsed.success) summaries.push(parsed.data);
      else console.warn(JSON.stringify({ event: "note_metadata_invalid", key: key.name }));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * One note in full; null if there is no note with that id; or "unreadable" if
 * the stored value isn't a valid note (bad JSON, or an old or edited record).
 * Bad data is reported, not thrown, so the tool can tell the model what to do.
 */
export async function getNote(kv: KVNamespace, id: string): Promise<Note | null | "unreadable"> {
  const raw = await kv.get(noteKey(id), "text");
  if (raw === null) return null;

  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    stored = undefined;
  }
  const parsed = noteSchema.safeParse(stored);
  if (!parsed.success) {
    console.warn(JSON.stringify({ event: "note_unreadable", key: noteKey(id) }));
    return "unreadable";
  }
  return parsed.data;
}

/** Save a new note, or return "full" if the store has reached MAX_NOTES. */
export async function createNote(kv: KVNamespace, input: NewNote): Promise<Note | "full"> {
  const existing = await kv.list({ prefix: KEY_PREFIX, limit: MAX_NOTES });
  if (existing.keys.length >= MAX_NOTES) return "full";

  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    tag: input.tag,
    body: input.body,
    createdAt: new Date().toISOString(),
  };
  const summary: NoteSummary = { id: note.id, title: note.title, tag: note.tag, createdAt: note.createdAt };
  await kv.put(noteKey(note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

/**
 * Delete a note and return its id and title (null if the note was unreadable),
 * or null if there was no such note. An unreadable note is deleted too, so a
 * bad record can always be cleaned up.
 */
export async function deleteNote(kv: KVNamespace, id: string): Promise<{ id: string; title: string | null } | null> {
  const note = await getNote(kv, id);
  if (note === null) return null;
  await kv.delete(noteKey(id));
  return { id, title: note === "unreadable" ? null : note.title };
}
