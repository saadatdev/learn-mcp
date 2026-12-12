import type { Client } from "pg";
import { TEST_EMBEDDER, testEmbed, toPgVector } from "../src/search/vectors";
import { type TestCompany, inOwnerTransaction, userWithCompany } from "./companies";
import { claimsOf } from "./oauth";

// Three companies for the data matrix and the query check:
//   A  a copy of the demo data, plus "marker" rows no other company has
//      (and its own company settings);
//   B  a copy of the demo data, plus one order (INV-9990) A doesn't have;
//   C  no data at all.
// Anything A owns carries the word MATRIX-A (or the city Matrixabad, or the
// price 77777), so a tool answer that contains it, given to B or C, is a leak.

export const MARKERS = ["MATRIX-A", "matrix-a@", "Matrixabad", "77777", "77,777"];

/** Whether a tool's answer mentions anything of company A's. */
export function mentionsA(answer: unknown): boolean {
  const text = JSON.stringify(answer);
  return MARKERS.some((marker) => text.includes(marker));
}

/** B's own import (step 12), so the write probe has something of B's to add a row outcome to. */
export const B_IMPORT = "6b000000-0000-4000-8000-00000000000b";
/** A's marker import: only A's user may ever see it. */
export const A_IMPORT = "6a000000-0000-4000-8000-00000000000a";

/**
 * Step 12: one finished import for a company's user, with one failed row.
 * A's label and reason carry the marker, so a get_import_status leak shows.
 */
async function addImport(client: Client, orgId: string, userId: string, importId: string, label: string): Promise<void> {
  await client.query(
    "INSERT INTO imports (org_id, import_id, started_by, label, status, total_rows, total_batches, finished_at) VALUES ($1, $2, $3, $4, 'finished', 1, 1, now())",
    [orgId, importId, userId, label],
  );
  await client.query(
    "INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason) VALUES ($1, $2, 2, 'failed', $3)",
    [orgId, importId, `Unknown product: no product named "${label} product" in your company's catalog.`],
  );
}

/** A's marker sales report (step 13): published, its summary names A's marker product and customer. */
export const A_REPORT = "7a000000-0000-4000-8000-00000000000a";
/** B's own report, so B has a reports row too. */
export const B_REPORT = "7b000000-0000-4000-8000-00000000000b";

/** Step 13: one published report for a company's user. A's summary carries the marker, so a get_report_status leak shows. */
async function addReport(client: Client, orgId: string, userId: string, reportId: string, name: string): Promise<void> {
  const summary = {
    year: 2026,
    orders: 2,
    units: 200,
    revenue: 15555400,
    months: [],
    topProducts: [{ name: `${name} widget`, orders: 2, units: 200, revenue: 15555400 }],
    topCustomers: [{ name: `${name} Customer`, city: "Somewhere", orders: 2, units: 200, revenue: 15555400 }],
    productsWithSales: 1,
    customersWithSales: 1,
  };
  await client.query(
    `INSERT INTO reports (org_id, report_id, started_by, year, stage, pages_read, orders_read, summary, approved_by, finished_at)
     VALUES ($1, $2, $3, 2026, 'published', 1, 2, $4::jsonb, $3, now())`,
    [orgId, reportId, userId, JSON.stringify(summary)],
  );
}

/** B's own policy document, so the write probe has something of B's to add a passage to. */
export const B_DOCUMENT = "matrix-b-terms";

/** A question whose answer is A's marker rule: B and C asking it must never get A's rule. */
export const A_POLICY_QUESTION = "What discount needs the owner's approval?";
/** A request whose answer is A's marker product. */
export const A_PRODUCT_REQUEST = "something to seal a leaking pipe joint";

/** A policy document and one passage, embedded with the test embedder, as the owner. */
async function addPolicy(client: Client, orgId: string, documentId: string, title: string, content: string): Promise<void> {
  await client.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, 'matrix_setup')", [orgId, documentId, title]);
  await client.query(
    "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, $2, 3, $3, $4::vector, $5)",
    [orgId, documentId, content, toPgVector(testEmbed([content])[0]!), TEST_EMBEDDER],
  );
}

export type MatrixCompanies = { a: TestCompany; b: TestCompany; c: TestCompany };

