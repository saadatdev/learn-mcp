import { Client } from "pg";
import { replaceDocument } from "../src/search/sql.ts";
import { BGE_M3, EmbeddingError, toPgVector } from "../src/search/vectors.ts";
import { AuthDbError, D1_LABEL, isTarget, neonStage, pickCompany } from "./lib/auth-db.ts";
import { describeTarget } from "./lib/migrations.ts";
import { POLICY_SETS, isPolicySet, loadPolicySet } from "./lib/policies.ts";
import { TenantDatabaseError, databaseForBinding, ownerUrlOf } from "./lib/tenant-databases.ts";
import { WorkersAiError, embedWithWorkersAi } from "./lib/workers-ai.ts";

// npm run embed -- <dev|staging|step> --email you@example.com --policies company-a
// npm run embed -- <dev|staging|step> --org <company id>      --policies company-b
// npm run embed -- <dev|staging|step> --email you@example.com              (products only)
//
// Loads one company's sales policies and makes its products searchable:
//  1. splits each policy document into one passage per numbered rule;
//  2. reads the company's product descriptions;
//  3. embeds all of it with bge-m3 through the Workers AI REST API (your
//     WORKERS_AI_API_TOKEN, from .env.neon);
//  4. writes it in ONE transaction, as the database owner, with the company set
//     exactly as forTenant() does: each document replaced (version + 1, old
//     passages deleted), each product's description_embedding filled.
// The company's data goes to the database the tenant registry names for it
// (shared or enterprise), like npm run db:seed. Seed the company first.
//
//   dev      the dev branches, with the LOCAL D1 used by npm run dev
//   staging  the dev branches, with the STAGING D1 (learn-mcp-step-18-staging-auth)
//   step     the step branches, with the PRODUCTION D1 (learn-mcp-step-18-auth)

const USAGE = `Usage: npm run embed -- <dev|staging|step> (--email you@example.com | --org <company id>) [--policies ${POLICY_SETS.join("|")}]`;

class EmbedError extends Error {}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

async function main(): Promise<void> {
  const [target, ...args] = process.argv.slice(2);
  if (!isTarget(target)) throw new EmbedError(USAGE);
  // Staging shares the dev Neon branches; it has its own D1 (scripts/lib/auth-db.ts).
  const stage = neonStage(target);
  const set = option(args, "--policies");
  if (set !== undefined && !isPolicySet(set)) throw new EmbedError(`--policies must be one of ${POLICY_SETS.join(", ")}.\n${USAGE}`);

  const company = pickCompany(target, { org: option(args, "--org"), email: option(args, "--email") }, USAGE);
  const db = databaseForBinding(company.database);
  const connectionString = ownerUrlOf(db, stage);
  console.log(`"${company.name}" (${company.orgId}) is ${company.tier} tier in the ${D1_LABEL[target]} registry: its data lives in ${db.name} (${db.branch[stage]}).`);

  const documents = set ? await loadPolicySet(set) : [];
  const client = new Client({ connectionString, application_name: "learn-mcp-step-18-embed", enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    // The company's product descriptions (a short read; the embedding happens outside any transaction).
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);
    const { rows: products } = await client.query<{ product_id: number; description: string }>(
      "SELECT p.product_id, p.description FROM products AS p WHERE p.org_id = $1 AND p.description IS NOT NULL ORDER BY p.product_id",
      [company.orgId],
    );
    await client.query("COMMIT");
    if (products.length === 0 && documents.length === 0) {
      throw new EmbedError(`${company.orgId} has no products with a description and no --policies were given. Seed it first: npm run db:seed -- ${target} --org ${company.orgId}`);
    }

    // One call per 100 texts: every rule of every document, then every product.
    const texts = [...documents.flatMap((d) => d.passages.map((p) => p.content)), ...products.map((p) => p.description)];
    console.log(`Embedding ${texts.length} text(s) with ${BGE_M3}, for ${describeTarget(connectionString)}...`);
    const vectors = (await embedWithWorkersAi(texts)).map(toPgVector);

    // All of it, or none of it.
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);
      const query = async (sql: string, params: unknown[] = []) => (await client.query(sql, [company.orgId, ...params])).rows as Array<Record<string, unknown>>;
      let next = 0;
      const stored: Array<{ document: string; title: string; passages: number; version: number }> = [];
      for (const doc of documents) {
        const docVectors = vectors.slice(next, next + doc.passages.length);
        next += doc.passages.length;
        const { version, passages } = await replaceDocument(query, { ...doc, vectors: docVectors, model: BGE_M3, updatedBy: "embed-script" });
        stored.push({ document: doc.documentId, title: doc.title, passages, version });
      }
      // Products: only the owner writes embeddings (the connector can't UPDATE products).
      const productVectors = vectors.slice(next);
      if (products.length > 0) {
        await query(
          `UPDATE products AS p SET description_embedding = x.embedding::vector, description_model = $2
             FROM unnest($3::int[], $4::text[]) AS x (product_id, embedding)
            WHERE p.org_id = $1 AND p.product_id = x.product_id`,
          [BGE_M3, products.map((p) => p.product_id), productVectors],
        );
      }
      await client.query("COMMIT");
      if (stored.length > 0) console.table(stored);
      console.log(`Done: ${stored.reduce((n, d) => n + d.passages, 0)} passage(s) in ${stored.length} document(s), and ${products.length} product description(s), embedded with ${BGE_M3}.`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const known = [EmbedError, AuthDbError, TenantDatabaseError, WorkersAiError, EmbeddingError].some((kind) => error instanceof kind);
  console.error(known ? `Embed stopped: ${(error as Error).message}` : error);
  process.exitCode = 1;
});
