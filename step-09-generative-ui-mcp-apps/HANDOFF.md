# Step 09 handoff

Built by Claude from the README's prompts 1 to 7, one after another. Nothing is
committed, pushed or deployed. The "For Saadi" list is everything only you can do.

## For Saadi

Things only you can do. Run each command in PowerShell from
`step-09-generative-ui-mcp-apps/`, unless it says otherwise.

1. **Review, then commit in GitHub Desktop.** Nothing was committed or pushed.
   One file is outside the step folder: `.github/workflows/step-09-tests.yml`,
   the CI. It shares the concurrency group `neon-test-branches` with step 08's
   workflow and reuses the `STEP08_*` secrets, so there's nothing to add on github.com.
   `src/ui/widgets.generated.ts` and `widgets/dist/` are git-ignored on
   purpose: every build, test and deploy regenerates them.
2. **Create the secrets file** `C:\Users\Admin\Desktop\hackathon\_command-center\step09.secrets`
   with one line, `BETTER_AUTH_SECRET=<a new value>`. Use a value different from
   `.dev.vars` and from step 08's. To make one:
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
3. **Deploy.** It builds the widgets first; I checked it with `--dry-run`, see Prompt 7:
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-09-generative-ui-mcp-apps
   npm run typecheck; if ($?) { npm test }
   npm run build:widgets; if ($?) { npx wrangler deploy --secrets-file ..\..\_command-center\step09.secrets }
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-09.saadat-mcp.workers.dev/mcp
   ```
   The last line should print `401` (no token). Delete the secrets file afterwards.
4. **Connect two users.** Add `https://learn-mcp-step-09.saadat-mcp.workers.dev/mcp`
   as a custom connector:
   - user 1 in **Claude** (shared tier);
   - user 2 in **ChatGPT** (enterprise tier).

   The D1 is new, so both sign up again. If ChatGPT jumps straight to "Allow
   access?" for the wrong account, delete the server's cookie first, as in step 07.
5. **Seed, set the tier, embed**, in this order. `set-tier` refuses once a company
   has rows, and `embed` needs the seeded product descriptions:
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run embed -- step --email <user1 email> --policies company-a
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   npm run embed -- step --email <user2 email> --policies company-b
   ```
   The widgets don't need `embed`. It keeps step 8's search tools working on this
   server, at a tiny fraction of a cent of Workers AI.
6. **Run the three client prompts and the checklist** in "Prompt 7 → Test
   checklist". The three prompts:
   - Table: `Show me Ayesha Traders' orders since September.`
   - Chart: `Chart my revenue by month for the past year.`
   - Form: `I need to enter a new order for Bilal Hardware Store: 10 boxes of hex nuts.`
7. **Screenshots:**
   - `claude.png`: Claude with a widget open, the chart or the table;
   - `chatgpt.png`: ChatGPT with the form after "Saved as INV-…".

   Crop out anything private and save both in this folder.
8. **After every redeploy that changes a widget, press Refresh on the ChatGPT
   connector.** The page URIs change with each build.
9. **Check CI after you push:** **Actions → step-09 tests** should be green. Don't
   run `npm test` locally while it, or step 08's workflow, is running: they share the
   test branches.
10. **NOTES.md:** once the URL on the first line works, delete the "Not deployed
    yet" line. Fill in "Deploy and what I saw" with the client differences you
    actually saw, then write your Reflection at the end. Step 9 isn't a milestone,
    so there's no defence video.
11. **Decide on the choices I made**, explained under each prompt. Say if you want
    any changed:
    - `open_order_form` as a fourth widget tool, rather than making
      `create_order` itself open a form (Prompt 5);
    - React bundled into each page (about 218 KB gzipped each) rather than one
      shared script, because a page can't load anything from outside (Prompts 2 and 3);
    - `answer_business_question` narrowed to what the chart can't group by (Prompt 6);
    - content-hashed `ui://` URIs, which cost a ChatGPT Refresh after each
      widget change (Prompt 3).
12. **Tag `step-09-done` and push** in GitHub Desktop, then update the form
    (SUBMITTING.md section 8).

---

## Prompt 1: copy step 08 and set up step 09

**What changed**

