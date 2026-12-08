import { Client } from "pg";
import { CONNECTOR_ROLE, ConnectorUrlError, checkConnectorPassword, connectorUrl } from "./lib/connector-url.ts";
import { describeTarget } from "./lib/migrations.ts";

// Give the connector role its password on one branch, then prove it works:
//
//   npm run db:connector -- dev    step-06-dev (MIGRATE_URL_DEV  + CONNECTOR_PASSWORD_DEV)
//   npm run db:connector -- step   step-06     (MIGRATE_URL_STEP + CONNECTOR_PASSWORD_STEP)
//
// Run it after `npm run db:migrate:<target>`, which creates the role. Roles
// belong to a Neon branch, so each branch needs this once (and again if you
// change the password). The password comes from .env.neon and is never printed.

const TARGETS = {
  dev: { owner: "MIGRATE_URL_DEV", password: "CONNECTOR_PASSWORD_DEV" },
  step: { owner: "MIGRATE_URL_STEP", password: "CONNECTOR_PASSWORD_STEP" },
} as const;
type Target = keyof typeof TARGETS;

function connect(connectionString: string, applicationName: string): Promise<Client> {
  // Node's TLS sockets expose the server certificate, so scripts use channel binding.
  const client = new Client({ connectionString, application_name: applicationName, enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  return client.connect().then(() => client);
}

async function main(): Promise<void> {
  const target = process.argv[2];
  if (target !== "dev" && target !== "step") throw new ConnectorUrlError("Say which branch: dev or step.");
  const names = TARGETS[target as Target];
  const ownerUrl = process.env[names.owner];
  if (!ownerUrl) throw new ConnectorUrlError(`${names.owner} is not set in .env.neon.`);
  const password = checkConnectorPassword(process.env[names.password], names.password);
  const loginUrl = connectorUrl(ownerUrl, password);

  console.log(`Setting the ${CONNECTOR_ROLE} password on ${describeTarget(ownerUrl)} (${target})`);
  const owner = await connect(ownerUrl, "learn-mcp-step-06-connector-setup");
  try {
    const { rowCount } = await owner.query("SELECT FROM pg_roles WHERE rolname = $1", [CONNECTOR_ROLE]);
    if (!rowCount) throw new ConnectorUrlError(`${CONNECTOR_ROLE} doesn't exist here yet. Run npm run db:migrate:${target} first.`);
    // ALTER ROLE can't take a bind parameter, so the password is quoted as a
    // SQL literal by pg itself. The statement is never logged by this script.
    await owner.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH PASSWORD ${owner.escapeLiteral(password)}`);
  } finally {
    await owner.end();
  }

  // Log in as the connector, exactly as Hyperdrive and `npm run dev` will.
  const connector = await connect(loginUrl, "learn-mcp-step-06-connector-check");
  try {
    const { rows } = await connector.query<{ who: string; bypassrls: boolean; superuser: boolean; createrole: boolean }>(
      `SELECT current_user AS who, rolbypassrls AS bypassrls, rolsuper AS superuser, rolcreaterole AS createrole
         FROM pg_roles WHERE rolname = current_user`,
    );
    const me = rows[0]!;
    console.log(`  logged in as ${me.who}: bypassrls=${me.bypassrls}, superuser=${me.superuser}, createrole=${me.createrole}`);
    if (me.bypassrls || me.superuser || me.createrole) {
      throw new ConnectorUrlError(`${CONNECTOR_ROLE} has rights it must not have. Check migration 0005 on this branch.`);
    }
    console.log("Done: the connector role can log in and has no BYPASSRLS.");
  } finally {
    await connector.end();
  }
}

main().catch((error: unknown) => {
  // Known problems say what to fix. Anything else shows its message only: a pg
  // error never contains the password, but a full dump could include config.
  console.error(`Stopped: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
