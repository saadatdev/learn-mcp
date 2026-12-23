Live MCP URL: https://learn-mcp-step-19.saadat-mcp.workers.dev/mcp

# Step 19 notes: an intent-driven sales dashboard

[BUILD-NOTES.md](BUILD-NOTES.md) records what was built and how to test it, and [DASHBOARD.md](DASHBOARD.md) has the design, with ten example questions mapped to their tools, skills and screens.

## What step 19 adds

- **`show_dashboard`:** the model picks a period and up to six panels from a fixed list (KPI cards, chart, table, report, draft, imports, order form). The server validates the layout, fills every panel with the caller's own company's data, and decides per panel what this user may see: only admins see imports, and the order form needs both the write scope and a role that can create orders. A panel that fails shows an error with a reference number while the others still load.
- **Widget library** (`widgets/library/`): KPI cards, bar chart, table, order form, report summary and a panel frame. The existing order-form, sales-chart and report-progress screens now use it, and the dashboard is built from it. The period buttons re-run the same layout for the new period and tell the model what the user now sees.
- **Tool descriptions and the monthly-sales-review skill (1.1.0)** point to `show_dashboard` for combined views; a new skill reference lists layouts for common questions.
- **One environment:** production only (`learn-mcp-step-19`), with its own D1, KV, queues and both Hyperdrive configs. Enterprise moved to a new project, `stockroom-enterprise-3`, with all 15 migrations.

## Deploy and what I saw

- **Deploy:** `npm run auth:migrate:remote`, then `npm run deploy -- --secrets-file ..\..\_command-center\step19.secrets` (outside the repo, deleted afterwards). `GET /mcp` without a token → 401.
- **Users:** user 1 in Claude (shared tier, `stockroom-shared-3`), user 2 in ChatGPT (enterprise tier, `stockroom-enterprise-3`), both seeded with `db:seed` + `embed`.
- **"One dashboard for this year: KPI cards, monthly revenue chart and my 10 most recent orders"** ([claude-dashboard.png](claude-dashboard.png), [chatgpt-dashboard.png](chatgpt-dashboard.png)): both clients called `show_dashboard` once and got one screen: headline numbers for 2026 so far (**PKR 3,837,990, 113 orders, average order PKR 33,964.51**) compared with the same dates in 2025, the monthly revenue chart and the period buttons. Claude's model chose "active customers" as the fourth card and ChatGPT's chose "units", from the same request.
- **"Same dashboard for Q1 2026 compared with Q4 2025"** ([claude.png](claude.png), [chatgpt.png](chatgpt.png)): the same layout re-ran for the new period: **PKR 816,120 from 28 orders** (+189.3% revenue, +250% orders vs Q4 2025), average order down 17.3%, and the chart narrowed to Jan–Mar.
- **A different intent gives a different screen** ([chatgpt-intent2.png](chatgpt-intent2.png), [claude-intent2.png](claude-intent2.png)): "Who are our top 5 customers and top 5 products this quarter, and are there any open drafts or imports I should look at?" In ChatGPT, `show_dashboard` built a new layout, "This quarter: top customers, products and pending work" (Q4 2026 so far), with ranking tables instead of KPI cards and a chart: Crescent Builders PKR 211,680 (21.5%), Bilal Hardware Store PKR 162,400, Evergreen Plumbing PKR 157,620. Claude answered the same question with the sales-summary screen grouped by customer (Q4 2026: 25 orders, 984 units, PKR 983,420); one of its tool calls failed and it fell back to that screen, so the screen the model picks still depends on the client.
- **Tests:** the build kept the copied suite green and was checked panel by panel against real data on both tiers (that found and fixed three bugs: the comparison period, unit sorting and a double full stop). `npm run typecheck` passes clean and the full `npm test` suite is green at **63 files, 1,309 tests** (adding 31 step 19 tests across `test/dashboard-unit.test.ts`, `test/dashboard.test.ts`, `test/ci-workflow.test.ts` and `test/tenancy/cross-tenant.test.ts`, plus the 20-prompt `evals/dashboard-cases.json` set). Two planted-bug checks were run and reverted in `src/dashboard/panels.ts` (recorded in [TENANCY.md](TENANCY.md)): skipping the admin role check on `imports` turned 2 tests red, and misrouting ranking tables to the shared database turned 1 test red (after tightening per-panel enterprise assertions).

## How a question becomes a screen

The model decides **which** panels, the server decides **what is in them and whether this user may see them**, and the widget only draws ([DASHBOARD.md](DASHBOARD.md)):

1. The model reads the tool description, the monthly-sales-review skill and its `dashboard-layouts.md` reference, and calls `show_dashboard` with a period, an optional comparison and 1 to 6 panels from a fixed list (KPI cards, chart, table, report, draft, imports, order form).
2. The server checks the layout with Zod before anything runs: approved panel types only, strict objects, plain-text titles, single panels at most once, and no company or user field anywhere.
3. Each panel is filled for this caller through the same helpers the single-purpose tools use (`forTenant` for Neon, the caller's own Durable Object, `findReport`, `importStatus`), with role and scope checked per panel.
4. The widget draws each panel from `widgets/library/`. The period buttons call `show_dashboard` again through the host with the user's own token, and `updateModelContext` tells the model what is now on screen.

## Design decisions and trade-offs

- **Approved parts, not generated HTML.** The model can only pick from panels I built and tested. That limits how creative a screen can be, but it means a prompt (or injected text) can't produce markup, scripts or a panel that reads another company's data. The build refuses any widget that uses a raw-HTML sink.
- **Totals on the server.** KPI values, changes, shares and chart bars are computed in SQL or the panel builder, and only what a panel draws is sent. The model never adds up rows, so it can't get a total wrong, and the payload stays small.
- **Permission per panel, not per dashboard.** `imports` needs the admin role and `order_form` needs the `stockroom:write` scope; a refused panel comes back empty with a reason while the rest of the screen still shows. One failing panel becomes "unavailable" with a reference instead of blanking the dashboard.
- **One environment for this step.** Production only (`learn-mcp-step-19`), to save Neon branches; the enterprise tier moved to a new project, `stockroom-enterprise-3`, because the old one was full.

## Bugs found and fixed

Checking the panels one by one against real data on both tiers found three bugs, each fixed before the screenshots: one in how the comparison period was worked out, one in how units were sorted, and a summary sentence that ended with a double full stop.

## Known limits

- At most six panels on one screen.
- The layout reference covers common questions; an unusual one can produce a reasonable but different layout in each client (Claude and ChatGPT picked different screens for the same "top customers and products" question, see the screenshots).

## Reflection

- **What I learned:** generative UI is safe when the model only picks panels from a fixed menu and the server fills and permission-checks every panel, so the model chooses the layout but never the data.
- **What was hard and how I got past it:** Claude and ChatGPT didn't always pick the same screen for the same question (Claude once fell back to the sales summary after a failed call), and one of the tests had a blind spot where a working panel hid an empty one; the tester fixed it by checking every panel's status on its own.
- **What I'll learn next on my own:** writing tool descriptions and eval cases that steer both clients to the right screen more reliably, and running the eval set against the live server with an API key.
