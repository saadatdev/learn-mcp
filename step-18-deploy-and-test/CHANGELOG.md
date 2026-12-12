# Changelog

What changed for people using the Stockroom sales server, newest first. The version is the server's (`src/server.ts`), which clients see. The release steps are in [RELEASE.md](RELEASE.md).

## 0.18.0 (2026-12-13, not yet released)

- **Two environments.** Production is `learn-mcp-step-18`, and staging is `learn-mcp-step-18-staging`, a separate Worker with its own sign-in database, settings cache, Neon branches, queues and Workflow. Every release goes to staging first.
- **The server's name is now the Worker's name,** so a client connected to staging shows `learn-mcp-step-18-staging`.
- **Clients must connect again** to the step 18 URL. A token issued for an earlier step's URL is for another server (another audience).
- **No change to tools, inputs or results.** No new migration: D1 0001 and 0002, Neon 0001 to 0015.
