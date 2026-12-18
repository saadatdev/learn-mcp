import type { Client } from "pg";
import { APP_SCHEMA } from "./migrations.ts";
import { todayIn } from "../../src/domain/fiscal.ts";
import { SAMPLE_ASKER, type SampleData, type SampleOrg, TABLE_ORDER, sampleData } from "./sample-data.ts";

// Write one company's sample data into its Neon branch, as the branch OWNER
// (the connector role the Worker uses can't write these tables, on purpose).
//
// Scoping: Neon's owner role has BYPASSRLS, so row-level security (even
// FORCEd) does NOT hold the owner back: the `WHERE org_id = $1` on every
// DELETE and the org_id on every inserted row are what keep this to one
// company. The transaction still sets app.tenant_id, as the Worker's tenant
// helper does, so the same code also works under a role without BYPASSRLS.
// The Worker itself connects as mcp_connector (NOBYPASSRLS), where RLS is the
// boundary.
//
// The company's sample rows are replaced as a whole, in one transaction:
// either the new sample is in, or nothing changed. Questions people logged
// with note_unanswered are kept; only the sample ones are replaced.

/** Tables whose rows carry explicit IDs in the sample, with their identity column. */
const IDENTITY: Partial<Record<keyof SampleData, string>> = {
  sites: "site_id",
  programs: "program_id",
  terms: "term_id",
  classes: "class_id",
  demographic_counts: "count_id",
  funders: "funder_id",
  grants: "grant_id",
  grant_deadlines: "deadline_id",
  grant_payments: "payment_id",
  budget_lines: "line_id",
};

/** Identifiers in the SQL come only from this file's constants, never from input. */
const IDENT = /^[a-z_]+$/;

async function insertAll(client: Client, table: string, rows: Record<string, unknown>[]): Promise<void> {
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]!);
  for (const name of [table, ...columns]) if (!IDENT.test(name)) throw new Error(`Unexpected identifier ${name}`);
  // Stay well under Postgres's 65,535 bind parameters per statement.
  const perChunk = Math.max(1, Math.floor(5000 / columns.length));
  for (let start = 0; start < rows.length; start += perChunk) {
    const chunk = rows.slice(start, start + perChunk);
    const params: unknown[] = [];
    const values = chunk.map((row) => {
      const slots = columns.map((column) => {
        params.push(row[column] ?? null);
        return `$${params.length}`;
      });
      return `(${slots.join(", ")})`;
    });
    await client.query(`INSERT INTO ${APP_SCHEMA}.${table} (${columns.join(", ")}) VALUES ${values.join(", ")}`, params);
  }
}

export type SeedSummary = Partial<Record<keyof SampleData, number>>;

/** Replace one company's sample data in its own transaction. */
export async function seedCompany(client: Client, orgId: string, data: SampleData): Promise<SeedSummary> {
  await client.query("BEGIN");
  try {
    const summary = await writeSample(client, orgId, data);
    await client.query("COMMIT");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Give a test company a copy of a sample nonprofit's data, inside the
 * caller's transaction (the tests' inOwnerTransaction). Today is New York's.
 */
export async function copyDemoCompany(client: Client, orgId: string, org: SampleOrg = "harbor", today = todayIn("America/New_York")): Promise<SeedSummary> {
  return writeSample(client, orgId, sampleData(org, orgId, today));
}

/** The work itself: must run inside a transaction, which the caller owns. */
async function writeSample(client: Client, orgId: string, data: SampleData): Promise<SeedSummary> {
  const summary: SeedSummary = {};
  // The same tenant setting the Worker uses (src/db/client.ts), for this transaction only.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  await client.query(`SET LOCAL search_path = ${APP_SCHEMA}`);

  // Empty children before parents. The WHERE is what limits each DELETE to
  // this company (the owner bypasses RLS, see the top of this file).
  for (const table of [...TABLE_ORDER].reverse()) {
    if (table === "unanswered_questions") {
      await client.query(`DELETE FROM ${APP_SCHEMA}.unanswered_questions WHERE org_id = $1 AND asked_by = $2`, [orgId, SAMPLE_ASKER]);
    } else {
      await client.query(`DELETE FROM ${APP_SCHEMA}.${table} WHERE org_id = $1`, [orgId]);
    }
  }
  for (const table of TABLE_ORDER) {
    await insertAll(client, table, data[table]);
    summary[table] = data[table].length;
  }

  // The sample sets IDs itself. Move each identity sequence past them, so a
  // row the Worker or a test inserts later never reuses an ID. The sequence
  // is shared by every company, so never move it backwards.
  for (const [table, column] of Object.entries(IDENTITY)) {
    const rows = data[table as keyof SampleData];
    const max = Math.max(0, ...rows.map((row) => Number(row[column!] ?? 0)));
    await client.query(
      `SELECT setval(seq, greatest($3::bigint, coalesce(pg_sequence_last_value(seq::regclass), 1)))
         FROM (SELECT pg_get_serial_sequence($1, $2) AS seq) AS identity_sequence`,
      [`${APP_SCHEMA}.${table}`, column, max],
    );
  }
  return summary;
}
