import { spawn } from "node:child_process";
import { ConnectorUrlError, checkConnectorPassword, connectorUrl } from "./lib/connector-url.ts";
import { TENANT_DATABASES, TenantDatabaseError, ownerUrlOf } from "./lib/tenant-databases.ts";

// `npm run dev`: start `wrangler dev` with EVERY tenant database binding
// pointed at its dev branch, logged in as the connector role:
//   HYPERDRIVE            -> step-09-dev
//   HYPERDRIVE_ENTERPRISE -> step-09-dev (stockroom-enterprise project)
//
// In local development Wrangler doesn't go through Hyperdrive at all: it
// connects straight to the database in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
// Wrangler reads that from its environment (never from .dev.vars), and the
// connection string holds a password, so it can't go in wrangler.jsonc either.
// This script builds each one from .env.neon and hands it to Wrangler as an
// environment variable, so it never sits in a file of its own.

try {
  const local: Record<string, string> = {};
  for (const db of TENANT_DATABASES) {
    const password = checkConnectorPassword(process.env[db.connectorPassword.dev], db.connectorPassword.dev);
    // Keep sslmode=verify-full from the branch's string: locally, pg itself does TLS.
    local[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${db.binding}`] = connectorUrl(ownerUrlOf(db, "dev"), password);
    console.log(`${db.binding} -> ${db.branch.dev}`);
  }
  const wrangler = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, ...local },
  });
  wrangler.on("exit", (code) => process.exit(code ?? 1));
} catch (error) {
  const known = error instanceof ConnectorUrlError || error instanceof TenantDatabaseError;
  console.error(`npm run dev stopped: ${known || error instanceof Error ? (error as Error).message : String(error)}`);
  process.exitCode = 1;
}
