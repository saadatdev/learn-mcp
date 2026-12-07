# Bad versus good: the same tool, designed twice

Both tools save a note to the same KV namespace. The code that runs is almost the same; what differs is what the model **sees** before it decides to call. The model never reads the code, only the name, description and schema in `tools/list`, so that is where the design lives.

- Good: [`src/tools/create-note.ts`](src/tools/create-note.ts), registered as `create_note`.
- Bad: [`src/tools/bad-create-note.ts`](src/tools/bad-create-note.ts), named `save`. It is never registered or deployed, and the `tools/list` test fails if anyone registers it.

## What the model is given

**Bad (`save`):** the whole definition the model is given.

```json
{
  "name": "save",
  "inputSchema": { "type": "object", "properties": { "data": {} }, "required": ["data"] }
}
```

**Good (`create_note`):** shortened. The real one also describes each field and has an output schema.

```json
{
  "name": "create_note",
  "title": "Create a note",
  "description": "Save a new note with a title, its text and a tag, and return the new note's id. Use this when the user asks you to write something down, save it, note it or remember it for later. Every call creates a separate note; it does not change an existing one.",
  "inputSchema": {
    "properties": {
      "title": { "type": "string", "minLength": 1, "maxLength": 100 },
      "body":  { "type": "string", "minLength": 1, "maxLength": 5000 },
      "tag":   { "enum": ["customer", "supplier", "order", "product", "general"], "default": "general" }
    },
    "required": ["title", "body"]
  },
  "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
}
```

## Why the good version gets called correctly more often

| Stage | Bad `save` | Good `create_note` |
| --- | --- | --- |
| **Choosing the tool** | "save" matches "save this file", "save my settings" and "save this chat as a PDF" as well as "save a note". With no description, the model can only guess what it saves. | The name says the object (a note). The description says what the tool does, when to use it, and what it doesn't do: it never edits an existing note. |
| **Filling in the arguments** | `data: {}` accepts anything: a string, an object, a number. Each call may send a different shape, so the notes come out inconsistent and later tools can't rely on them. | Three named fields with limits, a fixed list of tags, and a default. The model fills them the same way every time. |
| **When the input is wrong** | Almost nothing is wrong, because anything is accepted. Bad data is saved quietly and only shows up later. | The schema rejects it and says how to fix it (`title: Required: a short title of 1 to 100 characters.`), so the model corrects the call and retries. |
| **After the call** | It returns `"ok"`. There is no id, so the model can't read, link to or delete what it just made. | It returns the note and its id, in text and as `structuredContent`, ready for `get_note` or `delete_note`. |
| **Permission prompts** | No annotations, so the spec's worst-case defaults apply: possibly destructive, and reaching outside systems. Hosts ask with a warning every time, and users learn to click past warnings. | The tool says it writes but doesn't destroy anything or reach outside systems, so hosts ask once, in proportion to the risk. |
| **Next to other tools** | It gives `list_notes` and `get_note` no hint that it creates notes, so the model has to guess which tool does what. | It sits in a consistent family, `*_note`, whose descriptions point to each other. |

In short, every piece of information the bad tool leaves out is something the model has to guess, and each guess is a chance for a wrong call. The good tool turns those guesses into facts: the name and description pick the tool, the schema shapes the arguments, the error messages repair bad calls, and the returned id lets the conversation continue.

## Caveats

- **These are predictions.** I have not measured them. Step 2's deploy prompt tests five real prompts in Claude and ChatGPT, which checks the good version's half of the claim.
- **Good wording has trade-offs too.** "Remember it for later" in the description may compete with the client's own memory feature. If a prompt such as "remember that I prefer metric units" calls `create_note` when the user didn't want a note, narrow that wording.
