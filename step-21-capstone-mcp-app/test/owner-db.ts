import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import type { TenantQuery } from "../src/db/client";

// Test-only access to the test branch as the OWNER role (neondb_owner).
//
// The Worker's tools use the connector role, which can't write the business tables, can't see other roles' grants in full, and (from the
// row-level security migration) sees only one company's rows. Tests that check
// what the migrations built, or that set up rows for several companies, need
// the owner instead. Tools never use this.

/** Mission Hours v1 has one tenant database, the shared one (no dedicated tier). */
export type TestDatabase = "shared";

/** A connected owner client for the test database. The caller must end() it. */
export async function ownerClient(_database: TestDatabase = "shared"): Promise<Client> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  return client;
}

/** Read-only queries as the owner, with `orgId` bound as $1 like forTenant's. */
export async function readAsOwner<T>(orgId: string, work: (query: TenantQuery) => Promise<T>): Promise<T> {
  const client = await ownerClient();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    // The same company setting forTenant() makes. The owner bypasses row-level
    // security on Neon, so this changes nothing today; it keeps the helper
    // honest if that ever changes.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const query: TenantQuery = async <Row extends QueryResultRow>(sql: string, params: unknown[] = []) =>
      (await client.query<Row>(sql, [orgId, ...params])).rows;
    return await work(query);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}
