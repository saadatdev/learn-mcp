Live MCP URL: https://learn-mcp-step-09.saadat-mcp.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

[HANDOFF.md](HANDOFF.md) has what was built prompt by prompt, the test runs, and what is
left to do by hand.

## Databases and resources

| What | Name | Notes |
|---|---|---|
| Worker | `learn-mcp-step-09` | deploys beside steps 1 to 8 |
| D1 (sign-in, tenant registry) | `learn-mcp-step-09-auth` | its own; starts empty, so users sign up and tiers are set again |
| Shared business database | Neon `step-09` (`ep-flat-rice-bi02o2lj`) | dev: `step-09-dev`; tests: `step-05-test` |
| Dedicated (enterprise) database | Neon `stockroom-enterprise`, branch `step-09` (`ep-ancient-breeze-biw08u0c`) | dev: `step-09-dev`; tests: `enterprise-test` |
| Hyperdrive | `learn-mcp-step-09` → `HYPERDRIVE`, `learn-mcp-step-09-enterprise` → `HYPERDRIVE_ENTERPRISE` | verify-full, caching off |
| KV (settings cache) | `learn-mcp-step-09-cache` → `CACHE` | keys `org:<orgId>:settings` only |
| Workers AI | `AI` binding | `@cf/baai/bge-m3`, for step 8's search tools |

No new Neon migration: step 9 adds screens, not data.

## What step 9 added

Three React widgets, served as `ui://` resources with the MCP Apps MIME type
(`text/html;profile=mcp-app`), and attached to tools with ext-apps' `registerAppTool`:

| User intent | Tool | Widget | What the user can do in it |
|---|---|---|---|
| see or find orders | `list_orders` | **OrdersTable** | open an order's lines (`get_order`), load more (`list_orders` + cursor) |
| totals, trends, rankings | `get_sales_summary` | **SalesChart** | switch revenue, orders or units; regroup by month, product or customer (`get_sales_summary`) |
| enter an order | `open_order_form` (new, read-only) | **OrderForm** | pick a customer, products and quantities; **Create order** calls `create_order` |

- **Standard APIs only:** `useApp`, `useHostStyles`, `app.callServerTool`,
  `app.updateModelContext` from `@modelcontextprotocol/ext-apps`. Nothing Claude-only or
  ChatGPT-only (a test checks that no page contains `window.openai`).
- **Build:** `npm run build:widgets` (esbuild) writes one self-contained HTML page per widget
  and `src/ui/widgets.generated.ts`. `dev`, `test`, `typecheck` and `deploy` all run it first.
- **Sizes:** OrdersTable 885 KB (218 KB gzipped), SalesChart 886 KB (218 KB), OrderForm
  890 KB (219 KB). The Worker uploads 1,513 KiB gzipped.
- **Payloads:** at most 50 orders a page, 50 chart groups, 200 customers and 200 products in
  the form. The data comes in the tool result; the pages hold none.
- **Theming:** the host's CSS variables and `data-theme`, with light and dark defaults when
  a host sends none.
- **A host without MCP Apps** ignores `_meta.ui` and shows the tool's text answer.

## How a widget calls a tool back

```
user presses "Create order" in the OrderForm (sandboxed iframe, no network of its own)
  → app.callServerTool({ name: "create_order", arguments: { customerEmail, orderDate, lines } })
  → the host (Claude or ChatGPT) sends an ordinary tools/call to /mcp with the user's token
  → protectMcp: token valid? still a member of that company? (D1, every request)
  → create_order: role re-checked against D1 right before writing, then forTenant(..., { write: true })
  → result back through the host to the widget: "Saved as INV-…"
  → app.updateModelContext: tells the model the order exists, so it doesn't create it again
```

The widget never sends a company or user ID; the server takes both from the token.

## The model choosing the screen (prompt 6)

Each widget tool's description names its screen, gives example requests, names the other
two tools for the other intents, and says "the user already sees the table/chart", so the
reply stays short. `answer_business_question` also answered "revenue by month", so it now
hands month, product and customer totals to `get_sales_summary`.

| Prompt | Expected screen |
|---|---|
| `Show me Ayesha Traders' orders since September.` | table |
| `Chart my revenue by month for the past year.` | chart |
| `I need to enter a new order for Bilal Hardware Store: 10 boxes of hex nuts.` | form |
| `Revenue by city` | no widget (`answer_business_question`) |

## Tenant isolation

- **The pages hold no data.** Every signed-in caller gets the same bytes; a test reads them
  as a shared-tier and an enterprise user and compares them. Guessed `ui://` URIs return
  errors.
