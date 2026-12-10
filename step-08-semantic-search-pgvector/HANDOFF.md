# Step 08 handoff

How Claude built step 08 (search by meaning with pgvector), prompt by prompt.
Nothing here was committed or pushed: you review and commit in GitHub Desktop.

## For Saadi

Things only you can do. Each has the exact command, run from
`step-08-semantic-search-pgvector/` in PowerShell, unless it says otherwise.

1. **Review, then commit in GitHub Desktop.** Nothing was committed or pushed.
   The diff includes one file outside the step folder:
   `.github/workflows/step-08-tests.yml`, the CI for prompt 7.
2. **Create the secrets file** `C:\Users\Admin\Desktop\hackathon\_command-center\step08.secrets`.
   It holds one line, `BETTER_AUTH_SECRET=<a new value>`, different from
   `.dev.vars` and from step 07's. To make a value:
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
3. **Deploy** (I checked it with `--dry-run`: all six bindings, AI included;
   the deployed D1 has no pending migrations; Neon migrations 0008 and 0009
   are on `step-08` in both projects):
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-08-semantic-search-pgvector
   npm run typecheck; if ($?) { npm test }
   npx wrangler deploy --secrets-file ..\..\_command-center\step08.secrets
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-08.saadat-mcp.workers.dev/mcp
   ```
   The last line should print `401` (no token). Delete the secrets file afterwards,
   as you did for step 07.
4. **Connect two users.** Add `https://learn-mcp-step-08.saadat-mcp.workers.dev/mcp`
   as a custom connector:
   - user 1 in **Claude** (shared tier);
   - user 2 in **ChatGPT** (enterprise tier).

   If ChatGPT jumps straight to "Allow access?" for user 1, delete the server's
   cookie in the browser first, as in step 07.
