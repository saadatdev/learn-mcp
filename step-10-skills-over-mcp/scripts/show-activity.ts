import { Client } from "pg";
import { type TenantDatabase, TenantDatabaseError, isStage, ownerUrlOf, selectDatabases, type Stage } from "./lib/tenant-databases.ts";

// npm run db:activity -- <dev|step>                         who is connected to each tenant database now
// npm run db:activity -- <dev|step> --policies              row-level security on every business table
// npm run db:activity -- <dev|step> --database enterprise   only one database
//
// Read-only checks as the owner of each tenant database (the shared one and
// every dedicated one, from scripts/lib/tenant-databases.ts and .env.neon). Everything runs in one READ ONLY transaction that is rolled back,
// so it can't change anything. It prints the branch's host name and nothing
// else from the connection string.
//
// Use it to confirm the deployed Worker reaches Neon through Hyperdrive: after
// you try the tools in Claude or ChatGPT, `npm run db:activity -- step` should
// show sessions as mcp_connector from Cloudflare addresses, on the shared
// database for a shared-tier company's calls and on the enterprise database
// for an enterprise company's. On those branches nothing
// else logs in as mcp_connector: the Worker holds no connection string (only
// the Hyperdrive config has that password), and npm run dev and the tests use
// other branches. Fewer sessions than tool calls, each connected longer than
// any one request, is Hyperdrive's pool at work.

const USAGE = "Usage: npm run db:activity -- <dev|step> [--policies] [--database <name>]";

/** Sessions on this database, except this script's own. */
const SESSIONS_SQL = `
  SELECT usename AS role, application_name, client_addr::text AS from_address, state,
         date_trunc('second', now() - backend_start)::text AS connected_for,
         date_trunc('second', now() - state_change)::text AS in_state_for,
         left(regexp_replace(query, '\\s+', ' ', 'g'), 60) AS last_query
    FROM pg_stat_activity
   WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
   ORDER BY usename, backend_start`;

/** Row-level security and the tenant policy, for every table with an org_id column. */
const POLICIES_SQL = `
  SELECT n.nspname || '.' || c.relname AS table_name, c.relrowsecurity AS rls_on, c.relforcerowsecurity AS forced,
         (SELECT string_agg(p.policyname || ' ' || p.cmd || ' ' || p.roles::text, ', ')
            FROM pg_policies AS p WHERE p.schemaname = n.nspname AND p.tablename = c.relname) AS policies
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
   WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
   ORDER BY 1`;

async function showOne(db: TenantDatabase, stage: Stage, policies: boolean): Promise<void> {
  const connectionString = ownerUrlOf(db, stage);
  const client = new Client({ connectionString, application_name: "learn-mcp-step-10-activity", enableChannelBinding: true });
  // The message only: never the connection string, which holds the password.
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    console.log(`
${db.name} (${db.branch[stage]}, binding ${db.binding}): ${new URL(connectionString).hostname}`);

    if (policies) {
      console.table((await client.query(POLICIES_SQL)).rows);
      const { rows } = await client.query("SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'mcp_connector'");
      console.table(rows);
      return;
    }

    const { rows } = await client.query(SESSIONS_SQL);
    if (rows.length === 0) {
      console.log("No other sessions right now. Neon may have scaled to zero, or Hyperdrive closed its idle pool: try a tool and run this again.");
      return;
    }
    console.table(rows);
    const perRole = new Map<string, number>();
    for (const { role } of rows as Array<{ role: string }>) perRole.set(role, (perRole.get(role) ?? 0) + 1);
    console.table([...perRole].map(([role, sessions]) => ({ role, sessions })));
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

async function main(): Promise<void> {
  const [stage, ...flags] = process.argv.slice(2);
  if (!isStage(stage)) throw new Error(USAGE);
  for (const db of selectDatabases(flags)) await showOne(db, stage, flags.includes("--policies"));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error || error instanceof TenantDatabaseError ? (error as Error).message : error);
  process.exitCode = 1;
});
