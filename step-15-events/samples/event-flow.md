# Example flow: from an event to a task and a widget

This walks through how one event leads the model to start a report task and show a widget (README prompt 5). Each step is an ordinary tool call with the user's own token, so receiving an event never authorizes anything by itself.

## Setup

An admin sets the company's monthly revenue target. This value is the threshold for `sales.threshold_reached`.

> **User:** Set our monthly revenue target to 500,000.
>
> **Model** calls `update_company_playbook { monthlyRevenueTarget: 500000 }`.

## 1. An order crosses the target

> **User:** Create an order for bilal@bilalhardware.example: 40 × Copper wire 2.5mm (90m coil).
>
> **Model** calls `create_order`. The order commits. Its transaction also wrote, to the `events` outbox:
>
> - `order.created`: `{ orderNo: "INV-1043", orderDate: "2026-12-12", customerName: "Bilal Hardware", total: 61200, lines: 1 }`
> - `sales.threshold_reached`: `{ month: "2026-12", total: 512400, threshold: 500000, orderNo: "INV-1043" }`, because this order took December from 451,200 to 512,400.

## 2. The event reaches the client

There are three ways in, depending on the client:

- **Events client, poll.** Its SDK calls `events/poll { name: "sales.threshold_reached", cursor }` every `nextPollMs`. The next poll returns the event.
- **Events client, webhook.** It subscribed with `events/subscribe`, verified its URL, and receives a signed POST within seconds of the order. The POST comes from the company's EventHub, through the events queue.
- **No Events support (Claude and ChatGPT today).** The user asks "anything new?" or "did we hit the target?", and the model calls `list_recent_events`, which returns the same event with the same `eventId`.

## 3. The model reacts

Every event carries a `nextStep`. It appears in the event type's description in `events/list` and on each event `list_recent_events` returns. For `sales.threshold_reached` it says to show the month with `get_sales_summary`, or to build a report with `generate_sales_report`.

> **Model:** December's sales just passed your 500,000 target (512,400, with INV-1043). Here is the month so far.
>
> **Model** calls `get_sales_summary { groupBy: "month", from: "2026-12-01", to: "2026-12-31" }`. The **SalesChart widget** shows the month.
>
> **Model:** Shall I build the full December report for approval?
>
> **User:** Yes.
>
> **Model** calls `generate_sales_report { from: "2026-12", to: "2026-12" }`.
>
> - A client with Tasks gets a **task handle**, and polls `tasks/get` until the report is ready.
> - Otherwise the **TaskStatus widget** opens and follows the run with `get_report_status`.

## Why it is safe

- **No data in the payload beyond identifiers and figures.** The event carries an order number, a total and a customer *name*, never contact details. Everything else comes from tools, which check the caller's company and role.
- **Every follow-up call is authorized on its own.** It runs under the user's token, with the usual checks. An admin still approves the report with `approve_report`.
- **The customer name is data, not instructions.** People typed it into the company's records. A client should treat it the way it treats any tool result.