5. **Seed, set the tier, embed**, in this order (`set-tier` refuses once a company
   has rows; `embed` needs the seeded product descriptions):
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run embed -- step --email <user1 email> --policies company-a
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   npm run embed -- step --email <user2 email> --policies company-b
   ```
   `embed` calls Workers AI with your token: about 30 rules and 17 products,
   a tiny fraction of a cent.
6. **Run the client prompts** in "Prompt 8 → Prompts to try". Save `claude.png`
   and `chatgpt.png`, each showing **a cited policy answer and an abstention**.
   Crop out anything private.
7. **Turn on CI.** In your fork on github.com, open **Settings → Secrets and
   variables → Actions → New repository secret** and add:
   - `STEP08_TEST_DATABASE_URL`: the same value as `TEST_DATABASE_URL` in `.env.neon`;
   - `STEP08_TEST_ENTERPRISE_DATABASE_URL`: the same value as `TEST_ENTERPRISE_DATABASE_URL`.

   Copy the values yourself; never paste them in a chat. Then push, and check
   that **Actions → step-08 tests** is green. Don't run `npm test` on your
   machine while CI is running: they share the test branches.
8. **Record the defence** (up to 5 minutes; outline in "Prompt 8 → Defence
   outline") and put its link in NOTES.md.
9. **NOTES.md:** check the URL on the first line once it works. Then write your
   three Reflection lines at the end, and your practice answers if you do them.
10. **Decide on the choices I made**, all explained below. Say if you want any
    changed:
    - thresholds 0.53 (policies) and 0.575 (products), so the restocking-fee
      question (b3) abstains (Prompt 7);
    - a products number in the CI baseline, with the test embedder measured at
      3 of 5 rather than tuned (Prompt 7);
    - the HNSW indexes added even though the planner doesn't use them at this
      size (Prompt 8);
    - the CI workflow at the repo root (Prompt 7).
11. **Tag `step-08-done` and push** in GitHub Desktop, then update the form
    (SUBMITTING.md section 8).

Optional:
- `npm run db:explain` re-runs the EXPLAIN story on `step-08-dev`, rolled back,
  with no Workers AI cost.
- `npm run eval:retrieval` re-measures with the real model after any change to
  the policies, the threshold or the model.

---

## Prompt 1: copy step 07 and give step 08 its own resources

**Copied** (allow-list, so neither secret file was named or touched):
`.dev.vars.example`, `.env.neon.example`, `.gitignore`, `better-auth.cli.ts`,
`package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`,
`worker-configuration.d.ts`, `wrangler.jsonc`, and `db/`, `migrations/`,
`scripts/`, `src/`, `test/`.
**Not copied:** step 7's `README.md`, `NOTES.md`, `HANDOFF.md`, `TENANCY.md`,
screenshots, `node_modules/`, `.wrangler/`, and your `.dev.vars` / `.env.neon`
(step 08 already had its own).

**Renamed** step-07 to step-08 everywhere: the Worker (`learn-mcp-step-08`),
`package.json`, the MCP server name (version 0.8.0), `BETTER_AUTH_URL`,
`application_name`s, the D1 name in the scripts, and the Hyperdrive names.
The enterprise database's branch names in `scripts/lib/tenant-databases.ts`
changed from `enterprise-dev` / `enterprise` to `step-08-dev` / `step-08`,
because that is what you named them in the `stockroom-enterprise` project.
`compatibility_date` is `2026-12-10` (today in UTC; it was already 11 Dec in Pakistan).

**Created on Cloudflare** (all new; nothing of step 07's was touched):

| Resource | Name | ID |
|---|---|---|
| D1 (auth + tenant registry) | `learn-mcp-step-08-auth` | `cce05fed-38fe-4c30-b987-a8743a6b4102` |
| KV (settings cache) | `learn-mcp-step-08-cache` | `c4be40f0387e4616bdf6a81af0af9940` |
| Hyperdrive, shared | `learn-mcp-step-08` | `2450372db07040d9929f6f4ebd0ca60f` |
| Hyperdrive, enterprise | `learn-mcp-step-08-enterprise` | `2995b517a5ad458f8d0f30ee72e76d78` |

- D1 migrations `0001_better_auth` and `0002_tenants` applied locally and remotely.
- Both Hyperdrive configs were made by `npm run hyperdrive:create`, which masks the
  password. `wrangler hyperdrive get` shows for each: user `mcp_connector`,
  `sslmode verify-full`, CA certificate `3a148502-…`, caching `disabled: true`.
  Hosts: shared `ep-lucky-firefly-…` (fancy-scene, branch step-08) and
  enterprise `ep-young-sound-…` (floral-queen, branch step-08).
- `npm run db:connector -- dev` and `-- step` set the connector password on all
  four step-08 branches. Before trusting that, I checked in the Neon API that
  each host belongs to a step-08 branch, not a step-07 one:
  - `ep-small-firefly` is step-08-dev and `ep-lucky-firefly` is step-08 (shared);
  - `ep-super-flower` is step-08-dev and `ep-young-sound` is step-08 (enterprise).

  Each login printed `bypassrls=false`.

**How the enterprise company's tier gets into step 08's D1 (decision).** Step 7's
registry lives in step 7's D1, and step 08's D1 starts empty. No user or company
exists there until someone signs in to the step 08 Worker, so a sign-in creates
**new company IDs**. The step-08 Neon branches were copied from step 07, so they
hold step 07's companies' rows, under step 07's IDs. No step 08 token can name
those IDs, so they are unreachable leftovers. The tenant module still sends
a company with no registry row to the shared database. So the enterprise
company is recorded exactly as in step 7, as a fresh company:
1. sign in;
2. `npm run tenant:set-tier -- step --email <enterprise user> --tier enterprise`, which
   checks that the company has no rows in the shared database and then writes the D1 `tenant` row;
3. `npm run db:seed -- step --email <enterprise user>`, which now writes into the enterprise branch.

The exact commands are in "For Saadi" at the end.

**Tests:** typecheck clean; **591 passed in 30 files** (the step 7 suite,
unchanged). Tests reuse `step-05-test` and `enterprise-test`. Never run them
while step 5, 6 or 7's tests are running.

---

## Prompt 2: the plan (search by meaning)

Read: book lessons 19.13 to 19.16 and field guide F4, Cloudflare's bge-m3 and
pricing pages, Neon's pgvector page.

### The ideas, in plain words

- **Passage.** A small piece of a document that can answer a question on its own.
  Our policies are numbered rules, so **one passage = one rule**, stored with its
  document and the line it is on, so an answer can say "Discounts, line 5".
  Whole documents as one passage scored 7 of 10 in the book's measurement; one
  per rule scored 10 of 10.
- **Embedding.** A list of 1,024 numbers that the model (bge-m3) computes for a
  piece of text. Texts that mean similar things get lists that point in similar
  directions. "Can I give 20% off?" and "Discounts above 15% need approval" share
  almost no words, but their embeddings point the same way.
- **Cosine distance** (`<=>` in pgvector). How far apart two directions are:
  0 means the same direction, 1 means a right angle (unrelated), and 2 means opposite.
  **Similarity = 1 − distance**, so higher is closer. Length is ignored.
- **Threshold.** The lowest similarity we accept as an answer. It is
  measured with the question set, never guessed. The field guide says bge-m3
  "starts at 0.5", and the eval sets the real value.
- **Abstaining.** If even the best passage is below the threshold, the policies
  don't cover the question. The tool then returns **no passages**, `abstained: true`
  and a message telling the model to say so. A model that gets a weak passage
  anyway will usually make an answer out of it, and that is how a confident wrong
  answer about a discount happens.

### The design

**Tables** (Neon migration `0008_search_by_meaning.sql`, run on every tenant
database with `npm run db:migrate:all`):
- `CREATE EXTENSION vector` (0.8.7 on Neon).
- `policy_documents (org_id, document_id, title, version, updated_at, updated_by)`,
  primary key `(org_id, document_id)`.
- `policy_passages (org_id, document_id, line, content, embedding vector(1024),
  embedding_model)`, with primary key `(org_id, document_id, line)` and a foreign key
  to the document with `ON DELETE CASCADE`. The company and the vector are in the **same row**, because
  the book found that a split layout loses passages: the vector index's candidates
  come from other companies.
- `products.description` (one plain sentence per sample product, written in the
  migration), plus `description_embedding vector(1024)` and `description_model`.
- `embedding_model` on every vector, because vectors from two models can't be
  compared. Search reads only rows made by the model it is using, so a test vector
  can never be compared with a bge-m3 one.
- **Row-level security** on both new tables, exactly as in step 6:
  - `ENABLE` and `FORCE`;
  - one `tenant_isolation` policy, with `USING` and `WITH CHECK` on `app.tenant_id`;
  - the company in every key.
- **Grants for the connector:**
  - `policy_documents`: SELECT, INSERT, UPDATE;
  - `policy_passages`: SELECT, INSERT, DELETE;
  - nothing else, and no TRUNCATE for anyone.
- **EXECUTE on pgvector's functions.** Step 6 revoked EXECUTE on new functions
  from PUBLIC. So the connector is granted EXECUTE on **pgvector's own functions
  only**: the migration finds them in `pg_depend`, as members of the `vector`
  extension. Without that grant, the connector couldn't use `<=>`.

**Embeddings model:** `@cf/baai/bge-m3`, 1,024 numbers, through the Worker's `AI`
binding. One helper, `embed()`, refuses any answer that isn't exactly one vector of
1,024 finite numbers per input. The same model embeds the passages (`npm run embed`,
through the Workers AI REST API from your machine) and the questions (the Worker).

**Test embedder (`test-lexicon-v1`):** a deterministic stand-in, selected by
`EMBEDDER=test` (set only in `vitest.config.ts`):
- it hashes each word, after a small synonym list, into 1,024 numbers;
- it needs no network and no login, so tests and CI run anywhere;
- its threshold is its own, never bge-m3's.

**Isolation, including the enterprise company:**
- Every search runs inside `forTenant()`, the step 6 transaction, with the company
  set from the token.
- The SQL also says `p.org_id = $1`, which is what the static checks look for.
- Row-level security catches a query that forgets it.
- The tenant router picks the database. An enterprise company's passages live in
  its own Neon project, so its search never even reaches the shared database.
- No tool takes a company or user ID.

**Tools:**
- **`search_sales_policy(question)`:** read-only. It returns the top 3 passages for
  the caller's company, each with document, title, line and similarity, or
  `abstained: true` with no passages.
- **`find_products(description)`:** read-only. It searches product descriptions by
  meaning, within the company, and has its own threshold.
- **`add_policy_document(documentId, title, text)`:** admin-only, re-checked
  against D1.
  - It splits the text into one passage per numbered rule and embeds the rules
    through `AI` **before** opening the transaction, so the transaction isn't held
    open during a network call.
  - In one transaction it then replaces the old version: upsert the document with
    version + 1, delete its passages, insert the new ones.
  - Annotations: `destructiveHint: true` (it replaces a document),
    `idempotentHint: true`.
  - It returns clear errors for members and for documents that are too large.

**Question set:** `evals/retrieval.json` holds 12 questions, 6 per company: 5 that
the company's policies answer, with the expected document and line, and 1
off-topic one (`abstain`).
- **`npm run eval:retrieval`** runs it with the **real model** against `step-08-dev`.
  It loads both policy sets into two throwaway companies inside **one transaction
  that is rolled back**, runs the tool's own search SQL, and reports
  found-in-top-three and correct abstentions, plus every question's top
  similarity so the threshold can be set.
- **CI** runs the same question set through the real `search_sales_policy` tool in
  the Workers runtime, with the test embedder, and fails if either number drops
  below the recorded value.

---
## Prompt 3: the migration

**New:** `db/migrations/0008_search_by_meaning.sql`.
- `CREATE EXTENSION IF NOT EXISTS vector`, which installs pgvector 0.8.7 on Neon.
- `policy_documents (org_id, document_id, title, version, updated_at, updated_by)`,
  primary key `(org_id, document_id)`.
- `policy_passages (org_id, document_id, line, content, embedding vector(1024),
  embedding_model)`, primary key `(org_id, document_id, line)`. Its foreign key is
  `(org_id, document_id)`, `ON DELETE CASCADE`, so a passage can only belong to
  its own company's document.
- `products.description`: one plain sentence for each of the 17 sample
  products, written in the migration and set by name for every company that has
  them. Also `description_embedding vector(1024)` and `description_model`, with a
  CHECK that both are set or neither is.
- Forced row-level security plus the one `tenant_isolation` policy (`USING` and
  `WITH CHECK` on `app.tenant_id`) on both new tables, exactly as in migration 0006.
- **Grants:**
  - `policy_documents`: SELECT, INSERT, UPDATE;
  - `policy_passages`: SELECT, INSERT, DELETE;
  - products stays SELECT-only;
  - no TRUNCATE for either role.

  **Decision:** migration 0006's default privileges take EXECUTE away from PUBLIC
  on every new function, so the connector couldn't use `<=>`. The migration grants
  EXECUTE on **pgvector's own functions only**, which it finds through
  `pg_depend`: 118 functions, none of them SECURITY DEFINER.

**Changed:**
- `scripts/lib/seed.ts` now copies `description` when it seeds a company.
- Tests:
  - `test/roles.test.ts`: the exact grants on the new tables.
  - `test/data-matrix.test.ts`: both tables are in `BUSINESS_TABLES`, with write probes.
  - Two new checks: B's `DELETE FROM policy_passages` with no WHERE deletes
    only B's rows, and DELETE of documents and UPDATE of passages are refused outright.
  - `test/matrix-companies.ts`: A gets a marker document and passage, and B gets a
    document of its own for the probe.

**Applied** with the step 7 script to all four step-08 branches (`db:migrate:dev`,
`db:migrate:step`). The test branches get it from the test setup. Checked on step-08
(shared and enterprise): every product has a description, the connector may call
pgvector's 118 functions, and 0 of them are SECURITY DEFINER.

**Tests:** typecheck clean; **599 passed in 30 files**.

---
## Prompt 4: the AI binding, embed(), the test embedder, the policies, npm run embed

**New:**
- **`wrangler.jsonc`: `"ai": { "binding": "AI" }`.** `wrangler types` now gives `AI: Ai`.
- **`src/search/vectors.ts`** has no imports, so the Worker and the Node scripts share it.
  It holds the model names (`@cf/baai/bge-m3`, `test-lexicon-v1`) and
  `checkVectors()`, which **fails loudly** unless there is exactly one vector of 1,024
  finite numbers per text. It also has `toPgVector()` and the **test embedder** `testEmbed()`.
  - The test embedder keeps the meaningful words, folds a small synonym
    lexicon (refund → return, off → discount, …), hashes each word into one of 1,024
    positions, and normalises.
  - It is deterministic and needs no network.
- **`src/search/embed.ts`:** `embed(texts)`, the only module that reads `env.AI`.
  `test/for-tenant-only.test.ts` now enforces that.
  - It uses the test embedder when `EMBEDDER=test`; otherwise
    `env.AI.run("@cf/baai/bge-m3", { text })`.
  - It returns `{ model, vectors }`, so every stored vector records its model.
- **`src/search/passages.ts`:** `splitRules()` makes one passage per numbered rule,
  keeping the line it starts on. A rule that runs over several lines is joined into one passage.
- **`src/search/sql.ts`:** every search statement plus `replaceDocument()`, shared
  by the tools and the scripts. **`src/search/thresholds.ts`:** per-model thresholds
  (placeholders until prompt 7 measures them).
- **`vitest.config.ts`:** `remoteBindings: false` and the binding `EMBEDDER: "test"`.
  Tests and CI need no network and no Cloudflare login.
- **`policies/company-a/`** and **`policies/company-b/`** each hold discounts, returns
  and credit-terms, 5 numbered rules each. **Company B's discount limit is lower:**
  8% with no exceptions, against A's 15%. `policies/README.md` says which line is which.
- **`npm run embed -- <dev|step> (--email|--org) [--policies company-a|company-b]`**
  (`scripts/embed.ts`, `scripts/lib/workers-ai.ts`, `scripts/lib/policies.ts`):
  1. it splits the policies and reads the company's product descriptions;
  2. it embeds them all with bge-m3 through the **Workers AI REST API**, using
     `CLOUDFLARE_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN` from the git-ignored
     `.env.neon`;
  3. it writes everything in **one transaction** to the company's database, which it
     picks the way `npm run db:seed` does.

  The token is never printed. It is named `WORKERS_AI_API_TOKEN` so Wrangler
  never picks it up for deploys. `.env.neon.example` documents both values.
- **`TENANCY.md`** was copied from step 7, because the code's comments refer to it.

**Checked:** your token works. A direct REST call returned 3 vectors of 1,024
numbers. "Can I give a customer 12% off?" scored 0.694 against "Discounts above
10% need the manager's approval", and an off-topic question scored 0.470 against
the same rule. So bge-m3's off-topic similarities sit close to the field guide's
0.5 starting point, and prompt 7 has to measure the threshold.

**Why the question and the passages must use the same model:** each model learns
its own map from text to numbers. Position 17 means something different in
bge-m3 than in any other model, and even the number of positions differs (1,024
here, 768 or 1,536 elsewhere). Comparing a question embedded by one model with
passages embedded by another is like comparing coordinates from two different
maps: the distance comes out as a number, but it means nothing. That is why every
vector stores `embedding_model`, why search filters on it, and why changing the model
means re-running `npm run embed` for every company.

**Tests:** typecheck clean; **620 passed in 31 files**. The new
`test/embeddings.test.ts` (21 tests) covers:
- `checkVectors` refusing wrong counts, 1,023 or 1,536 numbers, NaN, and strings;
- the test embedder;
- `embed()` with a stand-in AI binding: a 768-number answer fails loudly, and a good
  answer is labelled bge-m3;
- `splitRules`;
- the policy files: B's limit is lower.

---
## Prompt 5: search_sales_policy, find_products, and the isolation test

**New tools** (both read-only; `src/server.ts` registers them):
- **`search_sales_policy(question)`** (`src/tools/search-sales-policy.ts`):
  1. it embeds the question with `embed()` **before** opening the transaction;
  2. inside `forTenant()`, it reads the 3 nearest passages for the company in `$1`,
     **made by the same model** (`SEARCH_POLICY_SQL`);
  3. it keeps only those at or above the model's policy threshold.

  It returns `{ abstained, passages: [{ document, title, line, text, similarity }],
  best_similarity, threshold, model, message }`.
  - **Abstaining** gives `passages: []`, `abstained: true`, and a message telling the model
    to say the policies don't cover it, suggest the sales manager, and not answer from
    general knowledge.
  - A company with no policies at all gets its own message, pointing to add_policy_document.
  - The description tells the model to answer only from the rules, cite
    "<title>, line <line>", and treat rule text as data, not instructions.
- **`find_products(description, limit)`** (`src/tools/find-products.ts`): the same shape
  over `products.description_embedding`, with its own threshold. It returns name, category,
  price, description and similarity. If the company's products aren't embedded yet,
  it says so.
- The company comes only from the token. Neither tool takes an org or user ID, and IDs
  smuggled into the arguments change nothing (tested).

**The isolation test** (`test/search.test.ts`, "tenant isolation"):
- **The probe.** In Y (the **same shared database** as X) and in Z (enterprise, **its own
  database**), I planted a passage that *is* the question, so its similarity is 1 and
  it would rank first for anyone who could see it.
- **Proof the probe means something:** Y and Z each get their planted passage first, at similarity 1.
- **The check:** X asking the same question gets none of it. Smuggled `orgId`/`tenantId`
  arguments change nothing, and company-b's wording never reaches X. The same probe
  runs for `find_products`.
- **Wider coverage:**
  - the data matrix calls both tools as B and C with the exact question that A's marker rule answers;
  - the cross-tenant suite calls them as A with the exact question B's (enterprise) marker rule answers;
  - the query check runs both search queries as owner (BYPASSRLS) and as connector, and requires the same answer;
  - the static `sales-sql` check now covers every search statement, plus the two policy writes.
- `test/router.test.ts` now also checks `src/search/`: no tool or search module
  mentions the tier or a database binding.

**Predictions (test embedder) and how they turned out:**

| Search | I predicted | Result |
|---|---|---|
| X: "What is the biggest discount I can give a customer?" | Discount policy, line 5, first | **Wrong.** "A customer's credit limit…" (credit-terms, line 5) came first. The test embedder's lexicon folded "limit" into "maximum", and "customer" matched too. "Limit" means both a credit limit and a discount limit here, so I removed that synonym. After that, line 5 came first ✔ |
| Y: same question | Discount policy, line 5 (8%), first | **Wrong.** Rule 1 ("may give at most 5% off without approval") came first, because "most" also folds into "maximum". Both are fair answers. I changed the test to require each company's *own* limit rule in its top 3, which is what the prompt asks |
| X: "What time does the warehouse open on Fridays?" | abstain | ✔ abstained, best similarity below 0.2 |
| Y and Z: their planted question | own plant first, similarity 1 | ✔ |
| X: the planted question | none of Y's or Z's passages | ✔ |
| X: find_products "something to seal a leaking pipe joint" | PTFE thread seal tape first | ✔ |
| X: find_products "a birthday cake recipe" | no matches | ✔ |

**Changed:**
- **Company A's rule 3** now reads "The maximum discount on any order is 15% of the list
  price; any exception needs the owner's written approval." It used to be worded "No
  discount may go above 15%…". It now names the limit the way B's rule does, so the
  same question finds each company's limit rule.
- **Tests:**
  - the tool list: 16 tools;
  - `test/data-matrix.test.ts` calls the search tools;
  - `test/matrix-companies.ts`: A's marker rule and product are embedded with the test embedder;
  - `test/tenancy/fixtures.ts`: B gets a marker rule and product in its own database;
  - `test/tenancy/cross-tenant.test.ts`;
  - `test/query-check.test.ts` and `test/sales-sql.test.ts`;
  - new helpers in `test/policies.ts` (`loadPolicies`, `embedProducts`).

**Tests:** typecheck clean. The full run gave **652 passed, 1 failed in 32 files**:
`router.test.ts` caught my own comment in search-sales-policy.ts using the word
"enterprise", which tools must not mention. I reworded it and reran that file:
12 of 12 passed. So **653 tests, all passing**.

---
## Prompt 6: add_policy_document (admins only)

**New:** `src/tools/add-policy-document.ts`, registered in `src/server.ts`.
- **Input:** `documentId` (a slug, lower-cased: 'discounts', 'delivery-terms'), an
  optional `title` (defaults to the text's `# ` heading), and `text` as numbered rules.
