import { Client } from "pg";
import { CONNECTOR_ROLE, ConnectorUrlError, checkConnectorPassword, connectorUrl } from "./lib/connector-url.ts";
import { describeTarget } from "./lib/migrations.ts";
import { type TenantDatabase, TenantDatabaseError, isStage, ownerUrlOf, selectDatabases, type Stage } from "./lib/tenant-databases.ts";

// Give the connector role its password on every tenant database of a stage,
// then prove each login works and can't skip row-level security:
//
//   npm run db:connector -- dev                        step-14-dev in both projects
//   npm run db:connector -- step                       step-14 in both projects
//   npm run db:connector -- step --database enterprise only one
//
// Run it after `npm run db:migrate:<stage>`, which creates the role. Roles
// belong to a Neon branch, so each database needs this once (and again if you
// change a password). Passwords come from .env.neon and are never printed.

function connect(connectionString: string, applicationName: string): Promise<Client> {
  // Node's TLS sockets expose the server certificate, so scripts use channel binding.
  const client = new Client({ connectionString, application_name: applicationName, enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  return client.connect().then(() => client);
}

async function setPassword(db: TenantDatabase, stage: Stage): Promise<void> {
  const ownerUrl = ownerUrlOf(db, stage);
  const password = checkConnectorPassword(process.env[db.connectorPassword[stage]], db.connectorPassword[stage]);
  const loginUrl = connectorUrl(ownerUrl, password);

  console.log(`Setting the ${CONNECTOR_ROLE} password on ${db.name} (${db.branch[stage]}): ${describeTarget(ownerUrl)}`);
  const owner = await connect(ownerUrl, "learn-mcp-step-14-connector-setup");
  try {
    const { rowCount } = await owner.query("SELECT FROM pg_roles WHERE rolname = $1", [CONNECTOR_ROLE]);
    if (!rowCount) throw new ConnectorUrlError(`${CONNECTOR_ROLE} doesn't exist on ${db.branch[stage]} yet. Run npm run db:migrate:${stage} first.`);
    // ALTER ROLE can't take a bind parameter, so the password is quoted as a
    // SQL literal by pg itself. The statement is never logged by this script.
    await owner.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH PASSWORD ${owner.escapeLiteral(password)}`);
  } finally {
    await owner.end();
  }

  // Log in as the connector, exactly as Hyperdrive and `npm run dev` will.
  const connector = await connect(loginUrl, "learn-mcp-step-14-connector-check");
  try {
    const { rows } = await connector.query<{ who: string; bypassrls: boolean; superuser: boolean; createrole: boolean }>(
      `SELECT current_user AS who, rolbypassrls AS bypassrls, rolsuper AS superuser, rolcreaterole AS createrole
         FROM pg_roles WHERE rolname = current_user`,
    );
    const me = rows[0]!;
    console.log(`  logged in as ${me.who}: bypassrls=${me.bypassrls}, superuser=${me.superuser}, createrole=${me.createrole}`);
    if (me.bypassrls || me.superuser || me.createrole) {
      throw new ConnectorUrlError(`${CONNECTOR_ROLE} has rights it must not have on ${db.branch[stage]}. Check migration 0005 there.`);
    }
  } finally {
    await connector.end();
  }
}

async function main(): Promise<void> {
  const [stage, ...flags] = process.argv.slice(2);
  if (!isStage(stage)) throw new ConnectorUrlError("Say which stage: dev or step.");
  for (const db of selectDatabases(flags)) await setPassword(db, stage);
  console.log("Done: the connector role can log in on each database and has no BYPASSRLS.");
}

main().catch((error: unknown) => {
  // Known problems say what to fix. Anything else shows its message only: a pg
  // error never contains the password, but a full dump could include config.
  const known = error instanceof ConnectorUrlError || error instanceof TenantDatabaseError;
  console.error(`Stopped: ${known || error instanceof Error ? (error as Error).message : String(error)}`);
  process.exitCode = 1;
});
