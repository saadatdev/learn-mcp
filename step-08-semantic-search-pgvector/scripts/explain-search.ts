import { Client } from "pg";
import { FIND_PRODUCTS_SQL, SEARCH_POLICY_SQL, replaceDocument } from "../src/search/sql.ts";
import { TEST_EMBEDDER, testEmbed, toPgVector } from "../src/search/vectors.ts";
import { describeTarget } from "./lib/migrations.ts";
import { loadPolicySet } from "./lib/policies.ts";
import { copyDemoCompany } from "./lib/seed.ts";

// npm run db:explain
//
// Does a search use a vector index? EXPLAIN ANALYZE of the tools' own search
// SQL on the step-08-dev branch, in ONE transaction that always ROLLS BACK, so
// the branch is left exactly as it was. Vectors come from the test embedder
// (no Workers AI calls, no cost): the plan depends on row counts and indexes,
// not on which model made the numbers.
//
//  1. Today's size: one company with its 15 policy rules and 17 products.
//  2. The same, with an HNSW index (created here if migration 0009 isn't applied yet).
//  3. Grown: SYNTHETIC_COMPANIES companies x PASSAGES_EACH passages of random
//     vectors, analyzed, to see what the planner picks then, and why an
//     approximate index filtered by company can return FEWER rows than asked
//     for (post-filtering), unless pgvector's iterative scan is on.

const SYNTHETIC_COMPANIES = 20;
const PASSAGES_EACH = 250;
const ORG = "explain-company-a";

function plan(rows: Array<Record<string, unknown>>): string {
  // The 1,024 numbers of the question's vector would bury the plan: shorten them.
  return rows.map((r) => `    ${String(r["QUERY PLAN"]).replace(/'\[[^\]]*\]'::vector/g, "'[1,024 numbers]'::vector")}`).join("\n");
}