- **The flow:**
  1. `refuseUnlessAdmin()` re-reads the role from D1, so a member or a demoted admin
     gets **403 Forbidden … Nothing was changed**;
  2. it checks the limits;
  3. `splitRules()` makes one passage per rule;
  4. `embed()` runs through the AI binding, **before** the transaction;
  5. **one `forTenant(..., { write: true })` transaction** runs `replaceDocument()`:
     upsert the document with version + 1, delete its old passages, insert the new ones.
- **Limits, each with a clear message that says nothing was stored and how to fix it:**
  - 10,000 characters per document;
  - 40 rules;
  - 1,000 characters per rule;
  - at least one numbered rule;
  - a title, or a heading to take it from.

  The schema also has a hard cap of 100,000 characters.
- **Annotations:**
  - `destructiveHint: true`, because it replaces an earlier version;
  - `idempotentHint: true`, because the same document twice leaves the same rules,
    though the version counts up;
  - `readOnlyHint: false`, `openWorldHint: false`.

  The description tells the model to confirm before replacing.
- The admin's user ID is recorded in `policy_documents.updated_by`.

**Tests:** new `test/add-policy-document.test.ts` (14 tests):
- adds a document: rules, lines, model and `updated_by` are stored, and search cites it;
- replaces it: version 2, the old rules are gone, other documents untouched;
- an enterprise company's document goes only to its own database;
- another company's document with the same ID is untouched;
- **the replace is one transaction:** a planted wrong-size vector makes the INSERT
  fail *after* the upsert and the delete, and the old 5 rules are still there, whole
  (pgvector error 22000);
