# Browser check log (level 3), step 18 production, 23 Dec 2026

Driver: an agent in Claude's built-in browser, on chatgpt.com, connector "mcp 18" (production). I signed in; the agent never typed a password.

| # | Prompt (typed by the agent) | Tool / screen ChatGPT opened | What the screen showed | Oracle (company B) | Result | Screenshot |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | "Who am I signed in as? Then chart our sales by month from 2026-10-01 to 2026-11-30." | `who_am_i`, then the sales chart | don, saadatbbaig43+enterprise@gmail.com, company "don (personal)", admin. Oct 2026 PKR 502,900 (13 orders, 468 units); Nov 2026 PKR 480,520 (12, 516); total PKR 983,420, 25 orders, 984 units | Oct 502,900.00 / 13 / 468; Nov 480,520.00 / 12 / 516 | match | [chatgpt-sales-oct-nov.jpg](chatgpt-sales-oct-nov.jpg) |
| 2 | "Show me the orders placed on 2026-10-31, and then the orders placed in December 2026." | `list_orders` twice | 31 Oct: 1 order, INV-1109, Crescent Builders, Islamabad, 3 lines, PKR 16,610 | 1 order, INV-1109, PKR 16,610.00 | match | [chatgpt-orders-oct31.jpg](chatgpt-orders-oct31.jpg) |
| 3 | (same message) | orders table widget, 2026-12-01 to 2026-12-31 | "0 matching orders worth PKR 0 · showing 0", "No orders match these filters." | 0 orders | match | [chatgpt-orders-december-empty.jpg](chatgpt-orders-december-empty.jpg) |

Console: no message mentions the server (`saadat-mcp`). The errors in the tab (404s, "Ignored unknown DIL props on <box>") come from ChatGPT's own page.

Note: ChatGPT also writes its own summary of the tool result; the figures above were checked in both the widget and ChatGPT's text, and they agree.
