import type { Client } from "pg";

// Copy the demo company's sales into a real company, so a signed-in user of
// that company sees data in the tools. Plain pg, so it runs in Node (the seed
// script) and in the Workers runtime (the tests).

/** The company the migrations load the sample data into. No one can sign in to it. */
export const DEMO_ORG_ID = "org_demo";

/** A problem the person seeding has to fix; the message says how. */
export class SeedError extends Error {
  override name = "SeedError";
}

// Better Auth organization IDs are letters and digits; anything else is a typo.
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Parents before children, so each foreign key's row is already there.
// The IDs are copied unchanged: the company is part of every key, so your
// customer 3 and the demo company's customer 3 are different rows.
// The flat spreadsheet is copied too, so compare_designs has something to
// compare for your company.
const TABLES = [
  { name: "categories", table: "public.categories", columns: ["category_id", "name"] },
  { name: "customers", table: "public.customers", columns: ["customer_id", "name", "email", "city"] },
  { name: "products", table: "public.products", columns: ["product_id", "category_id", "name", "list_price"] },
  { name: "orders", table: "public.orders", columns: ["order_id", "order_no", "customer_id", "order_date"] },
  { name: "order_items", table: "public.order_items", columns: ["order_id", "product_id", "quantity", "unit_price"] },
  {
    name: "flat_sales",
    table: "staging.flat_sales",
    columns: ["row_no", "order_no", "order_date", "customer_name", "customer_email", "customer_city", "product_name", "category", "unit_price", "quantity"],
  },
] as const;

export type SeedCounts = Record<(typeof TABLES)[number]["name"], number>;

async function rowsOwnedBy(client: Client, orgId: string): Promise<number> {
  const counts = TABLES.map(({ table }) => `(SELECT count(*) FROM ${table} WHERE org_id = $1)`).join(" + ");
  const { rows } = await client.query<{ n: number }>(`SELECT (${counts})::int AS n`, [orgId]);
  return rows[0]!.n;
}

/**
 * Copy every demo row into `orgId`. Run it inside a transaction: the caller
 * commits (the seed script) or rolls back (the tests). Refuses a company that
 * already has sales data, so running it twice never doubles anything.
 */
export async function copyDemoCompany(client: Client, orgId: string): Promise<SeedCounts> {
  if (!ORG_ID.test(orgId)) throw new SeedError(`"${orgId}" doesn't look like a company ID (letters, digits, - and _ only).`);
  if (orgId === DEMO_ORG_ID) throw new SeedError("That is the demo company itself. Give the ID of your own company.");

  // Two seeds at once for the same company would both find it empty. This lock,
  // held until the transaction ends, makes the second one wait and then refuse.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('seed:' || $1::text))", [orgId]);

  if ((await rowsOwnedBy(client, DEMO_ORG_ID)) === 0) {
    throw new SeedError("The demo company has no data on this branch. Run the migrations first.");
  }
  if ((await rowsOwnedBy(client, orgId)) > 0) {
    throw new SeedError(`Company ${orgId} already has sales data, so nothing was copied.`);
  }

  const counts = {} as SeedCounts;
  for (const { name, table, columns } of TABLES) {
    const list = columns.join(", ");
    const result = await client.query(`INSERT INTO ${table} (org_id, ${list}) SELECT $1, ${list} FROM ${table} WHERE org_id = $2`, [
      orgId,
      DEMO_ORG_ID,
    ]);
    counts[name] = result.rowCount ?? 0;
  }
  return counts;
}