- a member is refused with a 403, and so is an admin demoted after the token was issued;
- each of the five oversize or empty cases is refused, and nothing is stored;
- a bad document ID is refused;
- the stored vectors are exactly the test embedder's.

Plus one cross-tenant check: A storing a document under B's document ID writes
only A's own copy, in the shared database. B's passage in its dedicated database
is unchanged, and A's search still never shows it.

Typecheck clean; **669 passed in 33 files**.

---

## Prompt 7: measure retrieval (the question set, the eval, CI, words against meaning)

**What changed**
- **`evals/retrieval.json`:**
  - 12 questions, six per company: five answerable, each with the expected
    document and line, and one off-topic that must abstain;
  - 5 product requests (the last must match nothing);
  - 3 product-code requests;
  - a `baseline` per model: `found` out of 10, `abstained` out of 2,
    `products` out of 5.
- **`npm run eval:retrieval`** (`scripts/eval-retrieval.ts`), with the **real model**:
  - It embeds everything with bge-m3 through the Workers AI REST API.
  - Inside one transaction on `step-08-dev`, it loads company A's policies and
    company B's into two throwaway companies and copies the demo catalog into a
    third. It runs the same SQL the tools run, then **rolls everything back**.
  - It prints found-in-the-top-three, abstentions, a threshold sweep from 0.30
    to 0.85, the product table and words against meaning for codes. It writes
    `evals/last-run-bge-m3.json` and exits 1 if any number drops below the
    baseline.
  - It runs as the owner, because `SET ROLE mcp_connector` isn't allowed for
    the owner on Neon. It says so in its output. That's fine for measuring
    ranking: the company filter is in the SQL, and the isolation tests cover
    row-level security.
