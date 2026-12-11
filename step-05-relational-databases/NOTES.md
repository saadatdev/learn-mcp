Live /mcp URL: https://learn-mcp-step-05.saadat-mcp.workers.dev/mcp

# Step 05 notes: relational databases

## Normalizing the flat sales, one form at a time

The starting point is `staging.flat_sales` (migration `0001`): a year of the demo company's sales as one spreadsheet, 303 rows, one row per order line. Every row repeats the customer's name, email and city and the product's name, category and price. `npm run db:anomalies` shows what goes wrong with that design:

- **Update anomaly.** Bilal Hardware Store's city is on 54 rows, so a move needs 54 changes. Ayesha Traders already has two cities, and "Hex nut M8" has two category spellings (`Fastners`).
- **Insert anomaly.** A new product can't be added until someone orders it, because every row must be an order line.
- **Delete anomaly.** Deleting the only pipe wrench sale also deletes its price. Deleting Lucky Electric's only order deletes their email and city.

Each normal form is one migration, and each one reads the table the one before it built. All three are in `db/migrations/`.

### 1NF: one value per cell (`0002_first_normal_form.sql`)

**The rule.** Every cell holds one value, every row has the same columns, and a key identifies each row.

**What breaks it.**
- Six rows put two products in one cell: `product_name`, `category`, `unit_price` and `quantity` hold lists. Row 6 (INV-1004) is an example: `'Steel hex bolt M8x50 (box of 100), Switch socket 13A'` at `'1450, 650'`, quantity `'3, 23'`.
- `unit_price` and `quantity` are text, so they can't be added up.
- The only key is the spreadsheet's row number, which says nothing about the sale.

**The fix.** `staging.sales_1nf` has one row per product per order.
- `string_to_array` and `unnest` take each list apart side by side.
- Prices become `numeric(12,2)` and quantities become `integer`.
- The key is `(org_id, order_no, product_name)`: no order lists a product twice.
- 303 rows become **309 lines**: each of the six double rows became two.

### 2NF: every column depends on the whole key (`0003_second_normal_form.sql`)

**The rule.** The table is in 1NF, and every non-key column depends on the whole key, not part of it.

**What breaks it.** With the key `(org_id, order_no, product_name)`, ask what each column needs:

| Column | Depends on | So it belongs in |
| --- | --- | --- |
| `order_date`, `customer_name`, `customer_email`, `customer_city` | the order alone | `orders_2nf` |
| `category` (and the catalog price) | the product alone | `products_2nf` |
| `quantity`, `unit_price` | the order **and** the product | `order_lines_2nf` |

**The fix.** Three tables, each keyed by what its facts depend on. Foreign keys include `org_id`, so a line can only point at an order and a product of its own company.

The new `products_2nf` key allows one category per product, so it refused the two `Fastners` rows. The key found the typo. The migration corrects the spelling before it moves the data. The catalog price is the price on each product's latest sale, because the spreadsheet had no catalog.

### 3NF: nothing depends on a non-key column (`0004_third_normal_form.sql`)

**The rule.** The table is in 2NF, and no column depends on another non-key column. Every fact depends on the key, the whole key and nothing but the key.

**What breaks it.**
- In `orders_2nf`, `customer_name` and `customer_city` depend on the customer (`customer_email`), not on the order. The chain order → customer → city is why Ayesha Traders' city is on each of their orders, and why two orders after their move still say Lahore. The fix is a `customers` table.
- In `products_2nf`, `category` is a thing in its own right. It must be spelled one way, it can be renamed once, and it can exist before it has products. The fix is a `categories` table.

**The fix.** These are the final tables in the `public` schema: `categories`, `customers`, `products`, `orders` and `order_items`.
- Customers are found by email.
- Ayesha's city had to be decided. We took the city on their latest order: Islamabad.
- The migration ends by checking that `order_items` has the same 309 lines and the same revenue, **Rs 4,120,050**, as the 1NF table. If either differs, the whole migration rolls back.

### The copy on purpose: `order_items.unit_price`

`unit_price` looks like a copy of `products.list_price`, and a strict reading of 3NF would drop it and look the price up. We keep it on purpose, because it is a different fact: **the price agreed on the day of the sale**.

