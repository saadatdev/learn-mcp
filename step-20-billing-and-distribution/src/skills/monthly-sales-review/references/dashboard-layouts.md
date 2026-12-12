# Dashboard layouts for common questions

`show_dashboard` takes a period and 1 to 6 panels. Pick the fewest panels that
answer the question. These are good starting layouts; adapt them to what the
user actually asked.

| The user asks | `period` / `compareTo` | `panels` |
| --- | --- | --- |
| "How did we do last quarter?" | "last_quarter" / "previous_period" | "kpis"; "chart" by "month"; "table" of "top_products" |
| "Give me a dashboard for this month" | "this_month" / "previous_period" | "kpis"; "chart" by "product"; "table" of "orders" |
| "Where are we against last year?" | "this_year" / "same_period_last_year" | "kpis" (revenue, orders, average_order_value); "chart" by "month" |
| "Who are our best customers this year?" | "this_year" / "none" | "chart" by "customer", limit 10; "table" of "top_customers" |
| "Which products are selling best last month?" | "last_month" / "previous_period" | "chart" by "product"; "table" of "top_products" |
| "Show me Hassan Traders' orders this quarter" | "this_quarter" / "none" | "table" of "orders" with `customer: "Hassan"` |
| "What's in my draft, and is my report ready?" | any / "none" | "draft"; "report" |
| "Show my pending imports" (admin) | any / "none" | "imports" |
| "Let me enter an order and see this month's sales" | "this_month" / "none" | "kpis" (revenue, orders); "order_form" |
| "Monthly review" | "last_month" (or `from`/`to`) / "previous_period" | follow SKILL.md step 3 |

Rules the server enforces, so don't try to work around them:

- Only these panel types exist. If the user wants something else (a map, a
  forecast), say the dashboard can't show it and answer in text.
- "kpis", "report", "draft", "imports" and "order_form" may each appear once.
- "imports" is for admins; "order_form" needs a role and a connection that may
  create orders. For anyone else those panels come back "not_allowed": tell the
  user plainly, and don't call another tool to get round it.
- Customer and product filters work only on the "orders" table.
- A panel that comes back "unavailable" carries a reference: pass it on if the
  user reports a problem.
