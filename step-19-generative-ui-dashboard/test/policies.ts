/// <reference types="vite/client" />
import type { Client } from "pg";
import { splitRules } from "../src/search/passages";
import { replaceDocument } from "../src/search/sql";
import { TEST_EMBEDDER, testEmbed, toPgVector } from "../src/search/vectors";
import { inOwnerTransaction, type TestCompany } from "./companies";
import type { TestDatabase } from "./owner-db";

// Load the sample policies (policies/company-a or company-b) into a test
// company, embedded with the test embedder, exactly as `npm run embed` loads
// them with bge-m3: one passage per rule, through the same replaceDocument().

export type PolicySet = "company-a" | "company-b";

const FILES = import.meta.glob<string>("../policies/*/*.md", { query: "?raw", import: "default", eager: true });

/** The documents of one set: ID (file name), title and passages. */
export function policyDocuments(set: PolicySet): Array<{ documentId: string; title: string; passages: Array<{ line: number; content: string }> }> {
  return Object.entries(FILES)
    .filter(([file]) => file.startsWith(`../policies/${set}/`))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, text]) => {
      const { title, passages } = splitRules(text);
      return { documentId: file.split("/").pop()!.replace(/\.md$/, ""), title: title!, passages };
    });
}

/** As the owner of the company's database, with the company set: store every document of the set. */
async function store(client: Client, orgId: string, set: PolicySet): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const query = async (sql: string, params: unknown[] = []) => (await client.query(sql, [orgId, ...params])).rows as Array<Record<string, unknown>>;
  for (const doc of policyDocuments(set)) {
    const vectors = testEmbed(doc.passages.map((p) => p.content)).map(toPgVector);
    await replaceDocument(query, { ...doc, vectors, model: TEST_EMBEDDER, updatedBy: "test_setup" });
  }
}

/** Give `company` the sample policies of `set`, in its own database. */
export async function loadPolicies(company: TestCompany, set: PolicySet): Promise<void> {
  const database: TestDatabase = company.tier === "enterprise" ? "enterprise" : "shared";
  await inOwnerTransaction((client) => store(client, company.orgId, set), database);
}

/** Embed every described product of `company` with the test embedder (what `npm run embed` does with bge-m3). */
export async function embedProducts(company: TestCompany): Promise<void> {
  const database: TestDatabase = company.tier === "enterprise" ? "enterprise" : "shared";
  await inOwnerTransaction(async (client) => {
    const { rows } = await client.query<{ product_id: number; description: string }>(
      "SELECT p.product_id, p.description FROM products AS p WHERE p.org_id = $1 AND p.description IS NOT NULL",
      [company.orgId],
    );
    for (const row of rows) {
      await client.query(
        "UPDATE products AS p SET description_embedding = $3::vector, description_model = $4 WHERE p.org_id = $1 AND p.product_id = $2",
        [company.orgId, row.product_id, toPgVector(testEmbed([row.description])[0]!), TEST_EMBEDDER],
      );
    }
  }, database);
}