The steel hex bolt sold for Rs 1,450 until July and lists at Rs 1,600 now. If order lines looked up the catalog, then every old invoice, every past month's revenue and every customer's history would change the day the list price changed. A sale is a historical record, so it keeps its own price. A test raises the list price and checks that no past total moves.

## The company in every key (book lesson 19.7)

Every row has an `org_id`: the company (tenant) from step 4. The sample data belongs to the demo company `org_demo`, which doesn't exist in the sign-in database, so nobody can sign in to it.

- **Primary keys start with the company:** `(org_id, customer_id)`, `(org_id, order_id)`, and `(org_id, order_id, product_id)` for a line. Two companies can each have a customer 1.
- **Foreign keys include the company:** `(org_id, customer_id) REFERENCES customers (org_id, customer_id)`. An order of company A that names company B's customer 3 looks for the row (A, 3), finds none, and Postgres refuses it (error 23503). A row can't point at another company's row even if the code has a bug.
- **Natural keys are unique per company:** `UNIQUE (org_id, email)`, `UNIQUE (org_id, order_no)`, `UNIQUE (org_id, name)` for products and categories.

## Constraints

| Kind | Where | What it stops |
| --- | --- | --- |
| `NOT NULL` | every column | an order without a date, a line without a price |
| `CHECK` | `quantity > 0`, `list_price >= 0`, `unit_price >= 0` | zero quantities, negative prices |
| `CHECK` | names and cities: not empty, no stray spaces | `' Tools'` becoming a second category |
| `CHECK` | email: lower case, shaped like `a@b.c` | `Sales@X.com` and `sales@x.com` as two customers |
| `UNIQUE` | email, order number, product and category name (per company) | duplicate customers, orders and products |
| `PRIMARY KEY` on `order_items` | `(org_id, order_id, product_id)` | the same product twice on one order |
| `ON DELETE CASCADE` | `order_items` → `orders` | orphan lines. Deleting an order removes its lines and nothing else, so the product and the customer stay (the delete anomaly is fixed) |
| foreign key, no cascade | `orders` → `customers` | deleting a customer who still has orders |

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "is sold as"

    categories {
        text org_id PK "the company"
        integer category_id PK
        text name UK "unique per company"
    }
    customers {
        text org_id PK "the company"
        integer customer_id PK
        text name
        text email UK "unique per company, lower case"
        text city
    }
    products {
        text org_id PK, FK "the company"
        integer product_id PK
        integer category_id FK "(org_id, category_id)"
        text name UK "unique per company"
        numeric list_price "today's price, >= 0"
    }
    orders {
        text org_id PK, FK "the company"
        integer order_id PK
        text order_no UK "unique per company"
        integer customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        text org_id PK, FK "the company"
        integer order_id PK, FK "(org_id, order_id), cascade"
        integer product_id PK, FK "(org_id, product_id)"
        integer quantity "> 0"
        numeric unit_price "price on the day: a copy on purpose"
    }
```

## Seeding your own company

The tools (prompt 6) show only your company's rows, so copy the sample data into your company:

1. Sign in once to the server, which creates your personal company:
   - for `dev`: the local server (`npm run dev`), for example with the MCP Inspector;
   - for `step`: the deployed server, from Claude or ChatGPT.
2. Run `npm run db:seed -- dev --email you@example.com`, or `step` in place of `dev`.

The script looks up your company in the matching sign-in database:
- `dev` pairs the `step-05-dev` branch with the local D1;
- `step` pairs the `step-05` branch with the deployed D1.

It then copies the five tables, and the company's rows of the flat spreadsheet (so `compare_designs` has something to compare), in one transaction. It keeps the IDs, which is safe because the company is part of every key. It refuses to copy into a company that already has data, so running it twice is harmless. If you belong to more than one company, it lists them; run it again with `--org <id>`.

## Check it yourself

```sql
-- Each customer's city is stored once.
SELECT name, city FROM customers WHERE org_id = 'org_demo' ORDER BY name;

