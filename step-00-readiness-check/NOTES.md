Live /mcp URL: n/a (step 00 has no server)

# Step 00: Readiness check — notes

## Tool versions

| Tool | Version |
| --- | --- |
| node | v26.14.0 |
| npm | 11.21.3 |
| git | 2.50.1 |
| wrangler | 4.170.0 |

Node.js is version 24 or later, as the bootcamp requires.

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Pending, done in GitHub Desktop (commit, tag `step-00-done`, push) | — |
| 2. The terminal | Passed | A new PowerShell window is a new process, so a variable set with `$env:` in another window is gone. |
| 3. Reading TypeScript | Passed after review | Zod `.int()` rejects 2.5 before any request is sent; `await` waits for the promise `fetch` returns; `res.ok` is false for any status outside 200–299. |
| 4. HTTP, JSON and APIs | Passed after review | The repo call returns 200, `application/json` and `default_branch` "main"; a missing repo gives 404; a `Bearer` header carries the token. |
| 5. SQL basics | Passed after review | The result is one row, Karachi Foods 500; `WHERE` filters rows before `GROUP BY`; `customer_id` is a foreign key to `customers.id`. |
| 6. Keeping secrets safe | Passed | Locally, secrets go in `.dev.vars` (git-ignored); in production, through `wrangler secret put`; a leaked key is rotated first. |
| 7. Working with Claude in a Claude project | Passed | The `build-mcp-server` skill's answer: a remote streamable-HTTP MCP server at a public URL (Cloudflare Workers is the fastest deploy) fits, because users only add a URL and one deployment serves both Claude and ChatGPT. No files were edited for this check, and nothing was committed or pushed. |

Done when: all seven checks are passed (or passed on a second try after reading the linked sections), and this file is committed in GitHub Desktop with the summary `step-00: readiness check`, tagged `step-00-done` and pushed to my fork.

## Reflection

- What I learned: the setup the whole bootcamp runs on — fork, GitHub Desktop, and keeping secrets out of a public repo.
- What was hard and how I got past it: my Node was v22, below the required 24; upgraded it before starting.
- What I'll learn next on my own: how a remote MCP server on Cloudflare Workers handles requests without keeping state.
