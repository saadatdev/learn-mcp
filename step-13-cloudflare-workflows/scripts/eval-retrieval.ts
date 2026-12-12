import { readFile, writeFile } from "node:fs/promises";
import { Client } from "pg";
import { FIND_PRODUCTS_SQL, SEARCH_POLICY_SQL, replaceDocument } from "../src/search/sql.ts";
import { thresholdsFor } from "../src/search/thresholds.ts";
import { BGE_M3, toPgVector } from "../src/search/vectors.ts";
import { describeTarget } from "./lib/migrations.ts";
import { type PolicySet, isPolicySet, loadPolicySet } from "./lib/policies.ts";
import { copyDemoCompany } from "./lib/seed.ts";
import { embedWithWorkersAi } from "./lib/workers-ai.ts";

// npm run eval:retrieval                     measure with the thresholds in src/search/thresholds.ts
// npm run eval:retrieval -- --threshold 0.6  measure with another policy threshold
//
// The retrieval question set (evals/retrieval.json) against the REAL model,
// bge-m3, through the Workers AI REST API, on the step-13-dev branch:
//  1. embeds every policy rule of both sample companies, every question, and
//     the sample product descriptions and requests;
//  2. inside ONE transaction, loads them into two throwaway companies
//     (eval-company-a, eval-company-b) with the same replaceDocument() the
//     tools use, then switches to the mcp_connector role if it can, so the
//     searches run under row-level security exactly as the Worker's do;
//  3. runs the tools' own search SQL for every question;
//  4. ROLLS BACK, so the branch is left exactly as it was.
// It reports found-in-the-top-three and correct abstentions, every question's
// similarities, and the range of thresholds that gets both right, then writes
// the run to evals/last-run-bge-m3.json.

type Expect = { document: string; line: number } | "abstain";
type Question = { id: string; company: string; question: string; expect: Expect };
type ProductQuestion = { id: string; request: string; expect: string };
type QuestionSet = { questions: Question[]; products: ProductQuestion[]; codes: ProductQuestion[]; baseline: Record<string, { found: number; abstained: number; products?: number }> };
type Hit = { document: string; line: number; similarity: number };
type ProductHit = { name: string; similarity: number };

const QUESTION_SET = "evals/retrieval.json";
const RESULTS = "evals/last-run-bge-m3.json";
const orgFor = (set: string) => `eval-${set}`;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