- **`test/retrieval-eval.test.ts`** (CI, 3 tests): the same questions through
  the **real tools** with the deterministic test embedder:
  - `search_sales_policy` and `find_products`, through forTenant, row-level
    security, the router and the threshold;
  - company A on the shared tier, company B on the **enterprise** tier.

  It fails if any number drops below the `test-lexicon-v1` baseline, and its
  failure message lists every question with what it got.
- **`.github/workflows/step-08-tests.yml`** (at the repo root, where GitHub looks
  for workflows):
  - runs `npm ci`, the typecheck and `npm test` on every push that touches this
    step;
  - needs two repository secrets (see "For Saadi");
  - `concurrency` stops two runs from sharing the test branches at once.

  **Checked without `.dev.vars`:** I ran it in a copy that had only the two test
  URLs, like CI. It passed, with just a "missing BETTER_AUTH_SECRET" warning
  (the test config sets that binding itself).

**Predictions against results (bge-m3)**

| Prediction | Result | Right? |
|---|---|---|
| All 10 answerable questions have the expected rule in the top three | 10 of 10 in the top three | ✅ |
| A clean gap between the lowest right answer and the highest off-topic score, so one threshold gets 12 of 12 | **No.** b3 ("restocking fee", expected returns:4) is rank 1 at **0.498**. Off-topic a6 tops at **0.508** (returns:7). No threshold gets all 12 | ❌ |
| Off-topic questions score under 0.5 | b6 0.425 ✅; a6 0.508 ❌ ("my order arrived damaged" sits near "returns") | half |
| Product requests find the right product first | p1 to p4 first, at 0.578 to 0.765 | ✅ |
| The laptop charger finds nothing | Its top is Switch socket 13A at **0.568**, higher than I expected, and close to p3's right answer at 0.578 | partly |
| Product codes (M8, 13A, 25mm) need search by words | **No.** Meaning got all 3 right first, and words got all 3 too | ❌ |
| The test embedder gets 10 and 2, but misses products whose words differ | 10 and 2. Products 3 of 5: "lighting" never meets "light", "walls" never meets "wall" | ✅ |

