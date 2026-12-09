import { Client } from "pg";

// npm run db:activity -- <dev|step>              who is connected to the branch right now
// npm run db:activity -- <dev|step> --policies   row-level security on every business table
//
// Read-only checks as the owner (MIGRATE_URL_DEV or MIGRATE_URL_STEP from
// .env.neon). Everything runs in one READ ONLY transaction that is rolled back,
// so it can't change anything. It prints the branch's host name and nothing
// else from the connection string.
//
// Use it to confirm the deployed Worker reaches Neon through Hyperdrive: after
// you try the tools in Claude or ChatGPT, `npm run db:activity -- step` should
// show sessions as mcp_connector from Cloudflare addresses. On step-06 nothing
// else logs in as mcp_connector: the Worker holds no connection string (only
// the Hyperdrive config has that password), and npm run dev and the tests use
// other branches. Fewer sessions than tool calls, each connected longer than
// any one request, is Hyperdrive's pool at work.

const TARGETS = { dev: "MIGRATE_URL_DEV", step: "MIGRATE_URL_STEP" } as const;
type Target = keyof typeof TARGETS;

const USAGE = "Usage: npm run db:activity -- <dev|step> [--policies]";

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

async function main(): Promise<void> {
  const [target, ...flags] = process.argv.slice(2);
  if (target !== "dev" && target !== "step") throw new Error(USAGE);
  const variable = TARGETS[target as Target];
  const connectionString = process.env[variable];
  if (!connectionString) throw new Error(`${variable} is not set in .env.neon.`);

  const client = new Client({ connectionString, application_name: "learn-mcp-step-06-activity", enableChannelBinding: true });
  // The message only: never the connection string, which holds the password.
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    console.log(`${target === "dev" ? "step-06-dev" : "step-06"}: ${new URL(connectionString).hostname}\n`);

    if (flags.includes("--policies")) {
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

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
