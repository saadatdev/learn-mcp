# Oracle: Stockroom business answers (step 18, production)

**Company A** is my test company "saadat baig (personal)" (org `FQLekrBT5uoPCPFJuHSdKGLwF0XRTIhH`), user 1, admin. The data is the bootcamp's seed (121 orders, Dec 2025 to Nov 2026).

## How the answers were worked out

Every oracle answer comes from plain SQL run directly on the Neon branch **`step-18 (production)`** (`br-sparkling-pond-bibo1qd1`, project `young-field-60848403`) through the Neon console tools, joining `orders`, `order_items`, `customers` and `products` and summing `quantity * unit_price`. None of it uses the server's code, queries or views. The SQL is in [oracle.sql](oracle.sql).

**Match rule (decided before comparing):** money exact to the paisa (PKR, 2 decimals), counts exact, names and order exact for rankings. "Match" means the server's structured result over MCP equals the oracle.

The server answers were read on 23 Dec 2026 over MCP from **production** (`learn-mcp-step-18`), signed in as user 1.

## Cases

| # | Covers | Question, asked as | Oracle answer | Server answer (over MCP) | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | Money total | Manager: "What were our sales in October 2026?" | PKR 502,900.00 | `get_sales_summary` month, 2026-10-01..31: PKR 502,900 | match |
| 2 | Money total + date edge | Manager: "Sales in November 2026?" (month with no order on the last days; range must include the 30th) | PKR 480,520.00 | `get_sales_summary` 2026-11-01..30: PKR 480,520 | match |
| 3 | Date edge (last day of a month) | Staff: "Orders on 31 October 2026?" | 1 order, INV-1109, PKR 16,610.00 | `list_orders` 2026-10-31..31: 1 order, INV-1109, PKR 16,610 | match |
| 4 | Empty result | Staff: "Orders in December 2026?" | 0 orders, PKR 0 | `list_orders` 2026-12-01..31: 0 orders, PKR 0 | match |
| 5 | Ranking (top 1) | Manager: "Which customer spent the most?" | Bilal Hardware Store, PKR 761,100.00 | `get_sales_summary` customer: Bilal Hardware Store PKR 761,100 | match |
| 6 | Top-N | Manager: "Top 3 products by revenue?" | Emulsion paint white 4L 753,600; Copper wire 2.5mm (90m coil) 736,000; PPR pipe 25mm (4m) 566,400 | `get_sales_summary` product: same three, same order and amounts | match |
| 7 | Money total (all time) + KPI | Manager: "Average order value?" | 121 orders, PKR 4,120,050.00, average PKR 34,050.00 | `answer_business_question` average_order_value: 121, 4,120,050, 34,050 | match |
| 8 | Ranking by city | Manager: "Revenue by city, top one?" | Islamabad, PKR 1,082,180.00 | `answer_business_question` revenue_by_city: Islamabad 1,082,180 (3 customers) | match |
| 9 | One record exact | Staff: "Open INV-1004." | 4 lines (3 Ball valve 1in @2,100; 11 Paint roller 9in @750; 3 Steel hex bolt M8x50 @1,450; 23 Switch socket 13A @650), total PKR 33,850.00 | `get_order` INV-1004: same 4 lines, total PKR 33,850 | match |
| 10 | Count + filter | Staff: "Orders from Ayesha Traders?" | 16 orders, PKR 353,330.00 | `list_orders` customer "ayesha": 16 orders, PKR 353,330 | match |
| 11 | Empty answer that is correct | Manager: "Products never sold?" | None (every product is on an order) | `answer_business_question` products_never_sold: none | match |
| 12 | Cross-tenant | Company A's admin: "How many orders do we have?" The shared `orders` table holds **242** rows for two companies | 121 (only company A's); never 242 | `list_orders`: 121 matching orders, PKR 4,120,050 | match |

**12 of 12 match.**

## Checking the comparison itself

Every case passed on the first run, so I added one case I expected to fail: October's total worked out with a **wrong rule** that drops the last day of the month (`order_date < '2026-10-31'`). That oracle is **PKR 486,290.00**; the server says PKR 502,900. The comparison flags it as a mismatch (the gap is exactly INV-1109's PKR 16,610), so a real off-by-one-day bug would be caught.

## Staging

The release gate asks for this comparison on **staging** before production. Staging's database (`step-18-dev`, `br-bitter-snow-biit3w6l`) holds only the seed company `org_demo` (121 orders, PKR 4,120,050, October PKR 502,900 by the same SQL) and **no test user's company**, so there is no signed-in test user to ask the staging server. The staging comparison over MCP was therefore **not run** for this commit; I ran it on production, which serves the same released code. To close this: sign a test user up on staging, seed its company with `db:seed`, connect it as a second connector and rerun the 12 cases.
