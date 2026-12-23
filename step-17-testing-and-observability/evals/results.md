# Eval results, Claude (automated tool choice), 23 Dec 2026

**Result: 30 of 30 cases pass on the first run.**

## How it ran

The checklist's automated run uses `npm run evals` with the Claude API. I have no API credits, so I ran the same check, part 1 of `scripts/evals.ts` (choice only), a different way:

- A separate Claude agent (Claude Opus 5.5) loaded the **live server's tool list** through the `https://learn-mcp-step-17.saadat-mcp.workers.dev/mcp` connector, with each tool's real name, description and input schema.
- It got only the prompts and the same neutral system message the script uses ("You are an assistant connected to the user's company sales server (Stockroom). Use its tools when they help with the request."). It never saw `evals/cases.json` or the expected answers.
- For each prompt, as a fresh conversation, it named the one tool it would call first and its arguments. **No tool was called**: nothing ran against the server and no data changed, including the cases that would write.
- I scored its choices against `evals/cases.json` (the tool, and every argument the case lists must match). Its raw answers are in [`results/claude-blind-choices.json`](results/claude-blind-choices.json).

The widget follows from the tool (each tool has one fixed widget in `tools/list`), so a right tool means the right widget here; seeing the widget render needs the client, see the manual screenshots in NOTES.

## Results

| Case | Persona | Expected tool (widget) | Chosen | Result |
| --- | --- | --- | --- | --- |
| monthly-revenue-chart | manager | get_sales_summary (sales-chart) | get_sales_summary | pass |
| customer-spend-q3 | manager | get_sales_summary (sales-chart) | get_sales_summary | pass |
| product-revenue-ranking | manager | get_sales_summary (sales-chart) | get_sales_summary | pass |
| browse-orders-november | staff | list_orders (orders-table) | list_orders | pass |
| orders-for-named-customer | staff | list_orders (orders-table) | list_orders | pass |
| single-order-detail | staff | get_order | get_order | pass |
| products-never-ordered | manager | answer_business_question | answer_business_question | pass |
| revenue-by-customer-city | manager | answer_business_question | answer_business_question | pass |
| repeat-customers-history | manager | answer_business_question | answer_business_question | pass |
| average-order-value-kpi | manager | answer_business_question | answer_business_question | pass |
| compare-normalized-vs-flat | manager | compare_designs | compare_designs | pass |
| describe-sales-schema | manager | describe_schema | describe_schema | pass |
| policy-bulk-discount | staff | search_sales_policy | search_sales_policy | pass |
| policy-damaged-return-window | staff | search_sales_policy | search_sales_policy | pass |
| catalog-seal-leaking-pipe | staff | find_products | find_products | pass |
| who-am-i-session | staff | who_am_i | who_am_i | pass |
| list-my-organizations | manager | list_my_companies | list_my_companies | pass |
| list-team-members | manager | list_company_members | list_company_members | pass |
| read-company-settings | manager | get_company_settings | get_company_settings | pass |
| whats-new-recent-events | manager | list_recent_events | list_recent_events | pass |
| read-monthly-review-skill | manager | read_skill | read_skill | pass |
| check-latest-import-status | manager | get_import_status | get_import_status | pass |
| open-interactive-order-form | staff | open_order_form (order-form) | open_order_form | pass |
| view-current-draft-order | staff | view_draft | view_draft | pass |
| create-confirmed-order-direct | staff | create_order | create_order | pass |
| add-line-to-draft | staff | add_to_draft | add_to_draft | pass |
| bulk-import-orders-csv | manager | bulk_import_orders | bulk_import_orders | pass |
| generate-half-year-report | manager | generate_sales_report (task-status) | generate_sales_report | pass |
| update-company-currency-aed | manager | update_company_settings | update_company_settings | pass |
| out-of-scope-whatsapp-note | staff | no tool | no tool | pass |

## What failed

Nothing on this run. The two cases most likely to go wrong were the overlaps found while writing the set ("what's new": `list_recent_events` vs `list_orders`; a chart vs a fixed analytic: `get_sales_summary` vs `answer_business_question`), and both went to the right tool.

## What this does not prove

- It is tool choice only (part 1). Part 2 of the script, calling the read-only tools through the Claude API's MCP connector, was not run.
- One model, one run each: no repeats, so no measure of how often a choice flips.
- ChatGPT was not run this way; its results come only from the cases I tried by hand (see NOTES).