-- The price on the day vs today's price.
SELECT o.order_date, i.unit_price, p.list_price
  FROM order_items i
  JOIN orders o   ON o.org_id = i.org_id AND o.order_id = i.order_id
  JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
 WHERE i.org_id = 'org_demo' AND p.name LIKE 'Steel hex bolt%'
 ORDER BY o.order_date;
```

## How to run

From this folder, with Node 24+:

```powershell
npm ci
copy .dev.vars.example .dev.vars     # BETTER_AUTH_SECRET and the local values
copy .env.neon.example .env.neon     # Neon owner URLs for migrations and the test branch
npm run auth:migrate:local           # sign-in tables in the local D1
npm run db:migrate:dev               # business tables on the step's dev branch
npm run typecheck
npm test                             # needs TEST_DATABASE_URL
npm run dev                          # then sign up at http://localhost:8787 and open /mcp in the MCP Inspector
npm run db:seed -- dev --email <your sign-in email>   # demo data for your company, after you sign up
```

**Deploy:** the first deploy is `npx wrangler deploy --secrets-file <a file outside the repo>` (deleted afterwards), because the Worker must exist before a secret can be set. After that it's `npm run deploy`, plus `npm run auth:migrate:remote` and `npm run db:migrate:step` when the schema changes.

## Deploy and what I saw

- **Fresh branch.** `npm run db:migrate:step` applied all four migrations to the untouched `step-05` branch, which proves they run cleanly from empty. The auth tables went to the new D1 database with `wrangler d1 migrations apply learn-mcp-step-05-auth --remote`.
- **First deploy with secrets.** As in step 04, the Worker requires its secrets before it exists, so the first deploy used `npx wrangler deploy --secrets-file <file>` with `BETTER_AUTH_SECRET` and `DATABASE_URL` (the **pooled** string for step-05), from a temporary file kept outside the repo and deleted afterwards. `/mcp` without a token answers `401` with the discovery header.
- **Seeding.** After signing up on the deployed server, `npm run db:seed -- step --email <me>` copied the demo data into my own company: 5 categories, 12 customers, 17 products, 121 orders, 309 order lines and the 303 flat rows.
- **In Claude:** `describe_schema` explained the 5-table 3NF design and primary/foreign keys (`claude.png`), and `answer_business_question` with `top_products` and top customers returned my company's top five by revenue, led by "Emulsion paint white 4L" (Rs 753,600) and "Copper wire 2.5mm" (Rs 736,000) (`claude-2.png`).
- **In ChatGPT:** connected `https://learn-mcp-step-05.saadat-mcp.workers.dev/mcp` over OAuth — asked *"What were my top products?"* (returned the same revenue-ranked products led by "Emulsion paint white 4L" at Rs 753,600 and "Copper wire 2.5mm" at Rs 736,000, `chatgpt.png`) and *"Explain my Stockroom sales database schema..."* (explained all 5 normalized tables and 3NF design, `chatgpt-2.png`).
- **Neon security note.** Early in this step I pasted a connection string into a chat by mistake. I reset the `neondb_owner` password on every branch (each branch keeps its own copy of the role, so resetting one branch doesn't fix the others), then put the new strings only in the git-ignored `.dev.vars` and `.env.neon`.
- **`channel_binding`.** Neon's strings include `channel_binding=require`, but `pg` ignores it in a URL, and in a Worker it can't work (the Workers TLS socket doesn't expose the server certificate SCRAM-SHA-256-PLUS needs). The strings now use `sslmode=verify-full`; the Node scripts turn channel binding on, where it works.

## Practice answers

Not done for this step (practice questions are ungraded).

## Reflection

- What I learned: normalizing one form at a time makes each anomaly visible — the multi-product cells (1NF), the misspelt category (2NF) and the customer with two cities (3NF) — and putting `org_id` in every primary and foreign key makes a cross-company reference impossible at the database level, not just in my queries.
- What was hard, and how I got past it: getting the Neon connection strings right — branches I thought existed didn't, placeholders were left in `.env.neon`, and a leaked password was still valid on the new branches; I created the missing branch, reset the password on every branch and wrote each string to the right file with only host names checked.
- What I will learn next on my own: row-level security and a least-privilege database role through Hyperdrive (step 06), so the company filter is enforced by Postgres itself.