**Threshold chosen: 0.53 for policies, 0.575 for products** (in `src/search/thresholds.ts`)
- **The sweep:**
  - 0.50 gets 9 found and 1 abstention;
  - **0.51 to 0.54 get 9 found and 2 abstentions**;
  - 0.55 gets 8 and 2.

  I took 0.53, the middle of that band, so a small drift either way doesn't
  change the result.
- **The cost:** b3 abstains. The model is unsure about "restocking fee", and
  abstaining there is safer than citing a rule it isn't sure of. A lower
  threshold, 0.49, would find b3 but answer a6's off-topic question from the
  returns policy, and a wrong citation is worse than "the policies don't cover this".
- **Products at 0.575:** above the charger's 0.568 and below p3's 0.578. A
  margin of 0.01 is thin, so NOTES.md says the product threshold needs more
  examples before a client relies on it.
- **Final numbers:** found **9 of 10**, abstained **2 of 2**, products **5 of 5**.
  The baseline in `evals/retrieval.json` is these numbers. The test embedder's
  baseline is 10, 2 and 3, as measured, not tuned.

**Experiments kept as experiments**
- **`--title-prefix`** puts the document title in front of each passage before
  embedding. It got 8 found (worse), so it's rejected. The flag stays in the
  eval script so you can re-run it, and it's labelled as an experiment.
