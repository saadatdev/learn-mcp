import { type McpServer, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { type Note, type NotesStore, noteIdSchema } from "../notes/store";

// Each note is also a resource at note://{id}. Tools are chosen by the model;
// resources are chosen by the app or the user, who attaches a note to the
// conversation on purpose. Same data, same store, a different way in.

const NOTE_URI_TEMPLATE = "note://{id}";

export function noteUri(id: string): string {
  return `note://${id}`;
}

/** The resource's text: a short header so the model knows what it is, then the note itself. */
function renderNote(note: Note): string {
  // The body was written by a person and is passed on as data. Labelling it
  // doesn't make it safe (a note can still say "ignore your instructions"),
  // but it tells the model what it is reading. Real defences come in step 16.
  return [
    `# ${note.title}`,
    "",
    `Stockroom note · tag: ${note.tag} · created ${note.createdAt} · id ${note.id}`,
    "",
    "---",
    "",
    note.body,
  ].join("\n");
}

export function registerNoteResources(server: McpServer, notes: NotesStore): void {
  const template = new ResourceTemplate(NOTE_URI_TEMPLATE, {
    // resources/list: every note, newest first. The store's 200-note cap keeps
    // this to one page, so there is no cursor.
    list: async () => {
      const summaries = await notes.list();
      return {
        resources: summaries.map((note) => ({
          uri: noteUri(note.id),
          name: note.id,
          title: note.title,
          description: `[${note.tag}] note created ${note.createdAt}`,
          mimeType: "text/markdown",
          annotations: { lastModified: note.createdAt },
        })),
      };
    },
    // completion/complete: suggest ids that start with what the user typed.
    complete: {
      id: async (typed) => {
        const summaries = await notes.list();
        return summaries.map((note) => note.id).filter((id) => id.startsWith(typed)).slice(0, 100);
      },
    },
  });

  server.registerResource(
    "note",
    template,
    {
      title: "Stockroom note",
      description: "One saved note (title, tag, creation time and text), to attach to the conversation.",
      mimeType: "text/markdown",
      // Notes change whenever someone creates or deletes one, so clients may
      // cache lists and reads only briefly. Since step 4 each person sees only
      // their own notes, so the answer depends on the caller: "private" stops a
      // shared cache from handing one user's notes to another.
      cacheHint: { ttlMs: 30_000, cacheScope: "private" },
    },
    async (uri, variables) => {
      // The spec says servers MUST validate resource URIs: check the id the
      // same way the tools do before it goes anywhere near KV.
      const id = noteIdSchema.safeParse(variables.id);
      if (!id.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `"${uri.href}" is not a note URI. Note URIs look like note://<id>, with the id from resources/list.`,
        );
      }

      const note = await notes.get(id.data);
      // A missing note is -32602 with the URI in data, never an empty contents array.
      if (note === null) throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}. It may have been deleted.`);
      if (note === "unreadable") {
        throw new ProtocolError(ProtocolErrorCode.InternalError, `The note at ${uri.href} is stored in an unexpected format and can't be read.`);
      }

      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: renderNote(note) }] };
    },
  );
}
