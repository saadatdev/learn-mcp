Live /mcp URL: https://learn-mcp-step-03.saadat-mcp.workers.dev/mcp

## What this step adds

The step 2 notes server now reaches the same notes in all three MCP ways:

| Primitive | What | Who decides when it's used |
| --- | --- | --- |
| Tools | `list_notes`, `get_note`, `create_note`, `delete_note` (unchanged) | The model |
| Resources | Each note at `note://{id}` (template, `resources/list`, `resources/read`), plus `notifications/resources/list_changed` when a note is created or deleted | The app or the user, who attaches a note |
| Prompt | `summarize_notes`, with an optional `tag` | The user, who picks it from a menu |

## Why MCP prompts are rarely used today

Prompts are still in the 2026-07-28 spec and aren't deprecated, but few servers ship them, and MCP's maintainers say they have mostly fallen out of use. Building `summarize_notes` showed why:

- **Only a person can start one.** The model never sees the prompt list, so a prompt does nothing when a user simply asks "what's going on with my orders?" in their own words. The user has to know the prompt exists and go looking for it in a menu.
- **Clients show them differently, or not at all.** The spec leaves the UI to each client: a slash command, a menu, or nothing. A feature that depends on one particular screen doesn't travel well. I check what Claude and ChatGPT do with mine when I deploy.
- **It's one block of text, all at once.** `prompts/get` returns finished messages that go straight into the conversation. There is no short version that loads first and a full version later, and no files beside it. Long procedures cost context every time.
- **Arguments are strings only.** Here a small enum is enough, but anything richer has to be squeezed into text.
- **It can't adapt to the conversation.** The template is filled once, from the user's arguments, before the model has seen anything.

So the server keeps the prompt small. Its message only points the model to the real work, the tools and resources, which are what actually do the job in every client.

## How a skill served over MCP (step 10) differs

A skill is packaged know-how: instructions, and optional files, that teach the model how to do a job. With the Skills over MCP extension, the server lists skills (`skills/list`), serves them (`skills/get`), and serves their files as `skill://` resources.