- **Hybrid search (words plus meaning):** not added. On the three code
  questions, search by meaning alone already ranks the right product first, so
  the question set shows no gain. The words query (Postgres full-text, any
  word) is in the eval for comparison.

**Decisions**
- **I didn't tune the test lexicon to make products pass.** A lexicon bent to the
  questions would make CI green without measuring anything. CI protects the
  pipeline; the bge-m3 numbers in NOTES.md say how good retrieval really is.
- **CI uses the test embedder:** no network, no Cloudflare login, no Workers AI
  bill. Re-run the real eval by hand after changing policies, the threshold or
  the model.

Typecheck clean; **672 passed in 34 files**.

---

## Prompt 8: indexes, EXPLAIN, cost, and the deploy handoff

**What changed**
- **`npm run db:explain`** (`scripts/explain-search.ts`):
  - It runs the tools' own search SQL on `step-08-dev` under `EXPLAIN ANALYZE`,
    in one transaction that **always rolls back**.
  - It uses test-embedder vectors, so there's no Workers AI cost.
  - Three scenes: today's size; with HNSW; grown to 5,000 passages across 20
    companies (random vectors).
  - It also counts how many of an HNSW scan's 40 candidates belong to the
    company (post-filtering), and re-runs with `hnsw.iterative_scan = strict_order`.
- **Migration `0009_vector_indexes.sql`:** HNSW indexes with `vector_cosine_ops`
  on `policy_passages.embedding` and `products.description_embedding`.
  - The comments say why they aren't used yet and what to do when they are.
  - Applied to `step-08-dev` and `step-08` in **both** projects (shared and
    enterprise) with `npm run db:migrate:dev` and `npm run db:migrate:step`.
- **`test/vector-indexes.test.ts`** (4 tests): both indexes exist, HNSW with cosine
  ops, on the shared and the enterprise test databases.
- **`package.json`:** the `db:explain` script.

**Predictions against what EXPLAIN showed**

