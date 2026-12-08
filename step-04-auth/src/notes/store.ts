import { z } from "zod";

// The notes live in Workers KV, never in the Worker's memory: Cloudflare runs
// many copies of this Worker in many places and can drop any of them at any
// time, so only a shared store sees every note. This file is the only one that
// touches KV; the tools call these functions and never the binding directly.
//
// Since step 4 every key starts with its owner's company and user:
//
//     org:<orgId>:user:<userId>:note:<noteId>
//
// The tools never build keys. They get a NotesStore from notesStore(), already
// bound to the caller's prefix (from the verified identity), so every read,
// list and delete can only ever reach that one user's notes.

/** The tags a note can have. An enum lets the model pick only valid values. */
export const NOTE_TAGS = ["customer", "supplier", "order", "product", "general"] as const;

/**
 * A ceiling on how many notes one user can keep, so a single account can't
 * fill the KV namespace (or use up the free plan's daily writes) for everyone.
 * KV counts are eventually consistent, so the cap is approximate, not exact.
 */
export const MAX_NOTES = 200;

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

/** One user's notes. Every method works inside that user's key prefix only. */
export type NotesStore = {
  /** Every note's summary, newest first. */
  list(): Promise<NoteSummary[]>;
  /** One note in full; null if there is none with that id; "unreadable" if the stored value isn't a valid note. */
  get(id: string): Promise<Note | null | "unreadable">;
  /** Save a new note, or return "full" if this user already has MAX_NOTES. */
  create(input: NewNote): Promise<Note | "full">;
  /** Delete a note and return its id and title (null title if it was unreadable), or null if there was no such note. */
  delete(id: string): Promise<{ id: string; title: string | null } | null>;
};

/** What a scope must look like: org:<orgId>:user:<userId>, with no extra colons that could reach another prefix. */
const SCOPE_PATTERN = /^org:[^:\s]+:user:[^:\s]+$/;

/** The KV key prefix of one user's notes. Exported for tests and cleanup scripts. */
export function notesPrefix(scope: string): string {
  if (!SCOPE_PATTERN.test(scope)) throw new Error(`Invalid notes scope: ${scope}`);
  // Ends with ":note:", so listing it can never match another user's keys.
  return `${scope}:note:`;
}

/**
 * The notes of one user in one company. `scope` comes from the verified
 * identity (userScope() in src/auth/identity.ts), never from tool input.
 */
export function notesStore(kv: KVNamespace, scope: string): NotesStore {
  const prefix = notesPrefix(scope);
  // Note IDs are checked as UUIDs before they get here, so an ID can't add
  // its own colons and reach outside the prefix.
  const keyOf = (id: string) => `${prefix}${id}`;

  async function get(id: string): Promise<Note | null | "unreadable"> {
    const raw = await kv.get(keyOf(id), "text");
    if (raw === null) return null;

    let stored: unknown;
    try {
      stored = JSON.parse(raw);
    } catch {
      stored = undefined;
    }
    // Bad data is reported, not thrown, so the tool can tell the model what to do.
    const parsed = noteSchema.safeParse(stored);
    if (!parsed.success) {
      console.warn(JSON.stringify({ event: "note_unreadable", key: keyOf(id) }));
      return "unreadable";
    }
    return parsed.data;
  }

  return {
    async list() {
      // The summary is stored as KV metadata, so one list call per 1,000 keys
      // is enough and no note has to be fetched in full.
      const summaries: NoteSummary[] = [];
      let cursor: string | undefined;
      do {
        const page = await kv.list<unknown>({ prefix, cursor });
        for (const key of page.keys) {
          // Never trust stored data blindly: skip (and log) a key whose metadata doesn't fit.
          const parsed = noteSummarySchema.safeParse(key.metadata);
          if (parsed.success) summaries.push(parsed.data);
          else console.warn(JSON.stringify({ event: "note_metadata_invalid", key: key.name }));
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    get,

    async create(input) {
      const existing = await kv.list({ prefix, limit: MAX_NOTES });
      if (existing.keys.length >= MAX_NOTES) return "full";

      const note: Note = {
        id: crypto.randomUUID(),
        title: input.title,
        tag: input.tag,
        body: input.body,
        createdAt: new Date().toISOString(),
      };
      const summary: NoteSummary = { id: note.id, title: note.title, tag: note.tag, createdAt: note.createdAt };
      await kv.put(keyOf(note.id), JSON.stringify(note), { metadata: summary });
      return note;
    },

    async delete(id) {
      // An unreadable note is deleted too, so a bad record can always be cleaned up.
      const note = await get(id);
      if (note === null) return null;
      await kv.delete(keyOf(id));
      return { id, title: note === "unreadable" ? null : note.title };
    },
  };
}
