Live /mcp URL: https://learn-mcp-step-02.saadat-mcp.workers.dev/mcp

## What I built

The step 1 server, refactored into a small notes toolset stored in Workers KV. The demo tools (`greet`, `get_time`) are gone.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Notes newest first, without their text; optional `tag` filter, `limit` 1 to 50, `offset` for paging | read-only |
| `get_note` | One note in full, by id | read-only |
| `create_note` | Saves a note (`title` 1 to 100, `body` 1 to 5,000, `tag` from a fixed list, default `general`) and returns its id | write, not destructive, not idempotent |
| `delete_note` | Deletes one note by id, permanently | destructive, idempotent |

Tags: `customer`, `supplier`, `order`, `product`, `general`. Every tool returns `structuredContent` that matches its output schema, plus a short text summary that includes the ids the model needs for its next call. Errors come back as `isError` results that say what to do next.

| File | Purpose |
| --- | --- |
| `src/index.ts` | Module-level `createMcpHandler` and the Worker's `fetch` export (unchanged from step 1) |
| `src/server.ts` | `createServer()` factory: a new `McpServer` per request, with the four tools |
| `src/notes/store.ts` | The Zod schemas and the only code that touches KV |
| `src/tools/*-note.ts` | One file per tool: input and output schemas, description, annotations, handler |
| `src/tools/errors.ts` | `toolError()` and `withStoreErrors()`, which turn failures into recoverable error results |
| `src/tools/bad-create-note.ts` | A deliberately bad `create_note`, never registered (see the comparison below) |
| `test/*.test.ts` | 35 tests: the notes round trip, input limits, error messages, `tools/list` annotations, and 20 concurrent calls |

## Choices I made

- **Only `store.ts` touches KV.** The tools call `listNotes`, `getNote`, `createNote` and `deleteNote` and never use the binding directly. Keys are `note:<id>`, so making notes per-user in step 4 means changing one place. `createMcpHandler` doesn't pass `env` to the factory, so `server.ts` reads `env.NOTES` from `cloudflare:workers` on each request and hands it to the tools.
- **Notes are in KV, not memory.** Cloudflare runs many copies of the Worker and can drop any of them at any time, and the factory builds a new server for each request anyway. Notes kept in memory would appear and disappear between calls. KV is shared by every copy, but a change can take up to about 60 seconds to show up in other locations, and the not-found message tells the model so.
- **Summaries live in KV metadata.** Each note's id, title, tag and creation time are saved as the key's metadata, so `list_notes` needs one list call and never fetches the notes themselves. Data read back from KV is checked against the same Zod schemas before it's used.
- **The store is capped at 200 notes.** There's no sign-in until step 4, so anyone with the URL can create notes. The cap stops a public endpoint from filling the namespace or using up the free plan's daily KV writes. KV counts lag a little, so the cap is approximate.
- **The free plan's daily-limit error has its own message.** If Cloudflare's daily KV limit is hit, the model is told the limit resets at 00:00 UTC instead of getting the raw error. The check matches the words "limit exceeded" in the error message. That wording isn't confirmed against a real limit error, so if Cloudflare words it differently the general error message is used instead.
- **Other failures are wrapped.** A thrown error is logged with a short reference, and the model gets the reference plus a next step that depends on the tool. Retrying `create_note` blindly could save the note twice, so its message says to check `list_notes` first.
- **A corrupt note can still be deleted.** `get_note` reports it as unreadable instead of passing on a JSON parse error.
- **Annotations.** Read tools are `readOnlyHint: true`, and `delete_note` is `destructiveHint: true`. Every tool also states `destructiveHint` because Anthropic's directory review requires it, and `openWorldHint: false` because the tools only touch my own KV namespace. Hosts use these hints to decide whether to ask before a call. They aren't security: anyone with the URL can still call `delete_note` until sign-in arrives in step 4.
- **The UUID regex costs tokens.** `z.uuid()` and `z.iso.datetime()` turn into long regex patterns in the JSON Schema. The UUID one is in the input schema of `get_note` and `delete_note`, so it costs tokens in the model's context. I kept it because it catches bad ids before any KV call. A shorter hand-written pattern would be cheaper but check less strictly.
- **I removed Wrangler's extra binding.** When I created the namespace, Wrangler added a second binding, `learn_mcp_step_02_notes` with `"remote": true`. I removed it, so `NOTES` is the only binding. Otherwise the code would have had two names for one store, and `npm run dev`, and possibly the tests, would have used the real namespace instead of a local copy.
- **Tooling.** `wrangler` 4.171.1 and `@cloudflare/vitest-plugin` 1.10.4. The versions copied from step 1 bundled a runtime that only accepted compatibility dates up to 2026-12-06, so the tests failed on today's date.

