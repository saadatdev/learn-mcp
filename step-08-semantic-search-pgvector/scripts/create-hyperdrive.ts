import { spawn } from "node:child_process";
import { ConnectorUrlError, checkConnectorPassword, connectorUrl, mask } from "./lib/connector-url.ts";
import { TenantDatabaseError, ownerUrlOf, selectDatabases } from "./lib/tenant-databases.ts";

// Create the Hyperdrive config for ONE tenant database's "step" branch:
//
//   npm run hyperdrive:create -- --database shared     --ca-certificate-id <id>   -> learn-mcp-step-08
//   npm run hyperdrive:create -- --database enterprise --ca-certificate-id <id>   -> learn-mcp-step-08-enterprise
//
// Each database gets its own config (and its own binding in wrangler.jsonc),
// because a config points at exactly one database. Run once per database,
// after `npm run db:connector -- step` has set the connector's password there.
//
// What it sends to Cloudflare:
//  - the branch's DIRECT host (Hyperdrive does the pooling, so it must not sit
//    behind Neon's pooler), logged in as the connector role, with that
//    database's connector password from .env.neon;
//  - no sslmode in the URL: Hyperdrive takes TLS from --sslmode verify-full and
//    the uploaded CA (ISRG Root X1), which makes it check Neon's certificate;
//  - --caching-disabled: Hyperdrive's cache keys on the query text and its
//    parameters, never on app.tenant_id. A query that leaves the company to
//    row-level security reads the same for every company, so the cache could
//    hand company B the rows it stored for company A (book lessons 19.9, 19.10).
//
// The password goes to Wrangler as an argument of a child process, so it is
// never typed into your shell or saved in its history, and every line Wrangler
// prints is masked before it reaches your screen.

function flagValue(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  return at === -1 ? undefined : process.argv[at + 1];
}

try {
  if (!process.argv.includes("--database")) {
    throw new ConnectorUrlError("Say which database: --database shared or --database enterprise.");
  }
  const [db] = selectDatabases(process.argv);
  const caCertificateId = flagValue("--ca-certificate-id");
  if (!db || !caCertificateId || !/^[0-9a-f-]{36}$/i.test(caCertificateId)) {
    throw new ConnectorUrlError(
      "Pass --ca-certificate-id <id>: the ID that `npx wrangler cert upload certificate-authority` printed for ISRG Root X1. " +
        "Without it Hyperdrive can't verify Neon's certificate, and this script won't fall back to a weaker mode.",
    );
  }
  const password = checkConnectorPassword(process.env[db.connectorPassword.step], db.connectorPassword.step);
  const origin = connectorUrl(ownerUrlOf(db, "step"), password, { tlsInUrl: false });

  const args = [
    "node_modules/wrangler/bin/wrangler.js", "hyperdrive", "create", db.hyperdriveName,
    "--connection-string", origin,
    "--sslmode", "verify-full",
    "--ca-certificate-id", caCertificateId,
    "--caching-disabled",
  ];
  console.log(
    `Creating Hyperdrive config ${db.hyperdriveName} for ${db.branch.step} (${new URL(origin).hostname}) as mcp_connector ` +
      `(verify-full, caching off). Bind it in wrangler.jsonc as ${db.binding}.`,
  );

  const wrangler = spawn(process.execPath, args, { stdio: ["inherit", "pipe", "pipe"] });
  wrangler.stdout.on("data", (chunk: Buffer) => process.stdout.write(mask(chunk.toString(), password)));
  wrangler.stderr.on("data", (chunk: Buffer) => process.stderr.write(mask(chunk.toString(), password)));
  wrangler.on("exit", (code) => {
    if (code !== 0) {
      console.error(
        "\nHyperdrive create failed. If the error is about the certificate or TLS, stop here and share it " +
          "(the password above is masked): don't retry with a weaker --sslmode.",
      );
    }
    process.exit(code ?? 1);
  });
} catch (error) {
  const known = error instanceof ConnectorUrlError || error instanceof TenantDatabaseError;
  console.error(`hyperdrive:create stopped: ${known || error instanceof Error ? (error as Error).message : String(error)}`);
  process.exitCode = 1;
}
