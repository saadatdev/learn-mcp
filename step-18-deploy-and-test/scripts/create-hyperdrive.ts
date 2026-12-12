import { spawn } from "node:child_process";
import { ConnectorUrlError, checkConnectorPassword, connectorUrl, mask } from "./lib/connector-url.ts";
import { TenantDatabaseError, isStage, ownerUrlOf, selectDatabases } from "./lib/tenant-databases.ts";

// Create the Hyperdrive config for ONE tenant database in ONE environment:
//
//   npm run hyperdrive:create -- --database shared     --ca-certificate-id <id>                -> learn-mcp-step-18
//   npm run hyperdrive:create -- --database enterprise --ca-certificate-id <id>                -> learn-mcp-step-18-enterprise
//   npm run hyperdrive:create -- --database shared     --ca-certificate-id <id> --stage dev    -> learn-mcp-step-18-staging
//   npm run hyperdrive:create -- --database enterprise --ca-certificate-id <id> --stage dev    -> learn-mcp-step-18-staging-enterprise
//
// Step 18: --stage step (the default) is PRODUCTION, on the step-18 branches;
// --stage dev is STAGING, on the step-18-dev branches, with the dev connector
// passwords. Staging and production never share a config, a branch or a password.
//
// Each database gets its own config (and its own binding in cloudflare.config.ts),
// because a config points at exactly one database. Run once per database,
// after `npm run db:connector -- step` has set the connector's password there.
//
// It runs `cf hyperdrive create --body <json>` (step 12 used Wrangler), so sign
// cf in once first: `npx cf auth login`. What it sends to Cloudflare:
//  - the branch's DIRECT host (Hyperdrive does the pooling, so it must not sit
//    behind Neon's pooler), logged in as the connector role, with that
//    database's connector password from .env.neon;
//  - mtls.sslmode verify-full with the uploaded CA (ISRG Root X1), which makes
//    Hyperdrive check Neon's certificate;
//  - caching.disabled: Hyperdrive's cache keys on the query text and its
//    parameters, never on app.tenant_id. A query that leaves the company to
//    row-level security reads the same for every company, so the cache could
//    hand company B the rows it stored for company A (book lessons 19.9, 19.10).
//
// The password goes to cf inside the request body, as an argument of a child
// process, so it is never typed into your shell or saved in its history, and
// every line cf prints is masked before it reaches your screen.

/** The cf CLI from this step's node_modules. */
const CF = "node_modules/cf/bin/cf";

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
      "Pass --ca-certificate-id <id>: the ID of the uploaded ISRG Root X1 CA certificate (`npx wrangler cert list` shows it). " +
        "Without it Hyperdrive can't verify Neon's certificate, and this script won't fall back to a weaker mode.",
    );
  }
  const stage = flagValue("--stage") ?? "step";
  if (!isStage(stage)) throw new ConnectorUrlError("--stage must be step (production) or dev (staging).");
  const password = checkConnectorPassword(process.env[db.connectorPassword[stage]], db.connectorPassword[stage]);
  const origin = connectorUrl(ownerUrlOf(db, stage), password, { tlsInUrl: false });

  const url = new URL(origin);
  // The Hyperdrive API's create request (`npx cf schema hyperdrive create` shows its shape).
  const body = {
    name: db.hyperdriveName[stage],
    origin: {
      scheme: "postgresql",
      host: url.hostname,
      port: Number(url.port || 5432),
      database: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username),
      password,
    },
    caching: { disabled: true },
    mtls: { ca_certificate_id: caCertificateId, sslmode: "verify-full" },
  };
  const args = [CF, "hyperdrive", "create", "--body", JSON.stringify(body), ...(process.argv.includes("--dry-run") ? ["--dry-run"] : [])];
  console.log(
    `Creating Hyperdrive config ${db.hyperdriveName[stage]} for ${db.branch[stage]} (${new URL(origin).hostname}) as mcp_connector ` +
      `(verify-full, caching off). Bind it in cloudflare.config.ts as ${db.binding}.`,
  );

  const cf = spawn(process.execPath, args, { stdio: ["inherit", "pipe", "pipe"] });
  cf.stdout.on("data", (chunk: Buffer) => process.stdout.write(mask(chunk.toString(), password)));
  cf.stderr.on("data", (chunk: Buffer) => process.stderr.write(mask(chunk.toString(), password)));
  cf.on("exit", (code) => {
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
