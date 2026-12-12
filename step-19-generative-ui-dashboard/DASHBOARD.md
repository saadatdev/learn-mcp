# The intent-driven sales dashboard (step 19)

Stockroom's customers don't want to learn which of thirty-odd tools draws which screen. They ask a question, and the right screen appears. This file is the design behind `show_dashboard`: the brief, how a question becomes a screen, and the rules that keep it safe (README prompt 2).

## The brief

- **Who:** a member or admin of one Stockroom company, in Claude or ChatGPT.
- **What they ask:** open questions about how sales are going, and "show me" requests that combine views ("my draft and my report", "orders next to the numbers").
- **What they get:** one screen composed for that question from approved parts, filled with their own company's live data, which they can re-run for another period without asking again.
- **What they never get:** another company's data, a panel their role or their connection doesn't allow, HTML or script the model wrote, or numbers the model added up itself.

## How a question becomes a screen

```
user question
   │
   ▼
model ──(tool description, monthly-sales-review skill, dashboard-layouts.md)──► picks a layout
   │      show_dashboard({ period, compareTo, panels: [ {type: "kpis"}, {type: "chart", groupBy: "month"}, … ] })
   ▼
server (src/tools/show-dashboard.ts)
   1. Zod checks the layout: approved panel types only, strict objects, plain-text titles,
      1 to 6 panels, single panels at most once, no company or user field anywhere
   2. resolves the period and the comparison (src/dashboard/period.ts, UTC)
   3. fills each panel for THIS caller (src/dashboard/panels.ts), through the same helpers
      as the single-purpose tools: forTenant for Neon, the caller's own Durable Object,
      findReport and importStatus; role and scope are checked per panel
   4. returns structured content (dashboardOutputSchema) + a short text summary
   ▼
host shows widgets/dashboard.tsx (ui://stockroom/dashboard.<hash>.html)
   - draws each panel with a part from widgets/library/
   - period buttons call show_dashboard again (same layout, new period) through the host,
     with the user's own token, then updateModelContext tells the model what is on screen
```

The model decides **which** panels; the server decides **what is in them** and **whether this user may see them**; the widget only draws (book lesson 20.10, generative UI with approved parts).

## The panel library

| Panel type | What it shows | Data source | Who sees it | Library part |
| --- | --- | --- | --- | --- |
| `kpis` | 1 to 4 of revenue, orders, units, average order, active customers, with change | `SUMMARY_TOTALS_SQL` for the period and the comparison | everyone | `KpiCards` |
| `chart` | trend by month, or ranking by product or customer | `SUMMARY_SQL` | everyone | `BarChart` |
| `table` | orders (with customer/product filters), top products, top customers with share | `ORDER_PAGE_SQL`, `SUMMARY_SQL` | everyone | `DataTable` |
| `report` | the newest sales report: stage, totals, top products | `findReport` | own reports; admins all | `ReportSummary` |
| `draft` | the user's draft order | the user's `UserState` Durable Object | the user only | lines list |
| `imports` | the newest bulk import's progress | `importStatus` | admins only, else `not_allowed` | lines list |
| `order_form` | an order-entry form that saves through `create_order` | company customers and products | `stockroom:write` scope and an order-writing role, else `not_allowed` | `OrderForm` |

Table columns are fixed by the server per source; the model can't ask for a column (a customer's email, say). Charts carry one number per bar, totalled on the server.

## Ten example intents

What each one needs: the tool the model should call, the skill that guides it, and the screen the user sees. These are also the starting point for the tester's eval prompts (README prompt 5).

| # | The user says | Tool and arguments | Skill | Screen |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` `last_quarter`: kpis, chart by month, table of top_products | (layouts reference) | dashboard |
| 2 | "Give me a dashboard for this month" | `show_dashboard` `this_month`: kpis, chart by product, table of orders | (layouts reference) | dashboard |
| 3 | "Where are we against last year?" | `show_dashboard` `this_year`, `compareTo: same_period_last_year`: kpis, chart by month | (layouts reference) | dashboard |
| 4 | "Do the monthly review for November" | `show_dashboard` `from 2026-11-01 to 2026-11-30`: kpis, chart by product, top_customers, orders; then `get_sales_summary` by month for the trend if asked | monthly-sales-review + company-playbook | dashboard (+ chart) |
| 5 | "What's in my draft, and is my report ready?" | `show_dashboard`: draft, report | none | dashboard |
| 6 | "Show my pending imports" (admin) | `show_dashboard`: imports (a member gets `not_allowed`) | none | dashboard |
| 7 | "Let me enter an order and see this month's sales" | `show_dashboard` `this_month`: kpis, order_form | none | dashboard with form |
| 8 | "Chart revenue by month this year" | `get_sales_summary` `groupBy: month` (one chart on its own) | none | sales chart |
| 9 | "Show my orders from Ayesha Traders in November" | `list_orders` with customer and dates (one table on its own) | none | orders table |
| 10 | "I need to enter an order for Bilal Hardware" | `open_order_form` with the customer prefilled | none | order form |

Rows 8 to 10 are deliberately **not** dashboards: one view on its own stays with the simpler tool, and the tool descriptions say so in both directions.

## Rules the code enforces (and the tester should prove)

1. **Approved parts only.** Any panel type, field or title outside `dashboardInputSchema` is refused by Zod before the handler runs (practice question 13).
2. **The company comes from the token.** No input takes a company or user (strict objects; architecture rule 8). A widget call back is an ordinary `tools/call` with the user's own token (practice question 2).
3. **Text stays text.** Titles refuse angle brackets and control characters; the widget renders every string as React text; the build refuses raw-HTML sinks in `widgets/`, `widgets/shared/` and `widgets/library/` (practice question 3).
4. **Server-side permission per panel.** `imports` needs the admin role; `order_form` needs the `stockroom:write` scope and an order-writing role, re-checked by `create_order` on submit. A refused panel carries no data (practice questions 5 and 14).
5. **Totals on the server.** KPI values, changes, shares and chart bars are computed in SQL or the panel builder, and only what the panel draws is sent (practice question 7).
6. **One failure doesn't blank the screen.** A panel that throws becomes `unavailable` with a reference, logged as `dashboard_panel_error`.
7. **The model hears about changes.** After a period change in the widget, `updateModelContext` sends `describeChangedView` (practice question 15).
