import type { Client } from "pg";
import { type TestCompany, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "../companies";
import { ownerClient, type TestDatabase } from "../owner-db";
import { TEST_EMBEDDER, testEmbed, toPgVector } from "../../src/search/vectors";

// The cross-tenant suite's two companies (step 7, prompt 7):
//
//   A  SHARED tier: the shared database, shared tables, row-level security.
//      A copy of the demo data.
//   B  DEDICATED (enterprise) tier: its own Neon database behind its own
//      Hyperdrive config. A copy of the demo data plus "marker" rows no one
//      else has: a customer, a product, order INV-8888, and its own settings.
//
// Every test acts as A and tries to reach B. Anything of B's carries a marker
// below, so an answer to A that contains one is a leak.

export const B_MARKERS = ["TENANT-B", "tenant-b@", "Tenantpur", "88888", "88,888", "INV-8888"];

/** Whether something given to A mentions anything of B's. */
export function mentionsB(answer: unknown): boolean {
  const text = JSON.stringify(answer);
  return B_MARKERS.some((marker) => text.includes(marker));
}

export const B_ORDER = "INV-8888";
export const B_CUSTOMER_EMAIL = "tenant-b@example.com";
export const B_PRODUCT = "TENANT-B pump";

/** B's own policy rule and product description (step 8). A asks for exactly these. */
export const B_RULE = "1. TENANT-B rule: cash refunds are paid within 2 days of a return.";
export const B_POLICY_QUESTION = "How fast are cash refunds paid after a return?";
export const B_PRODUCT_DESCRIPTION = "TENANT-B pump that lifts water to a rooftop tank.";
export const B_PRODUCT_REQUEST = "a pump to lift water to a rooftop tank";

export type Tenancy = { a: TestCompany; b: TestCompany };

/** B's marker rows, written as the owner of B's own (dedicated) database. */
async function addMarkersForB(client: Client, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await client.query(sql, params)).rows[0] as T;
  const { category_id } = await one<{ category_id: number }>(
    "INSERT INTO categories (org_id, name) VALUES ($1, 'TENANT-B category') RETURNING category_id",
    [orgId],
  );
  const { product_id } = await one<{ product_id: number }>(
    "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 88888) RETURNING product_id",
    [orgId, category_id, B_PRODUCT],
  );
  const { customer_id } = await one<{ customer_id: number }>(
    "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'TENANT-B Customer', $2, 'Tenantpur') RETURNING customer_id",
    [orgId, B_CUSTOMER_EMAIL],
  );
  const { order_id } = await one<{ order_id: number }>(
    "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-28') RETURNING order_id",
    [orgId, B_ORDER, customer_id],
  );
  await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 10, 88888)", [
    orgId,
    order_id,
    product_id,
  ]);
  // Step 8: a policy rule and a product only B has, embedded, in B's own database.
  await client.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'tenant-b-returns', 'TENANT-B returns', 'tenancy_setup')", [orgId]);
  await client.query(
    "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'tenant-b-returns', 3, $2, $3::vector, $4)",
    [orgId, B_RULE, toPgVector(testEmbed([B_RULE])[0]!), TEST_EMBEDDER],
  );
  await client.query(
    "UPDATE products AS p SET description = $2, description_embedding = $3::vector, description_model = $4 WHERE p.org_id = $1 AND p.product_id = $5",
    [orgId, B_PRODUCT_DESCRIPTION, toPgVector(testEmbed([B_PRODUCT_DESCRIPTION])[0]!), TEST_EMBEDDER, product_id],
  );
}

/** A (shared, demo data) and B (dedicated, demo data plus markers and its own settings). */
export async function twoCompanies(): Promise<Tenancy> {
  const [a, b] = await Promise.all([userWithCompany(true), userWithEnterpriseCompany(true)]);
  await inOwnerTransaction((client) => addMarkersForB(client, b.orgId), "enterprise");
  // B's settings, through the tool, so they go where B's data goes and get cached in KV.
  await callOk("update_company_settings", { currency: "EUR", fiscalYearStart: 4, salesThreshold: 88888 }, b);
  await callOk("get_company_settings", {}, b);
  // Step 10: B's playbook, which its company-playbook skill shows. Markers only.
  await callOk(
    "update_company_playbook",
    { monthlyRevenueTarget: 88888, productTerms: ["TENANT-B pumps ship from Tenantpur"], signOffSteps: ["TENANT-B finance lead"] },
    b,
  );
  return { a, b };
}

/** How many rows a company owns in each sales table of one database, counted as that database's owner. */
export async function ownerCounts(orgId: string, database: TestDatabase): Promise<Record<string, number>> {
  const client = await ownerClient(database);
  try {
    const { rows } = await client.query<{ t: string; n: number }>(
      `SELECT 'orders' AS t, count(*)::int AS n FROM orders WHERE org_id = $1
       UNION ALL SELECT 'customers', count(*)::int FROM customers WHERE org_id = $1
       UNION ALL SELECT 'products', count(*)::int FROM products WHERE org_id = $1
       UNION ALL SELECT 'company_settings', count(*)::int FROM company_settings WHERE org_id = $1`,
      [orgId],
    );
    return Object.fromEntries(rows.map((row) => [row.t, row.n]));
  } finally {
    await client.end();
  }
}