- **Every tool a widget calls re-checks the caller's company.** A widget's call is a new
  `tools/call` with the user's token, so `protectMcp` resolves the company from the token
  and re-checks membership in D1. `create_order` re-checks the role again before writing.
  Test: a member opens the form, is removed, then presses Create order → HTTP 403, and no
  order is saved.
- **`open_order_form` lists only the caller's customers and products.** In the tests, a
  marker customer and product exist only in the shared company; the enterprise company and a
  new empty company never see them. A prefill naming them matches nothing. Smuggled
  `orgId`/`userId` arguments change nothing.
- **The new SQL is covered by the step 7 checks:** the static `org_id = $1` check, the
  owner-role query check (RLS bypassed, still only the caller's rows), the data matrix and
  the cross-tenant suite (two new `READS`).
- **Tests:** 38 files, 716 of 716 passed.

## How to run

From this folder, with Node 24+:

```powershell
npm ci
copy .dev.vars.example .dev.vars     # BETTER_AUTH_SECRET and the local values
copy .env.neon.example .env.neon     # Neon owner URLs for migrations and the test branch, connector passwords, Workers AI token
npm run auth:migrate:local           # sign-in tables in the local D1
npm run db:migrate:all               # every tenant database: shared and enterprise, dev and step
npm run build:widgets                # widget bundles (tests and deploy also run this)
npm run typecheck
npm test                             # needs TEST_DATABASE_URL and TEST_ENTERPRISE_DATABASE_URL
npm run dev                          # then sign up at http://localhost:8787 and open /mcp in the MCP Inspector
npm run db:seed -- dev --email <your sign-in email>   # demo data for your company, after you sign up
npm run tenant:set-tier -- dev --email <email> --tier enterprise   # optional, before seeding: put a company on its own database
npm run embed -- dev --email <email> --policies company-a   # embed products and policy documents (uses the Workers AI daily allowance)
npm run eval:retrieval               # the retrieval question set and threshold
```

**Deploy:** the first deploy is `npx wrangler deploy --secrets-file <a file outside the repo>` (deleted afterwards), because the Worker must exist before a secret can be set. After that it's `npm run deploy`, plus `npm run auth:migrate:remote` and `npm run db:migrate:step` when the schema changes.

## Deploy and what I saw

- **Deploy (11 Dec 2026):** `npm run build:widgets` (orders-table 885 KB / 218 KB gzipped, sales-chart 886 KB / 218 KB, order-form 890 KB / 219 KB), then `npx wrangler deploy --secrets-file <file outside the repo>`; 1,513 KiB gzipped upload. Bindings: `CACHE`, `AUTH_DB` (`learn-mcp-step-09-auth`), `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`, all step 09's own.
- **Two users:** user 1 in **Claude** (shared tier), user 2 in **ChatGPT** (`+enterprise`, set to the enterprise tier before seeding).
- **Claude web (`claude.png`):** "Chart my revenue by month for the past year" → `get_sales_summary` with the **SalesChart** widget rendered inside the chat. My first try showed the widget's empty state ("Your company has no sales yet"), because user 1's seed hadn't landed; after re-running `db:seed` and `embed` the chart showed 12 months, 121 orders, PKR 4,120,050. So the empty state works too.
- **ChatGPT (`chatgpt.png`):** "Show me Ayesha Traders' orders since September" → `list_orders` with the **OrdersTable** widget: 6 matching orders worth PKR 111,760, filters shown as chips (from 2026-09-01, customer "Ayesha Traders"), order numbers as links, "That's every matching order."
- **Same widget code in both clients:** only standard `@modelcontextprotocol/ext-apps` APIs; nothing Claude- or ChatGPT-specific. Claude labels the widget "Unverified" (a custom connector); ChatGPT shows it as "Opened List my company's orders".
- Not checked yet in the clients: Claude Desktop, the OrderForm's in-widget `create_order` call and whether each client asks before it, and `updateModelContext`.

## Practice questions

Not done yet: I'll answer the practice questions before opening the answers and add my score here.

## Reflection

- What I learned: an MCP App is a tool result plus a small web page the host shows inside the chat. The page holds no data of its own; it gets the tool's result from the host, and every button it has (next page, open an order, create an order) is a fresh tool call with the user's token, so the server re-checks the company each time exactly as for the model's own calls.
- What was hard, and how I got past it: making one widget work in two different clients. Using only the standard ext-apps APIs (no window.openai, no Claude-only features) kept it portable, and the first test in Claude showed an empty chart, which turned out to be data, not code: user 1's company hadn't been seeded.
- What I will learn next on my own: keeping widget bundles small (each is ~218 KB gzipped, mostly React) and how hosts differ in asking the user to approve a write that starts inside a widget.
