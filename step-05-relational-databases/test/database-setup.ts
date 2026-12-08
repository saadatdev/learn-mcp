import { Client } from "pg";
import { applyMigrations, describeTarget, parseMigrations } from "../scripts/lib/migrations.ts";
import { readMigrationFiles } from "../scripts/lib/read-migrations.ts";
import { assertSafeToWipe } from "./database-guard";
import { testDatabaseUrl } from "./neon-env";

// Vitest's global setup: runs once, in Node, before any test file starts.
// It gives the test run a database of its own, built from nothing:
//  1. check that the database is the test branch and safe to wipe;
//  2. wipe it: drop every schema these tests could have created;
//  3. put back an empty public schema and the marker table;
//  4. apply every migration in db/migrations/ with the real runner.
// Tests then run against real Postgres, not a mock, so a wrong SQL statement fails.

const MARKER = "public._test_database_marker";

export default async function setup(): Promise<void> {
  const connectionString = testDatabaseUrl();
  const client = new Client({
    connectionString,
    application_name: "learn-mcp-step-05-tests",
    // Node's TLS sockets expose the server certificate, so scripts can use
    // channel binding (SCRAM-SHA-256-PLUS). pg ignores channel_binding in the URL.
    enableChannelBinding: true,
  });
  client.on("error", (error) => console.error(`Test database connection error: ${error.message}`));
  await client.connect();
  try {
    const { rows } = await client.query<{ has_marker: boolean; tables: string[] }>(`
      SELECT to_regclass('${MARKER}') IS NOT NULL AS has_marker,
             coalesce(array_agg(n.nspname || '.' || c.relname ORDER BY 1)
                      FILTER (WHERE c.oid IS NOT NULL), '{}') AS tables
        FROM pg_namespace n
        LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'v', 'm')
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`);
    assertSafeToWipe({ hasMarker: rows[0]!.has_marker, tables: rows[0]!.tables });

    // Only schemas this role owns, plus public: never anything Neon itself installed.
    const { rows: schemas } = await client.query<{ name: string }>(`
      SELECT nspname AS name FROM pg_namespace
       WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND nspname NOT LIKE 'pg\\_%'
         AND (nspname = 'public' OR pg_get_userbyid(nspowner) = current_user)`);
    for (const { name } of schemas) await client.query(`DROP SCHEMA ${client.escapeIdentifier(name)} CASCADE`);
    await client.query("CREATE SCHEMA IF NOT EXISTS public");
    await client.query(`CREATE TABLE ${MARKER} (created_at timestamptz NOT NULL DEFAULT now())`);
    await client.query(`INSERT INTO ${MARKER} DEFAULT VALUES`);

    const result = await applyMigrations(client, parseMigrations(await readMigrationFiles()));
    console.log(`Test database ${describeTarget(connectionString)}: wiped, ${result.applied.length} migration(s) applied.`);
  } finally {
    await client.end();
  }
}