/** Rows only A has: a category, two products (one never sold), a customer with two big orders, and flat rows. */
async function addMarkerRows(client: Client, orgId: string, userId: string): Promise<void> {
  // Set the company as the Worker does; the owner bypasses row-level security on Neon anyway.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await client.query(sql, params)).rows[0] as T;
  const { category_id } = await one<{ category_id: number }>(
    "INSERT INTO categories (org_id, name) VALUES ($1, 'MATRIX-A category') RETURNING category_id",
    [orgId],
  );
  const { product_id } = await one<{ product_id: number }>(
    "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'MATRIX-A widget', 77777) RETURNING product_id",
    [orgId, category_id],
  );
  await client.query("INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'MATRIX-A gadget, never sold', 77777)", [
    orgId,
    category_id,
  ]);
  const { customer_id } = await one<{ customer_id: number }>(
    "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'MATRIX-A Customer', 'matrix-a@example.com', 'Matrixabad') RETURNING customer_id",
    [orgId],
  );
  for (const [orderNo, rowNo] of [
    ["MX-A-1", 9001],
    ["MX-A-2", 9002],
  ] as const) {
    const { order_id } = await one<{ order_id: number }>(
      "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-30') RETURNING order_id",
      [orgId, orderNo, customer_id],
    );
    await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 100, 77777)", [
      orgId,
      order_id,
      product_id,
    ]);
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
                                       product_name, category, unit_price, quantity)
       VALUES ($1, $2, $3, '2026-11-30', 'MATRIX-A Customer', 'matrix-a@example.com', 'Matrixabad',
               'MATRIX-A widget', 'MATRIX-A category', '77777', '100')`,
      [orgId, rowNo, orderNo],
    );
  }
  // Company settings (step 7): A's threshold is the marker price, so a leak shows.
  await client.query(
    "INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by) VALUES ($1, 'USD', 1, 77777, 'matrix_a_admin')",
    [orgId],
  );
  // Playbook (step 10): A's target is the marker price, and a term names A.
  await client.query(
    "INSERT INTO company_playbooks (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by) VALUES ($1, 77777, ARRAY['MATRIX-A term'], ARRAY['MATRIX-A owner'], 'matrix_a_admin')",
    [orgId],
  );
  // Policies (step 8): a document and a passage only A has.
  await addPolicy(client, orgId, "matrix-a-terms", "MATRIX-A terms", "1. MATRIX-A rule: discounts above 15% need the owner's approval.");
  // Step 12: an import only A's user started.
  await addImport(client, orgId, userId, A_IMPORT, "MATRIX-A import");
  // Step 13: a published sales report only A's company has.
  await addReport(client, orgId, userId, A_REPORT, "MATRIX-A");
  // A product only A has, searchable by meaning (its own copies of the demo products have no embeddings).
  const description = "MATRIX-A sealant that stops a leaking pipe joint.";
  await client.query(
    `UPDATE products AS p SET description = $2, description_embedding = $3::vector, description_model = $4
      WHERE p.org_id = $1 AND p.product_id = $5`,
    [orgId, description, toPgVector(testEmbed([description])[0]!), TEST_EMBEDDER, product_id],
  );
}

/** One more order for B, so B has something A lacks too (an INV number above all of A's). */
async function addOrderForB(client: Client, orgId: string, userId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows } = await client.query<{ order_id: number }>(
    `INSERT INTO orders (org_id, order_no, customer_id, order_date)
     SELECT $1, 'INV-9990', min(cu.customer_id), '2026-11-29' FROM customers AS cu WHERE cu.org_id = $1
     RETURNING order_id`,
    [orgId],
  );
  await client.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, min(p.product_id), 3, 1000 FROM products AS p WHERE p.org_id = $1`,
    [orgId, rows[0]!.order_id],
  );
  await addPolicy(client, orgId, B_DOCUMENT, "B's terms", "1. Returns are accepted within 7 days.");
  await addImport(client, orgId, userId, B_IMPORT, "B import");
  await addReport(client, orgId, userId, B_REPORT, "B");
}

export async function matrixCompanies(): Promise<MatrixCompanies> {
  const [a, b, c] = await Promise.all([userWithCompany(true), userWithCompany(true), userWithCompany(false)]);
  const userOf = (company: TestCompany) => String(claimsOf(company.token).sub);
  await inOwnerTransaction((client) => addMarkerRows(client, a.orgId, userOf(a)));
  await inOwnerTransaction((client) => addOrderForB(client, b.orgId, userOf(b)));
  return { a, b, c };
}
