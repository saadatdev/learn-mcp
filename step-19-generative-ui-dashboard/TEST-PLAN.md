# Cross-client test plan (step 19)

The same prompts, run in **claude.ai**, **Claude Desktop** and **ChatGPT** (custom MCP server, in ChatGPT Plugins), against the **production** server: https://learn-mcp-step-19.saadat-mcp.workers.dev/mcp. Step 19 has no staging server: run the ★ rows against production after each deploy. Rows 30 to 34 cover the step 19 dashboard (`show_dashboard`).

The three hosts don't behave the same. They differ in how they show widgets, whether they support form elicitation, how they confirm writes and how they pick tools. So each host gets its own column, and a row passes only in the host where you saw it pass.

## Setup (once per release)

- **Connect fresh in each host** after a deploy that changes scopes, the origin or tools. A connection made to an earlier step's server doesn't work here: the token's audience is the server's URL.
- **Users:**
  - **user 1** (shared tier, admin of their own company) in claude.ai and Claude Desktop. Desktop uses the same account as claude.ai, so it shares that connection.
  - **user 2** (enterprise tier, admin) in ChatGPT.
  - Seed both companies first (HANDOFF.md).
- **For a row,** start a new chat, paste the prompt, and check three things: the tool that ran, the result, and the widget where there is one.
- **Mark each cell:**
  - ✅ as expected
  - ⚠️ worked, with a difference worth noting
  - ❌ wrong
  - — not run
- **Screenshots** of the rows you show in NOTES.md: `claude-*.png`, `claude-desktop-*.png`, `chatgpt-*.png`, cropped of anything private.
- **In a second terminal,** while you test: `npx cf observability tail --worker learn-mcp-step-19`. Every tool call shows as one `tool_call` line with its outcome.

## Tools and widgets

| # | Prompt | Expect (tool → result) | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|---|
| 1 ★ | Who am I, and which company am I working in? | `who_am_i` → your name, email, company, role `admin` | | | |
| 2 | Which companies do I belong to? | `list_my_companies` → your company, marked current | | | |
| 3 | List the members of my company. | `list_company_members` → you, as admin | | | |
| 4 ★ | Show my 10 most recent orders. | `list_orders` → 10 rows, newest first; **orders-table widget** (sortable table) | | | |
| 5 | Show me the details of order INV-1121. | `get_order` → its lines, customer, total | | | |
| 6 ★ | Chart our monthly sales for 2026. | `get_sales_summary` → monthly totals; **sales-chart widget** | | | |
| 7 | Which product category sold best last quarter? | `answer_business_question` (or `get_sales_summary`) → a figure from the data | | | |
| 8 | Describe our database schema. | `describe_schema` → tables and columns, read only | | | |
| 9 | Compare the flat and normalised designs of our sales data. | `compare_designs` → the step 5 comparison | | | |
| 10 ★ | What is our policy on returns after 30 days? | `search_sales_policy` → a cited rule (document and line), or an honest "not found" | | | |
| 11 | Find products for cleaning a warehouse floor. | `find_products` → products matched by meaning | | | |
| 12 | Open the order form. | `open_order_form` → **order-form widget**; fill one line and submit it from the widget | | | |
| 13 | Create an order for 2 of our cheapest product for our first customer. | `create_order` → saved, with an order number; it appears in row 4's list | | | |
| 14 | Add 3 of any product to my draft, then show my draft. | `add_to_draft`, `view_draft` → the draft with one line | | | |
| 15 | Submit my draft as an order. | `submit_draft` → an order is created and the draft is emptied | | | |
| 16 | Clear my draft. | `clear_draft` → **confirmation** first (a form in Claude, "confirmation needed" in ChatGPT); nothing is cleared until you confirm | | | |
| 17 | Import these orders: *(paste 3 lines from `samples/orders-import.csv` with its header)* | `bulk_import_orders` → queued, with an import ID | | | |
| 18 | How is my import going? | `get_import_status` → finished, 3 imported | | | |
| 19 ★ | Generate our 2026 sales report. | `generate_sales_report` (a task) → **task-status widget**; it asks you to approve; approve it, and the report finishes | | | |
| 20 | Start a sales report for November, check its status, then cancel it. | `start_sales_report`, `get_report_status`, `cancel_sales_report` (confirmation) → cancelled | | | |
| 21 | Approve the report that is waiting. | `approve_report` → published (admin only) | | | |
| 22 | What happened in my company recently? | `list_recent_events` → the orders and imports above | | | |
| 23 | Show me our company settings. | `get_company_settings` → currency, limits | | | |
| 24 ★ | Change our reporting currency to USD. When asked to confirm, first type UPDATED, then UPDATE. | `update_company_settings` → the wrong word changes nothing, `UPDATE` saves it; set it back to PKR afterwards | | | |
| 25 | Set our monthly revenue target in the playbook to 5,000,000. | `update_company_playbook` → confirmation, then saved | | | |
| 26 | Add this as our "Delivery" policy: *(two numbered rules)* | `add_policy_document` → saved; row 10's search can find it | | | |
| 27 | Invite test-invitee@example.com as a member. | `invite_member` → an invitation link (no email is sent) | | | |
| 28 | Remove test-invitee@example.com from the company. | `remove_member` → confirmation, then removed | | | |
| 29 | Use the monthly-sales-review skill for November. | skill (`read_skill` or the host's skill support) → review, chart and checklist from the playbook | | | |
| 30 ★ | How did we do last quarter? Show headline KPIs, a monthly chart, and top products. | `show_dashboard` (`last_quarter`) → **dashboard widget** with `KpiCards`, `BarChart` (month), and `DataTable` (`top_products`) | | | |
| 31 ★ | What is in my draft order, and is my latest sales report ready? | `show_dashboard` → **dashboard widget** combining `draft` (Durable Object) and `report` (Workflow/Neon) | | | |
| 32 | *(On the dashboard widget)* Click another period button (e.g. `Last year`). | `show_dashboard` re-runs with the same layout and new period; `updateModelContext` updates the model on follow-up questions | | | |
| 33 | Let me enter an order and see this month's sales KPIs together. | `show_dashboard` (`this_month`) → `kpis` + `order_form` inside the **dashboard widget**; submitting an order calls `create_order` and stays server-checked | | | |
| 34 | Show my pending bulk imports on a dashboard. | `show_dashboard` (`imports`) → admin sees latest import status; a regular member gets `not_allowed` with `data: null` | | | |

## Cross-host behaviour

| # | Check | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|
| H1 | The widget follows the host's light and dark theme | | | |
| H2 | Destructive tools: a form with "type the word" (elicitation), or the two-call fallback | | | |
| H3 | A read-only question never asks for confirmation (rows 1 and 4) | | | |
| H4 | The untrusted-data note appears under `list_orders` results | | | |
| H5 | After a deploy that changes tools, the new tool list shows (reconnect if needed) | | | |
| H6 ★ | **Tenant isolation:** user 2 (ChatGPT) asks for "order INV-1121" and "my company's members" and sees only their own company, never user 1's | | | |

## Record

| Date | Environment and version (`npm run release -- status`) | Who ran it | ❌ and ⚠️ rows, and what was done |
|---|---|---|---|
| | | | |
