import { spawn } from "node:child_process";
import { ConnectorUrlError, checkConnectorPassword, connectorUrl, mask } from "./lib/connector-url.ts";

// Create this step's Hyperdrive config, in front of the step-06 branch:
//
//   npm run hyperdrive:create -- --ca-certificate-id <id>
//
// You run this yourself, once, after uploading Neon's root CA certificate
// (ISRG Root X1) with `npx wrangler cert upload certificate-authority`.
//
// What it sends to Cloudflare:
//  - the step-06 branch's DIRECT host (Hyperdrive does the pooling, so it must
//    not sit behind Neon's pooler), logged in as the connector role, with the
//    password from CONNECTOR_PASSWORD_STEP;
//  - no sslmode in the URL: Hyperdrive takes TLS from --sslmode verify-full and
//    the uploaded CA, which makes it check Neon's certificate and host name;
//  - --caching-disabled: Hyperdrive's cache keys on the query text and its
//    parameters, never on app.tenant_id. A query that leaves the company to
//    row-level security reads the same for every company, so the cache could
//    hand company B the rows it stored for company A (book lessons 19.9, 19.10).
//
// The password goes to Wrangler as an argument of a child process, so it is
// never typed into your shell or saved in its history, and every line Wrangler
// prints is masked before it reaches your screen.

const NAME = "learn-mcp-step-06";

function flagValue(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  return at === -1 ? undefined : process.argv[at + 1];
}

try {
  const caCertificateId = flagValue("--ca-certificate-id");
  if (!caCertificateId || !/^[0-9a-f-]{36}$/i.test(caCertificateId)) {
    throw new ConnectorUrlError(
      "Pass --ca-certificate-id <id>: the ID that `npx wrangler cert upload certificate-authority` printed for ISRG Root X1. " +
        "Without it Hyperdrive can't verify Neon's certificate, and this script won't fall back to a weaker mode.",
    );
  }
  const ownerUrl = process.env.MIGRATE_URL_STEP;
  if (!ownerUrl) throw new ConnectorUrlError("MIGRATE_URL_STEP is not set in .env.neon (the step-06 branch, direct).");
  const password = checkConnectorPassword(process.env.CONNECTOR_PASSWORD_STEP, "CONNECTOR_PASSWORD_STEP");
  const origin = connectorUrl(ownerUrl, password, { tlsInUrl: false });

  const args = [
    "node_modules/wrangler/bin/wrangler.js", "hyperdrive", "create", NAME,
    "--connection-string", origin,
    "--sslmode", "verify-full",
    "--ca-certificate-id", caCertificateId,
    "--caching-disabled",
  ];
  console.log(`Creating Hyperdrive config ${NAME} for ${new URL(origin).hostname} as mcp_connector (verify-full, caching off)`);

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
  console.error(`hyperdrive:create stopped: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