## Bad versus good tool design

[tool-design-comparison.md](tool-design-comparison.md) compares the good `create_note` with a deliberately bad version called `save`, which has a vague name, a single `data: any` field, no description and a bare "ok" result. It explains why the good one gets called correctly more often.

## Run it locally

```bash
cd step-02-tool-design
npm install
npm run dev          # http://127.0.0.1:8787/mcp, with a local copy of KV
```

In a second terminal, run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, enter `http://127.0.0.1:8787/mcp`, then **Connect** and **List Tools**.

## Test

```bash
npm run typecheck    # wrangler types && tsc
npm test             # Vitest inside the Workers runtime, with a local KV
```

Run the tests from PowerShell, not Git Bash. Git Bash passes a lowercase `c:` path, Vitest then loads its runner twice, and every test fails with "Cannot read properties of undefined (reading 'config')".

## Deploy

1. One time only: `npx wrangler kv namespace create learn-mcp-step-02-notes`, then put the id it prints into the `NOTES` binding in `wrangler.jsonc`. Don't let Wrangler add a second binding.
2. `npm run deploy`.
3. Add `https://learn-mcp-step-02.saadat-mcp.workers.dev/mcp` as a connector in Claude (No sign-in) and as a custom MCP server in ChatGPT (No authentication).

## Tool-selection results

The five prompts, in order. Start a new chat for prompts 3 to 5, so the model has to find the ids itself.

1. *Jot this down for me: Rahim Traders wants 40 cartons of the blue packing tape by Friday, paying cash on delivery.*
2. *Remember that our new supplier Bolt & Co. only delivers on Tuesdays.*
3. *What have I written down about customers so far?*
4. *Show me everything in my note about Rahim Traders.*
5. *Rahim Traders' order is sorted now, so throw that note away.*

| Prompt # | Expected | Claude picked | ChatGPT picked |
| --- | --- | --- | --- |
| 1 | `create_note` (customer or order) | ✅ `create_note`, tag `order`, short title + details in body (I started the prompt with "use learn mcp 2" to pick the connector) | ✅ `create_note`, tag `order` ("Rahim Traders — Blue Packing Tape Order") — see `chatgpt.png` |
| 2 | `create_note` (supplier) | ✅ `create_note`, tag `supplier` — **and** Claude also saved the fact to its own memory | ✅ `create_note`, tag `supplier` ("Bolt & Co. — Supplier Delivery Schedule") — see `chatgpt1.png` |
| 3 | `list_notes` (tag customer) | ✅ `list_notes` with `tag: "customer"` → 0 results, because the Rahim Traders note was tagged `order` | not run |
| 4 | `list_notes`, then `get_note` | not run | not run |
| 5 | `list_notes`, then `delete_note` (with confirmation) | ✅ `delete_note` straight away (same chat, so it already had the id from prompt 1; no `list_notes` call) — see `claude.png` | not run |


**What the test showed**
- Tool choice was right every time in both Claude and ChatGPT: the descriptions and names did their job, even for "jot this down", "remember that...", and "throw that note away".
- **Consistent tagging across clients.** Both Claude and ChatGPT independently tagged Rahim Traders' packing-tape note as `order` and Bolt & Co. as `supplier` (`chatgpt.png`, `chatgpt1.png`).
- **"Remember" goes to two places.** On prompt 2 Claude called `create_note` *and* wrote the fact to its own memory, exactly the risk flagged in `tool-design-comparison.md`. For a business tool, "save a note" wording is safer than "remember".
- **One note, one tag is a real limit.** Rahim Traders is a customer, but the note is about an order, so the model tagged it `order` and the customer filter in prompt 3 found nothing. A later step with real tables (customers, orders) fixes this; here I'd add "a customer's order → tag it customer" guidance to the tag description, or allow more than one tag.
- I ran all prompts in one chat, so prompt 5 reused the id from prompt 1 instead of calling `list_notes` first. Prompt 4 wasn't run.

## Reflection

<!-- Three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own. -->

- What I learned: the name and the first sentence of a tool's description decide whether the model picks it, and annotations tell the client which calls need a confirmation.
- What was hard, and how I got past it: Wrangler silently added a second, remote KV binding when I created the namespace, which would have pointed local tests at real data; I removed it so NOTES is the only binding.
- What I will learn next on my own: when something should be a resource or a prompt instead of a tool (Step 03).