/** For an answerable question: where the expected rule ranked in the top three (1-3), or null. */
function rankOf(hits: Hit[], expect: Expect): number | null {
  if (expect === "abstain") return null;
  const at = hits.findIndex((h) => h.document === expect.document && h.line === expect.line);
  return at === -1 ? null : at + 1;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const connectionString = process.env.MIGRATE_URL_DEV;
  if (!connectionString) throw new Error("MIGRATE_URL_DEV is not set in .env.neon (the step-13-dev branch, owner, direct connection).");
  const set = JSON.parse(await readFile(QUESTION_SET, "utf8")) as QuestionSet;
  const thresholds = thresholdsFor(BGE_M3);
  const policyThreshold = option(args, "--threshold") ? Number(option(args, "--threshold")) : thresholds.policy;
  const productThreshold = thresholds.product;

  const companies = [...new Set(set.questions.map((q) => q.company))];
  if (!companies.every(isPolicySet)) throw new Error(`Unknown company in ${QUESTION_SET}: ${companies.join(", ")}`);
  const documents = new Map(await Promise.all(companies.map(async (c) => [c, await loadPolicySet(c as PolicySet)] as const)));

  const client = new Client({ connectionString, application_name: "learn-mcp-step-13-eval", enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("BEGIN");
    // The demo products, for the product questions (copied into a throwaway company below).
    const { rows: catalog } = await client.query<{ product_id: number; description: string }>(
      "SELECT p.product_id, p.description FROM products AS p WHERE p.org_id = 'org_demo' AND p.description IS NOT NULL ORDER BY p.product_id",
    );

    // 1. Everything to embed, in one list (100 per Workers AI call).
    // --title-prefix: the experiment of embedding each rule with its document's title in front.
    const withTitle = args.includes("--title-prefix");
    const ruleTexts = companies.flatMap((c) => documents.get(c)!.flatMap((d) => d.passages.map((p) => (withTitle ? `${d.title}: ${p.content}` : p.content))));
    const texts = [
      ...ruleTexts,
      ...set.questions.map((q) => q.question),
      ...catalog.map((p) => p.description),
      ...set.products.map((p) => p.request),
      ...set.codes.map((p) => p.request),
    ];
    console.log(`Embedding ${texts.length} texts with ${BGE_M3} (Workers AI REST API)...`);
    const vectors = (await embedWithWorkersAi(texts)).map(toPgVector);
    let next = 0;
    const take = (n: number) => vectors.slice(next, (next += n));

    // 2. Load the policies and products into throwaway companies (all rolled back at the end).
    for (const company of companies) {
      const orgId = orgFor(company);
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const query = async (sql: string, params: unknown[] = []) => (await client.query(sql, [orgId, ...params])).rows as Array<Record<string, unknown>>;
      for (const doc of documents.get(company)!) {
        await replaceDocument(query, { ...doc, vectors: take(doc.passages.length), model: BGE_M3, updatedBy: "eval-script" });
      }
    }
    const questionVectors = take(set.questions.length);
    const productOrg = orgFor(companies[0]!);
    await copyDemoCompany(client, productOrg);
    const catalogVectors = take(catalog.length);
    await client.query(
      `UPDATE products AS p SET description_embedding = x.embedding::vector, description_model = $2
         FROM unnest($3::int[], $4::text[]) AS x (product_id, embedding) WHERE p.org_id = $1 AND p.product_id = x.product_id`,
      [productOrg, BGE_M3, catalog.map((p) => p.product_id), catalogVectors],
    );
    const productVectors = take(set.products.length);
    const codeVectors = take(set.codes.length);

    // Search as the Worker does: the connector role, under row-level security, if this owner may switch to it.
    let role = "mcp_connector (row-level security on)";
    await client.query("SAVEPOINT before_role");
    try {
      await client.query("SET LOCAL ROLE mcp_connector");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT before_role");
      role = "the owner (this owner can't SET ROLE mcp_connector; the queries' own org_id = $1 filters still apply)";
    }

    // 3. Every question, through the tool's own SQL.
    const asCompany = async <T>(orgId: string, sql: string, params: unknown[]): Promise<T[]> => {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return (await client.query(sql, [orgId, ...params])).rows as T[];
    };
    const policyRuns = [];
    for (const [i, q] of set.questions.entries()) {
      const rows = await asCompany<{ document_id: string; line: number; similarity: number }>(orgFor(q.company), SEARCH_POLICY_SQL, [questionVectors[i], BGE_M3]);
      policyRuns.push({ ...q, hits: rows.map((r) => ({ document: r.document_id, line: r.line, similarity: r3(r.similarity) })) });
    }
    const productRuns: Array<ProductQuestion & { hits: Array<{ name: string; similarity: number }> }> = [];
    for (const [i, p] of set.products.entries()) {
      const rows = await asCompany<{ name: string; similarity: number }>(productOrg, FIND_PRODUCTS_SQL, [productVectors[i], BGE_M3, 3]);
      productRuns.push({ ...p, hits: rows.map((r) => ({ name: r.name, similarity: r3(r.similarity) })) });
    }
    // Search by words beside search by meaning, for product codes (prompt 7).
    const codeRuns = [];
    for (const [i, c] of set.codes.entries()) {
      const meaning = await asCompany<{ name: string; similarity: number }>(productOrg, FIND_PRODUCTS_SQL, [codeVectors[i], BGE_M3, 3]);
      const words = await asCompany<{ name: string; rank: number }>(
        productOrg,
        `SELECT p.name, ts_rank(to_tsvector('english', p.name || ' ' || coalesce(p.description, '')), q.query)::float8 AS rank
           FROM products AS p,
                -- Any of the request's words (OR), not all of them: "I need 13A sockets" has no product with "need".
                LATERAL (SELECT replace(plainto_tsquery('english', $2)::text, '&', '|')::tsquery AS query) AS q
          WHERE p.org_id = $1 AND to_tsvector('english', p.name || ' ' || coalesce(p.description, '')) @@ q.query
          ORDER BY rank DESC, p.name LIMIT 3`,
        [c.request],
      );
      codeRuns.push({ ...c, meaning: meaning.map((r) => ({ name: r.name, similarity: r3(r.similarity) })), words: words.map((r) => ({ name: r.name, rank: r3(r.rank) })) });
    }

    // 4. Leave the branch exactly as it was.
    await client.query("ROLLBACK");

    // ---- Report ----
    const answerable = policyRuns.filter((q) => q.expect !== "abstain");
    const offTopic = policyRuns.filter((q) => q.expect === "abstain");
    const scoreAt = (t: number) => ({
      found: answerable.filter((q) => {
        const rank = rankOf(q.hits, q.expect);
        return rank !== null && q.hits[rank - 1]!.similarity >= t;
      }).length,
      abstained: offTopic.filter((q) => (q.hits[0]?.similarity ?? 0) < t).length,
    });
    const score = scoreAt(policyThreshold);

    console.log(`\nRetrieval on ${describeTarget(connectionString)} as ${role}; rolled back.${withTitle ? " Rules embedded WITH their document title." : ""}\n`);
    console.log(`Policy questions (threshold ${policyThreshold}):`);
    console.table(
      policyRuns.map((q) => {
        const rank = rankOf(q.hits, q.expect);
        const top = q.hits[0];
        const ok = q.expect === "abstain" ? (top?.similarity ?? 0) < policyThreshold : rank !== null && q.hits[rank - 1]!.similarity >= policyThreshold;
        return {
          id: q.id,
          expected: q.expect === "abstain" ? "abstain" : `${q.expect.document}:${q.expect.line}`,
          top: top ? `${top.document}:${top.line} (${top.similarity})` : "-",
          "expected rank": rank ?? "-",
          "expected sim": rank ? q.hits[rank - 1]!.similarity : "-",
          result: ok ? "ok" : "MISS",
        };
      }),
    );

    // The thresholds at which every answerable question is found AND every off-topic one abstains.
    const sweep = [];
    for (let t = 0.3; t <= 0.85001; t += 0.01) sweep.push({ threshold: r3(t), ...scoreAt(t) });
    const best = Math.max(...sweep.map((s) => s.found + s.abstained));
    const perfect = sweep.filter((s) => s.found === answerable.length && s.abstained === offTopic.length);
    const range = perfect.length ? [perfect[0]!.threshold, perfect.at(-1)!.threshold] : null;
    const highestOffTopic = Math.max(...offTopic.map((q) => q.hits[0]?.similarity ?? 0));
    const lowestFound = Math.min(...answerable.map((q) => {
      const rank = rankOf(q.hits, q.expect);
      return rank ? q.hits[rank - 1]!.similarity : 0;
    }));
    console.log(`Lowest similarity of an expected rule: ${lowestFound}; highest top similarity of an off-topic question: ${highestOffTopic}.`);
    console.log(range ? `Thresholds that get all ${answerable.length} found and all ${offTopic.length} abstained: ${range[0]} to ${range[1]}.` : `No threshold gets everything right; the best gets ${best} of ${policyRuns.length}.`);

    console.log(`\nProduct requests (find_products, threshold ${productThreshold}):`);
    const productOk = (p: (typeof productRuns)[number]): boolean =>
      p.expect === "none" ? (p.hits[0]?.similarity ?? 0) < productThreshold : p.hits[0]?.name === p.expect && p.hits[0]!.similarity >= productThreshold;
    console.table(productRuns.map((p) => ({ id: p.id, request: p.request, expected: p.expect, top: p.hits.map((h) => `${h.name} (${h.similarity})`).join("; "), result: productOk(p) ? "ok" : "MISS" })));
    const productsFound = productRuns.filter(productOk).length;
    console.log("\nProduct codes: search by meaning against search by words (full-text, english):");
    console.table(codeRuns.map((c) => ({ id: c.id, request: c.request, expected: c.expect, "meaning top": `${c.meaning[0]?.name} (${c.meaning[0]?.similarity})`, "words top": c.words[0] ? `${c.words[0].name} (${c.words[0].rank})` : "(no match)", "meaning ok": c.meaning[0]?.name === c.expect, "words ok": c.words[0]?.name === c.expect })));

    const baseline = set.baseline[BGE_M3];
    console.log(`\nFound in the top three: ${score.found} of ${answerable.length}. Correct abstentions: ${score.abstained} of ${offTopic.length}.` + (baseline ? ` (Baseline ${baseline.found} and ${baseline.abstained}.)` : ""));
    console.log(`Product requests right: ${productsFound} of ${productRuns.length}.` + (baseline?.products !== undefined ? ` (Baseline ${baseline.products}.)` : ""));

    await writeFile(
      RESULTS,
      JSON.stringify({ model: BGE_M3, ranAt: new Date().toISOString(), role, policyThreshold, productThreshold, score: { ...score, products: productsFound }, thresholdRange: range, lowestFound, highestOffTopic, policyRuns, productRuns, codeRuns, sweep }, null, 2) + "\n",
    );
    console.log(`Written to ${RESULTS}.`);
    if (baseline && (score.found < baseline.found || score.abstained < baseline.abstained || productsFound < (baseline.products ?? 0))) process.exitCode = 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `Eval stopped: ${error.message}` : error);
  process.exitCode = 1;
});