- **Copied:** every tracked file of `step-08-semantic-search-pgvector/` (143 files) into this folder.
  - **Skipped:** `README.md`, `NOTES.md`, `HANDOFF.md`, the screenshots and `evals/last-run-bge-m3.json`. That last file is step 08's run record; `npm run eval:retrieval` writes a new one.
  - **Not touched:** the `.dev.vars` and `.env.neon` you had already put here.
- **Renamed** `step-08` to `step-09` everywhere: the Worker name, `package.json`, the server name, `BETTER_AUTH_URL`, the D1 name in the scripts, the branch and Hyperdrive names in `scripts/lib/tenant-databases.ts`, and the comments.
- **Set** `compatibility_date` to `2026-12-11` (today in UTC).
- **Created on Cloudflare** (new, step 09 only):
  - D1 `learn-mcp-step-09-auth` (`84bb18ec-…`), with both auth migrations applied locally and remotely;
  - KV `learn-mcp-step-09-cache` (`b14f261c…`);
  - Hyperdrive `learn-mcp-step-09` (`865475b1…`), pointing at `step-09` (`ep-flat-rice-…`);
  - Hyperdrive `learn-mcp-step-09-enterprise` (`02419f5a…`), pointing at the enterprise project's `step-09` (`ep-ancient-breeze-…`).
  - **Both Hyperdrive configs:** `mcp_connector`, `sslmode verify-full` with the ISRG Root X1 CA (`3a148502-…`), caching disabled. I checked each with `wrangler hyperdrive get`. Both were created through `npm run hyperdrive:create`, which masks the password.
- **Neon:**
  - **Hosts checked against the Neon API first.** Before writing anything, I confirmed each `.env.neon` host belongs to the right branch:
    - step-09 and step-09-dev in both projects;
    - step-05-test and enterprise-test for the tests.
  - **Migrations:** `npm run db:migrate:all` found all 9 already applied on the four step-09 databases, as expected for copies of step 08.
  - **Connector passwords:** `npm run db:connector -- dev` and `-- step` set `mcp_connector`'s password on all four. Each one logged in afterwards as `mcp_connector` with `bypassrls=false`.
- **Not touched:** no step 05 to 08 branch, Worker, D1, KV or Hyperdrive config was changed.

**Tests**

- Typecheck clean.
- `npm test`: 675 of 676 passed in the full run.
- The one failure, `test/data-matrix.test.ts` ("create_order as B with A's customer or product…"), passed 48 of 48 when that file was run on its own. It compares the wording of two error messages.
  - Under the full suite's parallel load against Neon, one call most likely returned the generic "failed on the server (error reference …)" message, whose reference is random, instead of "Not found".
  - The test and code are unchanged from step 08. I'm watching it in the later runs; see "Flaky test" below.

**Decisions**

- `TENANCY.md` was copied, because it documents this server's tenancy, not step 08's work.
- No CI workflow change yet; see prompt 7.

## Prompt 2: the widget plan

No code changed in this prompt except the installs. Typecheck clean; tests unchanged from prompt 1.

**What was installed** (exact versions, pinned):
- `@modelcontextprotocol/ext-apps` 2.0.4 in `dependencies`: the Worker uses its server helpers.
- `react` 19.3.1, `react-dom` 19.3.1, `@types/react`, `@types/react-dom` and `esbuild` 0.28.2 in `devDependencies`: they are used only when the widgets are built.
- ext-apps 2.x is the SDK v2 line: its peers are `@modelcontextprotocol/server`, `client` and `core` 2.x, which `agents` 0.34.1 already installs at 2.4.0. So no v1 `@modelcontextprotocol/sdk` enters the Worker.

**Plan**

1. **Only standard MCP Apps APIs.**
   - On the server: `registerAppTool` and `registerAppResource` from `@modelcontextprotocol/ext-apps/server`. `registerAppTool` only adds `_meta.ui.resourceUri` (and the legacy `ui/resourceUri` key) to the normal `server.registerTool` call.
   - In the widgets: the `App` class through `@modelcontextprotocol/ext-apps/react` (`useApp`, `useHostStyles`).
   - Nothing `window.openai`, nothing Claude-only.
