Live /mcp URL: https://learn-mcp-step-01.saadat-mcp.workers.dev/mcp

Done when: the `learn-mcp-step-01` Worker is deployed to my own Cloudflare account, its `/mcp` URL serves `greet` and `get_time` statelessly (the 20-request concurrency test passes), the model calls `greet` in both Claude and ChatGPT with `claude.png` and `chatgpt.png` committed here, this file starts with the live URL and ends with my reflection, and the commit is tagged `step-01-done` and pushed to my fork.

## What this is

A minimal remote MCP server on Cloudflare Workers with two read-only tools:

- `greet` takes a required `name` (1 to 100 characters) and returns a greeting.
- `get_time` takes an optional IANA `timezone` (UTC if left out) and returns the current time.

`/mcp` is served by Cloudflare's stateless `createMcpHandler` with MCP SDK v2. The handler is created once at module level and calls `createServer()` on every request, so each request gets a fresh `McpServer` and nothing is kept between requests. It answers both 2025-era clients (the `initialize` handshake) and 2026-07-28 clients (`server/discover`).

| File | Purpose |
| --- | --- |
| `src/index.ts` | Module-level handler and the Worker's `fetch` export |
| `src/server.ts` | `createServer()` factory: a new `McpServer` with both tools |
| `src/tools/*.ts` | One file per tool: Zod input and output schemas, annotations, handler |
| `test/stateless.test.ts` | 20 concurrent `greet` calls must each get their own name |

## Run it locally

```bash
cd step-01-hello-world
npm install
npm run dev          # http://127.0.0.1:8787/mcp
```

In a second terminal, open the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
```

Choose **Streamable HTTP**, enter `http://127.0.0.1:8787/mcp`, click **Connect**, then **Tools**, then **List Tools**.

## Test

```bash
npm test             # Vitest inside the Workers runtime (workerd)
npm run typecheck    # wrangler types && tsc
```

- Run the tests from PowerShell or GitHub Desktop's terminal, not Git Bash. Git Bash passes a lowercase `c:` path, Vitest then loads its runner twice, and every test fails with "Cannot read properties of undefined (reading 'config')".
- The first test in a run takes about 7 seconds while workerd starts, so `testTimeout` is 30 seconds.

## Deploy

1. One time only: give the Cloudflare account a `workers.dev` subdomain (dashboard, **Workers & Pages**).
2. Log in with `npx wrangler login`, and check the account with `npx wrangler whoami`.
3. Run `npm run deploy`.
4. The MCP URL is `https://learn-mcp-step-01.<subdomain>.workers.dev/mcp`. Put it on the first line of this file.

There is no auth until step 4, so anyone with the URL can call the two tools.

## Decisions and gotchas

- **Test pool.** `@cloudflare/vitest-pool-workers` is deprecated and was renamed `@cloudflare/vitest-plugin`. This step uses the new name (1.10.2) with Vitest 4.1.12, because the plugin doesn't support Vitest 5 yet.
- **Host header.** The handler rejects requests without a valid `Host` header (403, to block DNS rebinding), so the test sends `host: localhost`. Real clients always send it.
- **Errors.** An unknown time zone returns a recoverable `isError` result that names the bad value, not a thrown error.
- **Module-level server.** I tried a single shared `McpServer`: 2025-era requests failed with HTTP 500, because a server can be connected to only one transport at a time. The test catches this.

## Reflection

<!-- Three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own. -->

- What I learned: a remote MCP server can be fully stateless — one handler created at startup, a fresh McpServer per request, no session ID — and the same /mcp URL works in both Claude and ChatGPT.
- What was hard, and how I got past it: right after registering my new workers.dev subdomain every request failed with a TLS handshake error; the HTTPS certificate was still being issued, so I waited about 10 minutes and tested again with curl before connecting the clients.
- What I will learn next on my own: how tool descriptions, schemas and annotations change which tool the model picks (Step 02).
