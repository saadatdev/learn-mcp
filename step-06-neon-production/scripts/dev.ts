import { spawn } from "node:child_process";
import { ConnectorUrlError, checkConnectorPassword, connectorUrl } from "./lib/connector-url.ts";

// `npm run dev`: start `wrangler dev` with the HYPERDRIVE binding pointed at
// the step-06-dev branch, logged in as the connector role.
//
// In local development Wrangler doesn't go through Hyperdrive at all: it
// connects straight to the database in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
// Wrangler reads that from its environment (never from .dev.vars), and the
// connection string holds a password, so it can't go in wrangler.jsonc either.
// This script builds it from .env.neon and hands it to Wrangler as an
// environment variable, so it never sits in a file of its own.

try {
  const ownerUrl = process.env.MIGRATE_URL_DEV;
  if (!ownerUrl) throw new ConnectorUrlError("MIGRATE_URL_DEV is not set in .env.neon (the step-06-dev branch, direct).");
  const password = checkConnectorPassword(process.env.CONNECTOR_PASSWORD_DEV, "CONNECTOR_PASSWORD_DEV");

  const wrangler = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: {
      ...process.env,
      // Keep sslmode=verify-full from the branch's string: locally, pg itself does TLS.
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: connectorUrl(ownerUrl, password),
    },
  });
  wrangler.on("exit", (code) => process.exit(code ?? 1));
} catch (error) {
  console.error(`npm run dev stopped: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
