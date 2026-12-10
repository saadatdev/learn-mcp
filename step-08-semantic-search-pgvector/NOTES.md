Live MCP URL: https://learn-mcp-step-08.saadat-mcp.workers.dev/mcp

# Step 08 notes: search by meaning with pgvector

_Not deployed yet: delete this line once the URL above answers (HANDOFF.md → For Saadi)._

What was built prompt by prompt, every prediction against its result, and what
is left to do by hand, is in [HANDOFF.md](HANDOFF.md).

## Databases and resources

| What | Name | Notes |
|---|---|---|
| Worker | `learn-mcp-step-08` | deploys beside steps 1 to 7 |
| D1 (sign-in, tenant registry) | `learn-mcp-step-08-auth` | its own; starts empty, so tiers are set again after sign-in |
| Shared business database | Neon `step-08` (`ep-lucky-firefly-biw69h2g`) | dev: `step-08-dev`; tests: `step-05-test` |
| Dedicated (enterprise) database | Neon `stockroom-enterprise`, branch `step-08` (`ep-young-sound-bihttnyo`) | dev: `step-08-dev`; tests: `enterprise-test` |
| Hyperdrive | `learn-mcp-step-08` → `HYPERDRIVE`, `learn-mcp-step-08-enterprise` → `HYPERDRIVE_ENTERPRISE` | verify-full, caching off |
| KV (settings cache) | `CACHE` | keys `org:<orgId>:settings` only |
| Workers AI | `AI` binding | `@cf/baai/bge-m3`, 1,024 dimensions |

## What step 8 added

- **Migrations:**
  - `0008`: pgvector; `policy_documents` and `policy_passages` (company in
    every key, forced row-level security, `USING` and `WITH CHECK`); product
    descriptions with embeddings; the model name stored beside every vector.
  - `0009`: HNSW indexes (see below).
- **Tools (17 now):**
  - `search_sales_policy`: cites document, title and line, or abstains;
  - `find_products`: by what a product is for, not its name;
  - `add_policy_document`: admins only; replaces a document in one transaction.

  None takes a company or user ID.
- **Scripts:** `npm run embed`, `npm run eval:retrieval`, `npm run db:explain`.

## Retrieval: the question set (`evals/retrieval.json`)

Twelve questions, six per company: five the policies answer, each with the
expected document and line, and one off-topic that must abstain.

**With the real model (bge-m3), `npm run eval:retrieval`:**

| Measure | Result |
|---|---|
| Found in the top three | **9 of 10** |
| Correct abstentions | **2 of 2** |
| Product requests right | **5 of 5** |
| Product codes (M8, 13A, 25mm), search by meaning | 3 of 3 (search by words: also 3 of 3) |

**Threshold chosen: 0.53 for policies, 0.575 for products.**
- **No threshold gets all 12.** The lowest right answer is b3 ("restocking fee")
  at 0.498. The highest off-topic score is a6 at 0.508.
- **The sweep:** 0.51 to 0.54 all give 9 found and 2 abstained. I took 0.53, the
  middle, so small drift doesn't change the result.
- **What it costs:** b3 abstains. That's on purpose: a wrong citation is worse
  than "the policies don't cover this".
- **Products:** 0.575 sits between the laptop charger's 0.568 (should find
  nothing) and the wall plugs' 0.578 (right). That margin is thin, so the
  product threshold needs more examples before a client relies on it.
- **Experiments:**
  - Embedding each rule with its document title in front scored worse (8
    found), so I rejected it.
  - Hybrid search (words plus meaning) isn't added, because meaning alone got
    the product codes right.

**In CI, with the deterministic test embedder** (`test/retrieval-eval.test.ts`,
`.github/workflows/step-08-tests.yml`):
- **Numbers:** 10 of 10 found, 2 of 2 abstained, 3 of 5 products.
- **Why products score lower:** the test embedder matches words only, so
  "lighting" never meets "light". The baseline records that rather than bending
  the test lexicon to the questions.
- **What it guards:** CI fails if any number drops. It guards the pipeline:
  embed, forTenant, row-level security, the router and the threshold. The
  bge-m3 numbers above say how good retrieval really is.

**A known limit:** "Do we offer free gift wrapping?" doesn't abstain for company
B. "Free" pulls it to "A discount cannot be combined with free delivery" (0.584).
A threshold alone can't tell "close in meaning" from "answers the question", so
the tool's message tells the model to answer only from the passages and to say
when they don't cover it.

## Indexes and EXPLAIN (`npm run db:explain`)

- **Today** (15 rules and 17 products a company): a sequential scan and a top-N
  sort. The HNSW index is used only if sequential scans are switched off.
- **At 5,000 passages, 250 a company:** still no HNSW. `org_id` leads the
  primary key, so Postgres reads just that company's 250 rows and sorts them by
  exact distance. That's correct, and cheap.
- **When HNSW starts to matter:** when one company has tens of thousands of
  passages. Then:
  - turn on `hnsw.iterative_scan = strict_order` inside forTenant, because an
    HNSW scan takes 40 candidates from the whole table *before* the company
    filter, and a small company could get fewer than 3 back;
  - re-run the eval, because HNSW is approximate.

## Cost per 1,000 passages

- **Storage (measured):** about 5.5 MB of table and 7.8 MB of HNSW index, about
  13 MB per 1,000 passages. Neon's free 0.5 GB holds roughly 35,000 with the index.
- **Workers AI:**
  - About 25 tokens a rule, so 1,000 passages are about 25,000 tokens: about
    **$0.0003**, about 27 neurons, against a free allocation of 10,000 neurons
    a day.
  - Questions cost about 15 tokens each.

## Tenant isolation

- **Where the data lives:** passages and embeddings are in the same Neon tables
  as everything else, under the same forced row-level security, with the
  company in every key. The enterprise company's passages live in its own
  database, chosen by the tenant router.
- **`test/search.test.ts`:**
  - It plants a passage for company Y (shared) and one for company Z
    (enterprise), each worded to rank first.
  - It proves they really do rank first for their own company.
  - It proves company X never gets either one, even with company or user IDs
    smuggled into the arguments.
  - The same question gives X 15% and Y and Z 8%.
- **`test/tenancy/cross-tenant.test.ts`:** searches, product searches and
  `add_policy_document` across the two tiers. A storing a document under B's
  document ID writes only A's own copy.
- **Whole suite:** 676 tests in 35 files.

## Deploy and what I saw

_(To fill in after the deploy: the two users and their tiers, the cited answer
and the abstention in Claude and ChatGPT, the same question giving 15% and 8%.)_

## Defence video

_(Link here.)_

## Practice questions

_(Your answers, e.g. `Practice: 1 A, 2 C, …`.)_

## Reflection

