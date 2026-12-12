import { spawn } from "node:child_process";
import { ConnectorUrlError, checkConnectorPassword, connectorUrl } from "./lib/connector-url.ts";
import { TENANT_DATABASES, TenantDatabaseError, ownerUrlOf } from "./lib/tenant-databases.ts";

// `npm run dev`: start `cf dev` (Vite with the Cloudflare plugin) with EVERY
// tenant database binding pointed at its dev branch, logged in as the
// connector role:
//   HYPERDRIVE            -> step-20-dev (stockroom-shared-3 project)
//   HYPERDRIVE_ENTERPRISE -> step-20-dev (stockroom-enterprise-3 project)
//
// In local development the Worker doesn't go through Hyperdrive at all: it
// connects straight to the database in each binding's dev.connectionString,
// which cloudflare.config.ts reads from CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
// The connection string holds a password, so it can't go in that file or in
// .dev.vars. This script builds each one from .env.neon and hands it to cf as
// an environment variable, so it never sits in a file of its own.

/** The cf CLI from this step's node_modules (package.json pins its version). */
const CF = "node_modules/cf/bin/cf";

try {
  const local: Record<string, string> = {};
  for (const db of TENANT_DATABASES) {
    const password = checkConnectorPassword(process.env[db.connectorPassword.dev], db.connectorPassword.dev);
    // Keep sslmode=verify-full from the branch's string: locally, pg itself does TLS.
    local[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${db.binding}`] = connectorUrl(ownerUrlOf(db, "dev"), password);
    console.log(`${db.binding} -> ${db.branch.dev}`);
  }
  const cf = spawn(process.execPath, [CF, "dev", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, ...local },
  });
  cf.on("exit", (code) => process.exit(code ?? 1));
} catch (error) {
  const known = error instanceof ConnectorUrlError || error instanceof TenantDatabaseError;
  console.error(`npm run dev stopped: ${known || error instanceof Error ? (error as Error).message : String(error)}`);
  process.exitCode = 1;
}