| | MCP prompt (this step) | Skill over MCP (step 10) |
| --- | --- | --- |
| **Who picks it** | The user, from the client's prompt menu | The model, when the task matches the skill's short description. The user approves the skill before the client first loads it, and again when its content changes |
| **When it loads** | All at once, when the user picks it | In stages ("progressive disclosure"): only the name and description up front, then the full instructions and files only when a task needs them |
| **What it can hold** | One template, filled from string arguments | Instructions plus files, versioned beside the tools they use, and one version per company if needed (step 10's company playbooks) |
| **Across clients** | Depends on each client's menu UI | The model reads the same skill the same way in every client that supports the extension, and it travels with the connector, so the user installs nothing separately |

**Why a skill works better across clients:**
- **No menu is needed.** The model triggers the skill from the user's own words, so it works in a plain chat in any client that supports the extension, whatever that client's UI looks like.
- **It costs little until it's used.** Because a skill loads in stages, a server can offer several without filling the context.
- **It comes with the server.** Every user of the connector gets the same procedure, without installing anything in their own client.

**The caveats:**
- **Skills over MCP is a Beta extension.** Step 10's README says Claude has supported it since 24 November 2026 and ChatGPT only partly. Check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix).
- **The tools must still work alone.** Extensions are optional, so a client without the extension never sees the skill, and the tools have to stay useful on their own. That's another reason the real work here lives in the tools.

In step 10, a "weekly notes review" skill could replace `summarize_notes`: the model would load it when someone asks for the week's notes in their own words.

## List-changed notifications on Workers (a fix the step didn't expect)

The step asked for notifications "through the handler's notify controls". On Cloudflare Workers that fails.

- **The problem.** `handler.notify` delivers immediately, inside the request that published (`create_note`'s). Delivering means writing to the `subscriptions/listen` stream, which belongs to another request. Workers refuse with "Cannot perform I/O on behalf of a different request". agents' `createMcpHandler` doesn't accept another bus, so this can't be configured away.
- **The fix, kept small.**
  - [`src/request-scoped-bus.ts`](src/request-scoped-bus.ts): publishing only puts the event in a queue. Each listen stream empties its own queue from a timer that its own request started, because Workers run a timer's callback in the request that set it. A notification may arrive up to 200 ms late.
  - [`src/listen.ts`](src/listen.ts): a second handler at module level, using the SDK's own `createMcpHandler` with that bus. It serves **only** `subscriptions/listen` requests, with the same Host and Origin checks and CORS headers as agents' handler.
  - [`src/index.ts`](src/index.ts): listen requests go to the second handler, and every other request still goes through agents' `createMcpHandler`. This is a deliberate, small deviation from AGENTS.md.
- **What it still can't do.** A notification only reaches streams open in the same copy of the Worker. In production, the listener and the `create_note` call can land on different copies, and 2025-era clients never open a listen stream. That's acceptable because a notification is only a hint to list again: the data in KV is always right, and clients see changes at their next list, within the 30-second cache hint at the latest. Delivering to every copy would need a shared bus, for example a Durable Object (step 11).
- **Proof.** The tests cover the acknowledgement arriving first, notifications after a create and a delete, two listeners at once, a foreign Host header refused, and no notification for a stream that didn't ask. With `npm run dev`, the two curl commands in `curl/` show it working.

## Tool, resource or prompt? A review of every feature

The test for each feature: **who should decide when it's used, and does it change anything?** The model decides on tools, the app or user decides on resources, and the user decides on prompts. Anything with a side effect must be a tool, because resources are read-only and prompts only build text.

| Feature | Primitive | Why |
| --- | --- | --- |
| `create_note` | Tool | It writes to KV. Only a tool may have a side effect, and its annotations (`readOnlyHint: false`, not idempotent) let the host ask before it runs. |
| `delete_note` | Tool | It destroys data, so it needs a tool's `destructiveHint` and the host's confirmation. A resource or a prompt can't delete anything. |
| `list_notes` | Tool | The *model* chooses the arguments (`tag`, `limit`, `offset`) mid-task, for example while working through `summarize_notes`. A resource list has no parameters and is chosen by the app, not the model. |
| `get_note` | Tool, **and** each note as a resource | The same data, reached two ways on purpose. The tool lets the model read a note when *it* decides it needs one, and it works in every client. The resource lets a *person* attach a specific note on purpose. |
| `note://{id}` template, `resources/list`, `resources/read` | Resource | A note is fixed data at a stable address, which is exactly what resources are for (Stockroom's "attach an account's notes"). The host shows them in its attach UI, and nothing is changed by reading. |
| `notifications/resources/list_changed` | Part of the resources capability | It isn't a primitive. It tells listening clients that the resource list changed after a tool wrote. |
| Id and tag autocomplete (`completion/complete`) | A utility for the resource template and the prompt | It helps a person filling in `note://{id}` or the `tag` argument. The model doesn't need it, because it gets ids from `list_notes`. |
| `summarize_notes` | Prompt | A person starts a recurring task ("the week's notes") from a menu, with one argument. The prompt only frames the request; the tools and resources do the work. |
| Errors | It depends on the primitive | Tools return `isError` results the model can act on (step 2). Resource reads use protocol errors, as the spec requires: `-32602` with the URI for a missing note, `-32603` for an unreadable one. Prompts reject a bad `tag` with `-32602`. |

### What should move or change

1. **`summarize_notes` should become a skill in step 10.** The model can't see a prompt, so it does nothing when a manager asks for "this week's notes" in their own words. A "weekly notes review" skill would load from those words in any client that supports the extension. Keep the prompt until then, because it's core MCP and the extension is still Beta.
2. **`get_note` could add a link to its resource.** Adding a `resource_link` to `note://<id>` beside the text would let clients that support resources show or attach the note the model just read. It's a small, additive change.
3. **A per-tag resource template would match Stockroom's ask better.** A rep wants to attach "an account's notes", but right now they can only attach notes one at a time. A template such as `notes://tag/{tag}`, with all of a tag's notes in one document, would let them attach all the customer notes in one go. When notes gain a customer or account field, an account template would fit even better. This is a new feature, so the client decides.
4. **Nothing should move from tools to resources only.** Clients differ in how, or whether, they show resources (practice question 7), so the tools stay the path that works everywhere. Duplicating the read path is deliberate, not waste.
5. **Nothing should become a tool that only summarizes.** Summarizing is the model's job. A server-side summary would need its own model call, and Sampling, which servers used for that, is deprecated in the 2026-07-28 spec.

## Client test results

- **Test data.** I created three notes through the Claude connector: "Acme reorder" (order), "Beta Foods call" (customer) and "Supplier delay" (supplier).
- **KV lag, seen live.** Right after the three saves, `list_notes` returned "no notes yet" twice. Listing reads KV key metadata, and KV is eventually consistent (up to about 60 seconds), so new notes appear in lists, and in `resources/list`, a little later. The data was saved; only the listing lagged. This is the same reason the resources carry a 30-second cache hint.
- **Claude (Claude Desktop, December 2026).** The connector works and Claude uses all four tools (`claude.png`: asked to list the connector's tools, it shows `create_note`, `list_notes`, `get_note`, `delete_note`). But Claude's interface shows this connector only as an on/off switch under **+ → Plugins → Connectors**: there is no picker to attach a `note://` resource or run the `summarize_notes` prompt. So in Claude today the resources and the prompt are reachable only by asking in words ("summarize my notes tagged order"), which goes through the tools. The server side of resources and prompts is proven in the MCP Inspector instead (`inspector-resource.png`, `inspector-prompt.png`) and by the tests in `test/resources.test.ts` and `test/prompts.test.ts`.
- **ChatGPT.** Not tested in this step: I connected ChatGPT in steps 1 and 2 only. So I can't record from my own test how ChatGPT shows resources and prompts today. The tools, which ChatGPT uses reliably, can do the same job ("summarize my notes tagged order" → `list_notes` + `get_note`), which is why they stay as the fallback.

## Reflection

<!-- Three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own. -->

- What I learned: tools, resources and prompts are picked by different people — the model picks tools, the user or app attaches resources, the user runs prompts — so the same note can be both a resource and something a tool reads.
- What was hard, and how I got past it: list-changed notifications failed on Workers because one request may not write to another request's stream; we queued events per stream and let each stream deliver its own from its own timer, and documented the limit until Durable Objects in step 11.
- What I will learn next on my own: OAuth sign-in for MCP and how a token decides whose notes a request can see (Step 04).
