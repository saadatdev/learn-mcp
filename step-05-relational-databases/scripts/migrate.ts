import { Client } from "pg";
import { MigrationError, applyMigrations, describeTarget, parseMigrations } from "./lib/migrations.ts";
import { readMigrationFiles } from "./lib/read-migrations.ts";

// Apply db/migrations/*.sql to one Neon branch:
//
//   npm run db:migrate:dev              the step-05-dev branch (MIGRATE_URL_DEV)
//   npm run db:migrate:step             the step-05 branch     (MIGRATE_URL_STEP)
//   npm run db:migrate:dev -- --dry-run list what would run, change nothing
//
// The connection strings come from .env.neon (git-ignored), loaded by Node's
// --env-file-if-exists in package.json. Use each branch's DIRECT string
// (connection pooling off): the runner holds a lock for its whole session,
// and a pooler can hand each transaction to a different server connection.
// The test database is migrated by the test setup, not by this script.

const TARGETS = { dev: "MIGRATE_URL_DEV", step: "MIGRATE_URL_STEP" } as const;
type Target = keyof typeof TARGETS;

function isTarget(value: string | undefined): value is Target {
  return value !== undefined && value in TARGETS;
}

async function main(): Promise<void> {
  const [target, ...flags] = process.argv.slice(2);
  if (!isTarget(target)) throw new MigrationError(`Say which branch to migrate: ${Object.keys(TARGETS).join(" or ")}.`);
  const variable = TARGETS[target];
  const connectionString = process.env[variable];
  if (!connectionString) {
    throw new MigrationError(
      `${variable} is not set. Add it to step-05-relational-databases/.env.neon: the ${target === "dev" ? "step-05-dev" : "step-05"} ` +
        "branch's connection string from the Neon console, with connection pooling OFF. See .env.neon.example.",
    );
  }
  if (new URL(connectionString).hostname.includes("-pooler.")) {
    throw new MigrationError(`${variable} is a pooled connection string. Use the direct one (turn connection pooling off in the Neon console).`);
  }

  const dryRun = flags.includes("--dry-run");
  const migrations = parseMigrations(await readMigrationFiles());
  // Say where, never the password.
  console.log(`${dryRun ? "Checking" : "Migrating"} ${describeTarget(connectionString)} (${target})`);

  const client = new Client({
    connectionString,
    application_name: "learn-mcp-step-05-migrate",
    // Node's TLS sockets expose the server certificate, so scripts can use
    // channel binding (SCRAM-SHA-256-PLUS). pg ignores channel_binding in the URL.
    enableChannelBinding: true,
  });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    const result = await applyMigrations(client, migrations, { dryRun, log: (line) => console.log(`  ${line}`) });
    if (dryRun) {
      console.log(`${result.alreadyApplied} applied, ${result.pending.length} pending${result.pending.length ? `: ${result.pending.join(", ")}` : ""}`);
    } else {
      console.log(`Done: ${result.applied.length} applied now, ${result.alreadyApplied} already applied.`);
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  // A MigrationError's message says what to fix; anything else is unexpected, so show it all.
  console.error(error instanceof MigrationError ? `Migration stopped: ${error.message}` : error);
  process.exitCode = 1;
});
