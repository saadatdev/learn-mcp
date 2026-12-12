# Changelog

What changed for people using the Stockroom sales server, newest first. The version is the server's (`src/server.ts`), which clients see. The release steps are in [RELEASE.md](RELEASE.md).

## 0.19.0 (2026-12-13, not yet released)

- **New tool: `show_dashboard`.** Ask an open question ("how did we do last quarter?", "show my pending imports and my draft") and the assistant composes a dashboard from approved panels: KPI cards with the change against the previous period or the same period last year, charts, tables, the newest sales report, your draft order, your newest import (admins) and an order form (users who may create orders). You can switch the period on the dashboard; the assistant is told what you now see.
- **The monthly-sales-review skill (1.1.0)** shows the month as one dashboard instead of three charts and a table, and lists layouts for other questions (`references/dashboard-layouts.md`).
- **Widgets share one library** (KPI cards, bar chart, table, order form, report summary), so they look and behave the same. The order form, sales chart and report screens look as before.
- **One environment.** Production is `learn-mcp-step-19`; step 19 has no staging Worker.
- **Clients must connect again** to the step 19 URL, and reconnect to see the new tool.
- No new migration: D1 0001 and 0002, Neon 0001 to 0015.

## 0.18.0 (2026-12-13, not yet released)

- **Two environments.** Production is `learn-mcp-step-18`, and staging is `learn-mcp-step-18-staging`, a separate Worker with its own sign-in database, settings cache, Neon branches, queues and Workflow. Every release goes to staging first.
- **The server's name is now the Worker's name,** so a client connected to staging shows `learn-mcp-step-18-staging`.
- **Clients must connect again** to the step 18 URL. A token issued for an earlier step's URL is for another server (another audience).
- **No change to tools, inputs or results.** No new migration: D1 0001 and 0002, Neon 0001 to 0015.