2. **Three fixed screens, the model picks one** (book lesson 20.10, "fixed"):

   | Widget | `ui://` resource | Shown by | Calls back through the host |
   |---|---|---|---|
   | OrdersTable | `ui://stockroom/orders-table.<hash>.html` | `list_orders` | `list_orders` (next page), `get_order` (a row's lines) |
   | SalesChart | `ui://stockroom/sales-chart.<hash>.html` | `get_sales_summary` | `get_sales_summary` (switch month / product / customer) |
   | OrderForm | `ui://stockroom/order-form.<hash>.html` | new `open_order_form` (read-only) | `create_order` (submit) |

   - **Why a new `open_order_form`:** the form must appear *before* an order exists, so it can't be `create_order`'s screen. `open_order_form` returns the company's customers and products (and anything the model can prefill from the request), and the form submits through `create_order`.
   - **The hash in each URI** is the bundle's content hash. A redeploy with changed widgets gets new URIs, so a host that cached the old HTML (Claude Desktop does) can't show a stale widget.
3. **Isolation for widget callbacks.**
   - Every `callServerTool` is a new `tools/call` that the host sends to `/mcp` with the same OAuth token. So it passes `protectMcp` (token verified, membership and role re-read from D1) and builds a fresh tenant context.
   - The tool then runs inside `forTenant()`. `create_order` also re-checks the writer role right before writing.
   - No widget sends, or can send, a company or user ID.
   - The widget HTML is the same static file for every company. It holds no data; data arrives only in the caller's own tool result.
4. **Build.**
   - `scripts/build-widgets.ts` bundles each widget (`widgets/<name>.tsx`) with esbuild into one minified ES module.
   - It inlines that module and the shared CSS into one self-contained HTML page: no CDN, no external requests, so the default MCP Apps CSP (block everything) is fine.
   - It writes `src/ui/widgets.generated.ts` (HTML strings, URIs, sizes) for the Worker, and `widgets/dist/*.html` for size checks. Both are git-ignored build output.
   - `build:widgets` runs before `typecheck`, `test`, `dev` and `deploy`.
5. **One schema per result.** The output schemas of `list_orders`, `get_sales_summary`, `get_order`, `create_order` and `open_order_form` move to `src/contracts/`, which holds pure Zod with no Worker imports.
   - The tools and the widgets import the same schemas, and each widget validates its `structuredContent` with them.
   - A malformed payload then shows a clear message instead of a blank or broken screen.
6. **Payload size.** Tool results stay small: at most 50 orders, 50 summary rows, and 200 customers and 200 products for the form, with flags when more exist. Every result keeps its text summary, so hosts without MCP Apps (and the model) still get the answer.
7. **Theming and accessibility.**
   - `useHostStyles` applies the host's CSS variables and its `data-theme`. Every colour falls back to a light or dark default.
   - Real `<table>` markup, labelled form fields, visible focus rings, and a data table behind the chart for screen readers.

**Decision to note: bundle size.** A React widget with ext-apps comes to about 0.9 MB minified, about 0.22 MB gzipped. ext-apps' own prebuilt bundle is 0.54 MB before React, most of it Zod and the MCP client.
- This is the HTML resource, which a host fetches once and caches. It is not part of a tool result.
- I kept React because the README asks for it; Preact would save about 0.2 MB.

**Prompt 2 test run.** Typecheck clean.
- `npm test`: 670 passed, 6 skipped, with two `beforeAll` hooks timing out at Vitest's local 10-second default (`router.test.ts`, `tenant-negative.test.ts`). Those were the 6 skipped tests. Nothing failed an assertion.
- During that run I was also running a typecheck and a widget build on the same machine. Later runs were kept idle; see "Flaky test" at the end.
- **Note for running tests on Windows:** an earlier attempt started Vitest from a `c:\…` path (lowercase drive letter). Every file then failed with "Vitest failed to find the current suite", because Vitest loads its runner twice when the drive letter's case differs. Run from a terminal whose path starts with `C:\`, as PowerShell and GitHub Desktop's terminal normally do.

## Prompt 3: the widget build

**What changed**
- **`scripts/build-widgets.ts`** (`npm run build:widgets`):
  - For each widget in `widgets/<name>.tsx`, esbuild makes one minified ES module: React's production build, ext-apps, and the shared Zod contracts. `zod/v4` is aliased to `zod`, so there is one copy of Zod, the same fix as in `wrangler.jsonc`.
  - The script then writes one self-contained HTML page per widget: the CSS in `<style>`, the code in `<script type="module">`, `</script` escaped, nothing loaded from outside. Each page is named `ui://stockroom/<name>.<10-hex content hash>.html`.
  - The build fails if a page goes over 1.5 MB.
  - **Output:** `src/ui/widgets.generated.ts` (pages and URIs, for the Worker) and `widgets/dist/*.html` (to measure or open). Both are git-ignored (`.gitignore` updated).
  - The build is deterministic: unchanged sources give the same hashes.
- **`package.json`:** new `build:widgets`. It runs first in `typecheck`, in `dev`, in `deploy`, and in `pretest`, which runs before `npm test`. `typecheck` also checks the widgets with their own tsconfig (`tsc -p widgets`: DOM and JSX, none of the Worker's types).
- **`src/ui/widgets.ts`:** `registerWidgets(server)` registers each page with ext-apps' `registerAppResource`:
  - MIME type `text/html;profile=mcp-app`;
  - `_meta.ui` = `{ prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } }`, which says plainly that the page needs no outside origin;
  - `widgetMeta(name)` gives a tool its `_meta.ui.resourceUri`.
- **`src/server.ts`:** version 0.9.0; registers the widget resources.
- **New source:**
  - **Widgets:** `widgets/`, i.e. `orders-table.tsx`, `sales-chart.tsx` and `order-form.tsx`, plus `shared/` (`use-tool-result.ts`, `status.tsx`, `format.ts`, `chart.ts` and `styles.css`).
  - **Contracts:** `src/contracts/` (`orders.ts`, `sales-summary.ts`, `order-form.ts`), pure Zod shared with the tools.
  - **No tool points to a widget yet:** that is prompts 4 and 5.
- **Tests:**
  - **New `test/widget-pages.test.ts`:**
    - lists exactly the three pages, with the MCP Apps MIME type;
    - reads each back byte-for-byte: self-contained (no `src=`, no `<link>`, no `<iframe>`, no `@import` or `url(` in our CSS), no `window.openai`, URI carries the hash, under 1.5 MB;
    - the same bytes for a shared and an enterprise company, with neither company's ID in them;
    - an unknown URI is an error; with no token, the server answers 401.
  - **New `test/widget-helpers.test.ts`:** bar sizing, the chart's screen-reader sentence, PKR and month formatting.
  - **`test/tenancy/cross-tenant.test.ts`:** it used to assert "no resources at all". It now asserts:
    - A and B get the same resource list and the same page bytes, and there are no templates;
    - prompts are still "Method not found";
    - every guessed URI (`stockroom://orders/INV-8888`, `ui://stockroom/orders?org=<B>` …) is still an error with nothing of B's.
    - **The "not found" error now repeats the URI A asked for**, so the check removes A's own input first, as the tool probes already do.

**Sizes** (each page, minified, with gzipped size in brackets):

| Widget | Page | URI |
|---|---|---|
| orders-table | 885 KB (217 KB) | `ui://stockroom/orders-table.7c19d297d9.html` |
| sales-chart | 886 KB (218 KB) | `ui://stockroom/sales-chart.41e668b336.html` |
| order-form | 889 KB (219 KB) | `ui://stockroom/order-form.f4dde17e36.html` |

- The deployed Worker (dry run): 7,789 KiB, 1,509 KiB gzipped. Cloudflare's limit is 3 MB gzipped on the free plan, 10 MB on paid.

**Tests:** typecheck clean.
- `npm test`: 37 files, 686 of 691 passed in the full run.
- The 5 failures were all in my new tests, and none was a bug in the widgets:
  - `Intl` puts a no-break space in "PKR 12,345";
  - the `url(` check matched `new URL("https://…")` inside bundled JavaScript, so it now checks only our `<style>`;
  - the guessed-URI check matched the URI echoed back in the error.
- After fixing those tests, the three files pass: 99 of 99. Prompt 4's full run covers everything again.

**Decisions**
- **Plain HTML and CSS bars, not a chart library:** no extra dependency, and they resize with the frame.
- **Content-hashed URIs:** they defeat Claude Desktop's resource cache. The cost is that ChatGPT needs **Refresh** on the connector after a redeploy, because it stores the tool list, URIs included.

## Prompt 4: OrdersTable, linked to list_orders

**What changed**
- **`list_orders`** is now registered with ext-apps' `registerAppTool`. That is `server.registerTool` plus `_meta.ui.resourceUri`, which points at the OrdersTable page; it also sets the older flat key `ui/resourceUri`, for hosts that still read it.
  - Its result shape now comes from `src/contracts/orders.ts` (`listOrdersOutputSchema`), the same schema the widget parses. The SQL, the paging and the text answer are unchanged.
  - Its description now says the result is shown as an interactive table where the app supports it.
- **`get_order`** uses the shared `orderDetailSchema`: the table calls it for a row's lines.
- **The widget** (`widgets/orders-table.tsx`):
  - **Header:** matching count and total, then the filters the model used, as chips.
  - **Table:** a real `<table>` with column headers and numbers right-aligned. Each order number is a button (`aria-expanded`) that opens its lines.
  - **"Show more orders"** while `nextCursor` isn't null.
  - **Messages:** loading, empty and error states each have their own message.
  - **Calls back through the host** (`app.callServerTool`, the standard API):
    - `list_orders` with the same filters plus `cursor`, for the next page;
    - `get_order {orderNo}`, for a row's lines.
  - **Errors:** an error result shows the server's own wording. A refused call (for example if the user declines it in the host) shows "The request didn't go through".
- **Payload size:** at most 50 orders a page, and each row has six short fields. The internal `order_id` never leaves the server; it stays inside the cursor.
- **Theming:** `useHostStyles` applies the host's variables and `data-theme`, with light and dark defaults when the host sends none.

**Tests**
- Typecheck clean.
- `npm test`: **38 files, 694 of 694 passed**, with no flaky failures this time.
- **New in `test/widgets.test.ts`:**
  - only `list_orders` points to a widget, and it uses both keys;
  - for a shared and an enterprise company, the first page, the "Show more" call and a row's `get_order` all pass the widget's own schemas;
  - the filters come back in the result, so "Show more" can repeat them.

**Decision**
- **The table is read-only.** It can't change orders, and the model still gets the text answer. Per the skill, a display widget shouldn't make the user act before the conversation can go on.

## Prompt 5: SalesChart and OrderForm, and a widget that calls a tool back

**What changed**
- **`get_sales_summary`** is registered with `registerAppTool` and points at the SalesChart page. Its result shape now comes from `src/contracts/sales-summary.ts`, which also holds the groupings (`src/sales/summary.ts` re-exports them, so the SQL and the chart can't drift apart). Its description says the result is shown as a bar chart where the app supports it.
- **The SalesChart widget** (`widgets/sales-chart.tsx`):
  - columns by month (oldest first), or horizontal bars by product or customer;
  - a metric toggle (revenue, orders, units);
  - "Group by" buttons that call `get_sales_summary` again with the same dates;
  - a "Show the numbers as a table" disclosure, and an `aria-label` sentence describing the chart.
- **New tool `open_order_form`** (`src/tools/open-order-form.ts`, SQL in `src/sales/order-form.ts`). It is read-only and points at the OrderForm page.
  - **What it returns:** the caller's customers and products (at most 200 each, with a "more" flag), and the dates an order may have (2000-01-01 to today in UTC plus one day).
  - **`canCreate`:** whether the caller may create orders. It comes from `orderWriterRole`, the D1 re-check `create_order` uses.
  - **Optional `customer`, `orderDate` and `lines`:** what the user already said. Each is matched only against the caller's own records: an exact name or email first, else a single "contains" match. Anything that doesn't match is listed in `prefill.unmatched` and shown as a warning, never guessed.
  - **No company or user in its input**, as with every tool. Both SQL queries filter `alias.org_id = $1` on top of RLS.
- **The OrderForm widget** (`widgets/order-form.tsx`):
  - customer select, date input, product lines (add, remove, quantity), and an estimate at today's catalog prices;
  - checks the same limits as `create_order` before sending. Those limits now live in one place, `src/contracts/order-form.ts`, which `create_order` imports;
  - **The "Create order" button is the callback.** It sends `app.callServerTool({ name: "create_order", arguments: { customerEmail, orderDate, lines } })` through the host, the standard ext-apps API. The host forwards it as an ordinary `tools/call` with the user's token, so `protectMcp` re-checks the token and membership, and `create_order` re-checks the role against D1 before writing. The widget never holds a company ID or talks to the network itself (its CSP allows no outside domain).
  - **After saving:** it shows "Saved as INV-…" with the lines. It then calls `app.updateModelContext` to tell the model the order exists and must not be created again. If the host doesn't support that, the call fails quietly.
  - The button is disabled while saving, so a double click can't make two orders.
- **`create_order`:** its result schema is now the shared `orderDetailSchema`, the same shape the form displays. Its description now says to call `open_order_form` instead when the user wants to fill in the order themselves or hasn't given every detail.

**Tests**
- Typecheck clean, for the Worker and the widgets.
- `npm test`: **38 files, 715 of 715 passed** (21 more than prompt 4).
- **`test/widgets.test.ts` now covers:**
  - exactly three tools point to a widget, each to its own page, with both keys;
  - each description names its screen, and `create_order`'s points to `open_order_form`;
  - the chart's three "Group by" calls and the form's data pass the widgets' own schemas, for both tiers;
  - **isolation:** the form offers a marker customer and product that only the shared company has; the enterprise company and a new empty company never see them. A prefill naming another company's records matches nothing. Smuggled company and user IDs change nothing;
  - **the callback:** the exact arguments the form sends save an order, which `list_orders` then shows;
  - **removal mid-form:** a member who opens the form and is then removed gets HTTP 403 when "Create order" calls `create_order`, and no order is saved.
- **`test/widget-helpers.test.ts`:** the prefill matching (exact, unique "contains", ambiguous, repeated product, out-of-range date).
- **`open_order_form` was added to the existing checks:** `tool-list` (annotations, a successful call), `sales-sql` (static `org_id = $1` check), `query-check` (its SQL run as the owner, bypassing RLS, returns only the caller's rows), `data-matrix`, and the cross-tenant `READS` (plain, and prefilled with B's customer and product).

**Decisions**
- **A form tool rather than an elicitation:** a customer list of up to 200 entries, several product lines and a live estimate don't fit an elicitation's flat form. The skill's table puts searchable pick lists and repeated rows on the widget side.
- **The form never saves on its own:** `open_order_form` only reads. The write happens only when the user presses "Create order", and it goes through `create_order`, so there is one write path with one set of checks.
- **Prefill matches, never guesses:** an ambiguous name (two customers containing "traders") fills nothing and is listed as unmatched, so the user picks.

## Prompt 6: let the model choose the table, the chart or the form

**What changed**
- **Every widget tool's description now has the same four parts:**
  - the screen it shows, and what the user can do in it;
  - when to use it, with example requests;
  - when to use one of the other two instead, by name;
  - what to say after it returns ("the user already sees the table", so answer in a sentence or two instead of repeating every row).
- **`list_orders`** ("show", "list", "find", "browse" individual orders) points to `get_sales_summary` for totals, trends and rankings, to `open_order_form` for a new order, and to `get_order` for one known number.
- **`get_sales_summary`** ("totals", "trend", "compare", "best", "chart", "graph") points to `list_orders` for individual orders and to `open_order_form` for entering one.
- **`open_order_form`** ("enter", "record", "place" an order without every detail, or "open the order form") points to the other two for looking at data. After it returns, the model is told to say the form is ready and mention anything in `prefill.unmatched`.
- **`answer_business_question` was the real overlap.** It also answers "revenue by month", "top products" and "best customers", and its description said "use it whenever the user asks about their sales". It now keeps only what the chart can't group by (category, city, repeat customers, average order value, biggest orders, products never sold), and sends any total by month, product or customer, or any date range, to `get_sales_summary`.
- **`get_order`** says `list_orders` is an interactive table. **`create_order`** (prompt 5) already points to `open_order_form`.
- **The three `ui://` resource descriptions** now say what the user can do in each screen.

**Prompts that should each produce a different widget** (they use the demo data, which runs from December 2025 to November 2026):

| Expected screen | Prompt | Expected call |
| --- | --- | --- |
| **Table** | `Show me Ayesha Traders' orders since September.` | `list_orders {customer: "Ayesha Traders", from: "2026-09-01"}` |
| **Chart** | `Chart my revenue by month for the past year.` | `get_sales_summary {groupBy: "month", from: …}` |
| **Form** | `I need to enter a new order for Bilal Hardware Store: 10 boxes of hex nuts.` | `open_order_form {customer: "Bilal Hardware Store", lines: [{product: "hex nut", quantity: 10}]}` |

Near misses worth trying too, because they show the routing rather than a lucky guess:
- `Which orders included copper wire?` should give the **table** (`list_orders {product: "copper wire"}`).
- `What were my best-selling products in October?` should give the **chart**, grouped by product.
- `Revenue by city` should give **no widget**: it goes to `answer_business_question`, because the chart can't group by city.
- `Open the order form.` should give the **form**, empty.
- `Record an order for Crescent Builders: 5 Emulsion paint white 4L, dated today. Yes, that's confirmed.` gives every detail plus a confirmation, so the model may call `create_order` directly, with no form.

**Tests**
- Typecheck clean.
- `npm test`: **38 files, 716 of 716 passed**.
- **New in `test/widgets.test.ts`:**
  - each widget tool's description names the other two;
  - `list_orders` and `get_sales_summary` tell the model the user already sees the screen;
  - `answer_business_question` hands month, product and customer totals to `get_sales_summary`;
  - `get_order` calls `list_orders` a table.
- These pin down the wording. Whether the model actually chooses well can only be seen in Claude and ChatGPT, so the three prompts above are also in the prompt 7 checklist. The automated eval through the Claude API arrives in step 17.

**Decision**
- **No `instructions` on the server:** the descriptions alone carry the choice. They travel with each tool, so every client shows them; server-level instructions are not shown the same way everywhere.

## Prompt 7: ready to deploy, and the test checklist

I did everything except the deploy, which is yours (see "For Saadi").

**Checked before the deploy**
- `npx wrangler deploy --dry-run`: all six bindings resolve (`CACHE`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`, `BETTER_AUTH_URL`). Upload is 7,799 KiB, **1,513 KiB gzipped**, under the free plan's 3 MB limit.
- `wrangler d1 migrations list learn-mcp-step-09-auth --remote`: no migrations to apply.
- Neon: step 9 adds no migration. `step-09` in both projects already has 0001 to 0009 and `mcp_connector` (prompt 1).
- **Widget bundles** (each page is self-contained: React, the ext-apps runtime and the CSS inlined):

  | Page | Size | Gzipped | URI |
  | --- | --- | --- | --- |
  | OrdersTable | 885 KB | 218 KB | `ui://stockroom/orders-table.a08ba14f8a.html` |
  | SalesChart | 886 KB | 218 KB | `ui://stockroom/sales-chart.7da1e51899.html` |
  | OrderForm | 890 KB | 219 KB | `ui://stockroom/order-form.a4af857784.html` |

- **A visual check in Chrome** through a throwaway local host built on ext-apps' own `AppBridge` (kept out of the repo). It fed each widget a made-up result and answered its calls:
  - **OrdersTable:** opening a row's lines called `get_order`; "Show more orders" called `list_orders` with the same filters, the cursor and the same page size. The empty state reads "Your company has no orders yet."
  - **SalesChart:** month columns in dark mode; "Group by Product" called `get_sales_summary` and switched to horizontal bars.
  - **OrderForm:** the prefill and the "unicorn horn" warning appeared. "Create order" sent exactly `{customerEmail, orderDate, lines}` to `create_order`, then sent `updateModelContext`. A server error shows in red with the form kept, so the user can retry. A user without the right role sees only the notice.
  - **Bug found and fixed:** hovering a pressed toggle (the selected "Group by" or "Show" button) hid its label in both themes. The hover rule outranked the pressed rule, so the button got the hover background with the pressed text colour. One CSS rule in `widgets/shared/styles.css` fixes it; the pages were rebuilt, hence the new hashes above.

**Tests**
- Typecheck clean.
- `npm test`: **38 files, 716 of 716 passed**.

### Prompts for the clients (one per widget)

Use the shared-tier user in Claude and the enterprise user in ChatGPT. Both companies have the same demo data (December 2025 to November 2026).

1. **Table:** `Show me Ayesha Traders' orders since September.`
2. **Chart:** `Chart my revenue by month for the past year.`
3. **Form:** `I need to enter a new order for Bilal Hardware Store: 10 boxes of hex nuts.`

### Test checklist: Claude (web and Desktop) and ChatGPT

Tick each in all three clients, unless a line says otherwise.

**Rendering**
- [ ] Prompt 1 shows the **table** (not just text). The heading reads "N matching orders worth PKR …" and has a "From 2026-09-01" chip.
- [ ] Prompt 2 shows the **chart**: twelve month columns, oldest on the left.
- [ ] Prompt 3 shows the **form**, with Bilal Hardware Store and "Hex nut M8 (box of 100)" × 10 already filled in.
- [ ] Each widget fits its frame without an inner scrollbar (the frame grows with the content).
- [ ] The model's reply under a widget is a sentence or two; it doesn't repeat every row.

**Theming**
- [ ] Switch the client to dark mode and repeat prompt 2. The card, text and bars follow the theme, and every button label stays readable, including the selected one when you hover it.
- [ ] The widget's font and colours look like the client's, not a foreign page.

**Tool callbacks** (the widget calling the server through the host)
- [ ] Table: click an order number, and its lines open below it (`get_order`).
- [ ] Table: click "Show more orders", and the next page appears under the first (`list_orders` with the cursor).
- [ ] Chart: click "Product", then "Customer"; the chart regroups (`get_sales_summary`). "Orders" and "Units" switch the measure without a call.
- [ ] Form: press **Create order**. It shows "Saved as INV-…". Then ask `Show me Bilal Hardware Store's latest orders` and check that the new number is first.
- [ ] After saving, ask `Did that order go through?`. The model should know the number without creating a second order (`updateModelContext`).

**Error states**
- [ ] Form: clear the quantity and press Create order. The form explains what to fix and sends nothing.
- [ ] Remove the user from the company while the form is open: as the admin, in the other client, ask the model to remove that member. Then press Create order. It must fail with nothing saved; check with `list_orders`. **This proves the widget's call is re-checked.**
- [ ] Ask `Chart sales by month for 1999`. Expect an empty chart message, not a broken widget.
- [ ] **Isolation:** in ChatGPT (enterprise company), open the form and check that the customer list holds only that company's customers. The demo data is the same in both companies, so add one customer to the shared company first if you want a visible difference.

**Expected differences between clients** (expectations from the spec and the clients' documentation, not yet observed; write down what you actually see in NOTES.md)
- **ChatGPT keeps the tool list, widget URIs included, until you press Refresh** on the connector. After every redeploy that changes a widget (new hash), refresh it, or ChatGPT asks for a page that no longer exists.
- **Claude Desktop caches widget pages.** The hashed URIs make each build a new page, so a restart shouldn't be needed. If an old widget still shows, quit Desktop fully (from the tray, not the window) and reopen it.
- **Approval of the widget's write:** each client applies its own permission rule to `create_order`, including when the widget calls it. Claude may ask you to allow the tool the first time, and ChatGPT asks to confirm write actions. Read-only callbacks (`get_order`, `list_orders`, `get_sales_summary`) should run without asking, but a client may still ask once per tool.
- **`updateModelContext`** is optional for hosts. If a client doesn't support it, the form still works; the model just doesn't know about the saved order until you tell it.
- **Theme variables:** each host sends its own set of CSS variables, and some send none. The widgets then fall back to their own light or dark colours, which still follow the theme.
- **Frame height and border:** hosts may cap the inline height or draw their own card. A long table may scroll inside the frame in one client and not in another.

## Flaky test

Two things failed once in early runs and never again:
- **Prompt 1:** one `data-matrix` comparison of `create_order`'s error wording. The file passed alone (48 of 48), and every full run since has passed.
- **Prompt 2:** two 10-second hook timeouts (`router.test.ts`, `tenant-negative.test.ts`). They happened while a typecheck and a widget build ran on the same machine. Runs for prompts 4 to 7 were kept idle and all passed.

I changed no test or timeout for these. If the hook timeouts come back on your machine, raise the local `hookTimeout` in `vitest.config.ts` toward CI's 60 seconds; the Neon test branches are sometimes slow to wake.