async function main(): Promise<void> {
  const connectionString = process.env.MIGRATE_URL_DEV;
  if (!connectionString) throw new Error("MIGRATE_URL_DEV is not set in .env.neon (the step-08-dev branch, owner, direct connection).");
  const client = new Client({ connectionString, application_name: "learn-mcp-step-08-explain", enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  console.log(`On ${describeTarget(connectionString)}, inside a transaction that is rolled back at the end.\n`);

  const question = toPgVector(testEmbed(["What's the most discount I can give a customer?"])[0]!);
  const request = toPgVector(testEmbed(["bright lighting for a small shop"])[0]!);
  const explain = async (sql: string, params: unknown[]) =>
    plan((await client.query(`EXPLAIN (ANALYZE, COSTS, TIMING OFF, SUMMARY OFF) ${sql}`, params)).rows);
  const searchPolicies = () => explain(SEARCH_POLICY_SQL, [ORG, question, TEST_EMBEDDER]);
  const findProducts = () => explain(FIND_PRODUCTS_SQL, [ORG, request, TEST_EMBEDDER, 5]);

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);

    // 1. Today's size.
    const query = async (sql: string, params: unknown[] = []) => (await client.query(sql, [ORG, ...params])).rows as Array<Record<string, unknown>>;
    for (const doc of await loadPolicySet("company-a")) {
      const vectors = testEmbed(doc.passages.map((p) => p.content)).map(toPgVector);
      await replaceDocument(query, { ...doc, vectors, model: TEST_EMBEDDER, updatedBy: "explain-script" });
    }
    await copyDemoCompany(client, ORG);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
    const { rows: products } = await client.query<{ product_id: number; description: string }>(
      "SELECT p.product_id, p.description FROM products AS p WHERE p.org_id = $1 AND p.description IS NOT NULL ORDER BY p.product_id",
      [ORG],
    );
    await client.query(
      `UPDATE products AS p SET description_embedding = x.embedding::vector, description_model = $2
         FROM unnest($3::int[], $4::text[]) AS x (product_id, embedding) WHERE p.org_id = $1 AND p.product_id = x.product_id`,
      [ORG, TEST_EMBEDDER, products.map((p) => p.product_id), testEmbed(products.map((p) => p.description)).map(toPgVector)],
    );
    const { rows: sizes } = await client.query<{ passages: number; products: number }>(
      "SELECT (SELECT count(*)::int FROM policy_passages) AS passages, (SELECT count(*)::int FROM products WHERE description_embedding IS NOT NULL) AS products",
    );
    const { rows: existing } = await client.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexdef ILIKE '%USING hnsw%' ORDER BY indexname",
    );
    console.log(`1. Today's size: ${sizes[0]!.passages} passages and ${sizes[0]!.products} embedded products on the whole branch.`);
    console.log(`   HNSW indexes already on the branch: ${existing.length ? existing.map((r) => r.indexname).join(", ") : "none"}.`);
    console.log(`   search_sales_policy:\n${await searchPolicies()}`);
    console.log(`   find_products:\n${await findProducts()}\n`);

    // 2. With an HNSW index.
    if (existing.length === 0) {
      await client.query("CREATE INDEX explain_passages_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops)");
      await client.query("CREATE INDEX explain_products_hnsw ON products USING hnsw (description_embedding vector_cosine_ops)");
    }
    await client.query("ANALYZE policy_passages");
    await client.query("ANALYZE products");
    console.log("2. With HNSW indexes (cosine):");
    console.log(`   search_sales_policy, planner's choice:\n${await searchPolicies()}`);
    await client.query("SET LOCAL enable_seqscan = off");
    console.log(`   search_sales_policy, sequential scans discouraged (shows the index CAN be used):\n${await searchPolicies()}`);
    await client.query("SET LOCAL enable_seqscan = on");
    console.log(`   find_products, planner's choice:\n${await findProducts()}\n`);

    // 3. Grown: many companies, many passages (random vectors; rolled back).
    console.log(`3. Grown: adding ${SYNTHETIC_COMPANIES} companies x ${PASSAGES_EACH} passages (random vectors)...`);
    await client.query(
      `INSERT INTO policy_documents (org_id, document_id, title, updated_by)
         SELECT 'explain-synthetic-' || c, 'handbook', 'Synthetic handbook', 'explain-script' FROM generate_series(1, $1::int) AS c`,
      [SYNTHETIC_COMPANIES],
    );
    await client.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         SELECT 'explain-synthetic-' || c, 'handbook', l, 'Synthetic rule ' || l,
                -- g ties the aggregate to the inner series, so each row gets its own random vector
                (SELECT array_agg(random() - 0.5 + 0 * g * c * l)::vector FROM generate_series(1, 1024) AS g), $3
           FROM generate_series(1, $1::int) AS c, generate_series(1, $2::int) AS l`,
      [SYNTHETIC_COMPANIES, PASSAGES_EACH, TEST_EMBEDDER],
    );
    await client.query("ANALYZE policy_passages");
    const total = SYNTHETIC_COMPANIES * PASSAGES_EACH + Number(sizes[0]!.passages);
    const synthetic = "explain-synthetic-1";
    const randomQuestion = (await client.query<{ v: string }>("SELECT (SELECT array_agg(random() - 0.5) FROM generate_series(1, 1024))::vector::text AS v")).rows[0]!.v;
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [synthetic]);
    console.log(`   ${total} passages in all; one company has ${PASSAGES_EACH} of them.`);
    console.log(`   search_sales_policy for that company, planner's choice:\n${await explain(SEARCH_POLICY_SQL, [synthetic, randomQuestion, TEST_EMBEDDER])}`);

    // What an HNSW scan filtered by company sees: the index hands back its
    // ef_search (default 40) nearest candidates from EVERY company, and only
    // then does the WHERE drop the other companies' rows.
    const { rows: ef } = await client.query<{ ef: string }>("SELECT current_setting('hnsw.ef_search') AS ef");
    const { rows: nearest } = await client.query<{ own: number }>(
      `SELECT count(*) FILTER (WHERE org_id = $1)::int AS own
         FROM (SELECT org_id FROM policy_passages ORDER BY embedding <=> $2::vector LIMIT $3::int) AS candidates`,
      [synthetic, randomQuestion, Number(ef[0]!.ef)],
    );
    console.log(`   Post-filtering: of the ${ef[0]!.ef} nearest passages on the whole branch (what one HNSW scan returns), ${nearest[0]!.own} belong to that company.`);
    console.log(`   A search that asks for ${3} would get ${Math.min(3, nearest[0]!.own)} if the planner used the HNSW index without iterative scan.`);
    // Push the planner toward the HNSW index (no sequential or bitmap scans) to
    // see what the tool would get if the planner ever chose it.
    await client.query("SET LOCAL enable_seqscan = off");
    await client.query("SET LOCAL enable_bitmapscan = off");
    const forced = await client.query(SEARCH_POLICY_SQL, [synthetic, randomQuestion, TEST_EMBEDDER]);
    const forcedPlan = await explain(SEARCH_POLICY_SQL, [synthetic, randomQuestion, TEST_EMBEDDER]);
    console.log(`   With sequential and bitmap scans off: ${forced.rows.length} rows.\n${forcedPlan}`);
    await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
    const iterative = await client.query(SEARCH_POLICY_SQL, [synthetic, randomQuestion, TEST_EMBEDDER]);
    console.log(`   Same, with hnsw.iterative_scan = strict_order: ${iterative.rows.length} rows.`);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
    console.log("\nRolled back: nothing on the branch changed.");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `Explain stopped: ${error.message}` : error);
  process.exitCode = 1;
});