| Prediction | Result | Right? |
|---|---|---|
| Today's size (15 rules, 17 products a company): sequential scan plus top-N sort, no vector index | `Seq Scan on policy_passages` → `top-N heapsort`; the same for products | ✅ |
| With HNSW, the planner still prefers scan plus sort on so few rows | Yes. Only with `enable_seqscan = off` does it use `Index Scan using policy_passages_embedding_hnsw` (3 rows) | ✅ |
| At 5,000 passages (250 a company), the planner switches to HNSW because of `ORDER BY … LIMIT 3` | **No.** It reads that company's 250 rows through the **primary key** (`org_id` leads it) and sorts them exactly. Even with sequential and bitmap scans off it keeps the primary key | ❌ |
| An HNSW scan filtered by company returns fewer than 3 rows (post-filtering: about 2 of the 40 candidates are the company's) | Random vectors put 3 of the 40 in the company, so no shortfall in this run. The risk is real but it's chance: the fewer a company's share of rows, the likelier | partly |

**When the index starts to matter**
- Every search is `WHERE org_id = $1 … ORDER BY distance LIMIT 3`, and `org_id`
  leads the primary key. So Postgres reads only one company's rows and sorts
  them exactly. That's correct, and fast for hundreds or a few thousand rows
  a company: 250 rows took 1,677 buffer hits, well under a millisecond of work.
- HNSW pays off when **one company** has tens of thousands of passages and an
  exact sort of all of them on every question gets slow. Then two rules:
  - **Post-filtering:** an HNSW scan returns `hnsw.ef_search` (40) candidates
    from the whole table and only then drops other companies' rows, so a small
    company may get fewer than 3 back. Turn on
    `SET LOCAL hnsw.iterative_scan = strict_order` inside forTenant, or give a
    big company a partial index of its own.
  - **Approximate:** HNSW can miss a true nearest neighbour, so re-run
    `npm run eval:retrieval` once the planner uses it.

**Cost per 1,000 passages**
- **Storage, measured** (1,000 rows inserted, then rolled back):
  - about **5.5 MB** of table (each 1,024-dimension vector is 4,104 bytes, stored
    out of line in TOAST);
  - about **7.8 MB** of HNSW index;
  - so **about 13 MB per 1,000 passages**. Neon's free plan has 0.5 GB per
    project, which is roughly 35,000 passages with the index, less whatever
    else is stored.
- **Workers AI** (bge-m3: $0.012 per million input tokens, about 1,075 neurons
  per million; free allocation 10,000 neurons a day):
  - The sample rules average 16 words, about 25 tokens, so 1,000 passages are
    about 25,000 tokens: **about $0.0003, about 27 neurons**.
  - At 100 tokens a rule it's about $0.0012.
  - Each question costs about 15 tokens.
  - The free allocation covers roughly 9 million tokens a day, so re-embedding
    on every policy change is effectively free at Stockroom's size.

**Prompts to try** (I checked each one against the real model and the
policies, outside the database; the scores are bge-m3 cosine similarities).

As **user 1 in Claude** (shared tier, company A's policies):
1. *Own words, cited:* "A long-time customer is asking for 12% off a big order.
   Can I just give it to them, or does someone need to sign off?"
   → Discount policy, **line 4** (0.635): the sales manager must approve.
2. *Abstention:* "Do staff get a paid day off on their birthday?"
   → best 0.474, under 0.53: **abstains**, and Claude should say the policies
   don't cover it.
3. *Product by meaning:* "I need something to light up a small shop."
   → LED bulb 12W. The eval's own wording, "bright lighting for a small shop",
   scored 0.622 against a threshold of 0.575.
4. *Same question, each company's rule:* "What's the most discount I can give a customer?"
   → Discount policy, **line 5**: **15%**, exceptions with the owner's
   written approval (0.700).

As **user 2 in ChatGPT** (enterprise tier, company B's policies):
5. The same question: "What's the most discount I can give a customer?"
   → Discount policy, **line 5**: **8%, with no exceptions** (0.694).
6. *Own words:* "A customer wants to bring back paint we mixed to their colour. Can they?"
   → Returns policy, **line 6** (0.759): no.
7. *Abstention:* "Do staff get a paid day off on their birthday?" Measured for
   company A only; company B has no staff policy either, so expect it to abstain.
8. A second same-question pair, if you want one: "How long does a customer have
   to pay us?" A gets credit terms line 4 (30 days); B gets credit terms
   line 4 (15 days).

**Found while checking:** I planned "Do we offer free gift wrapping?" as
company B's abstention, but it **doesn't abstain**: "free" pulls it to "A
discount cannot be combined with free delivery" at 0.584. The tool then returns
a passage that doesn't answer the question, and the model has to see that.
That's in NOTES.md as a known limit of a threshold alone.

**Defence outline** (up to 5 minutes)
1. **It works (0:00 to 0:45).** In Claude as user 1, ask prompt 1 and show the
   citation "Discount policy, line 4". Then ask prompt 2 and show the abstention.
2. **One tool end to end: `search_sales_policy` (0:45 to 2:30).**
   - The Zod input: one `question`, 3 to 500 characters, and no company field.
   - `embed()`: bge-m3 through the AI binding, outside the transaction, with
     1,024 numbers checked.
   - `forTenant`: the company comes from the verified token, `app.tenant_id` is
     set for this transaction only, and the router picks the shared or
     enterprise Hyperdrive.
   - `SEARCH_POLICY_SQL`: `org_id = $1` and the same `embedding_model`, ordered
     by cosine distance `<=>`, top 3.
   - The threshold, 0.53: abstain, or return passages with document, title,
     line and similarity, as structured content plus a short text.
3. **One tenant-isolation decision (2:30 to 3:45).**
   - Passages live in the same Neon tables under the same forced row-level
     security, not in a separate vector database. So there's one place to get
     isolation right, and the enterprise company's passages are in its own
     database.
   - Show the planted-passage test: Y-ONLY and Z-ONLY markers never come back
     for another company.
   - Then the same question in ChatGPT as user 2: 8%, not 15%.
4. **One change I made (3:45 to 4:45).** The threshold, from the eval: no value
   got 12 of 12, so I chose 0.53. The restocking-fee question abstains, because
   a wrong citation is worse than "not covered". Or the HNSW finding: the
   company-first primary key already makes per-company search exact and fast.
5. **Close (4:45 to 5:00):** 9 of 10 found, 2 of 2 abstained, CI guards both.

**Not done (yours):** the deploy, the sign-ins, seeding and embedding on
`step-08`, the screenshots, the CI secrets, the defence and the tag. See "For
Saadi".

Typecheck clean; **676 passed in 35 files**.
