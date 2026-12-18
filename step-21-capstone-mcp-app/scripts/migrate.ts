import { Client } from "pg";
import { MigrationError, applyMigrations, describeTarget, parseMigrations } from "./lib/migrations.ts";
import { readMigrationFiles } from "./lib/read-migrations.ts";
import { type Stage, TENANT_DATABASES, TenantDatabaseError, isStage, ownerUrlOf, selectDatabases } from "./lib/tenant-databases.ts";

// Apply db/migrations/*.sql to every tenant database (Mission Hours v1 has
// one, the shared database; the loop stays so a dedicated one can't be
// forgotten later). Every table is in the missionhours schema, with its own
// history table missionhours.schema_migrations (scripts/lib/migrations.ts):
// the step-21 branches were copied from step 20 and still hold its tables and
// history in public, which this server never reads.
//
//   npm run db:migrate:dev     step-21-dev (staging and `npm run dev`)
//   npm run db:migrate:step    step-21 (production)
//   npm run db:migrate:all     both of the above
//   ... -- --dry-run           list what would run, change nothing
//
// The list of databases is scripts/lib/tenant-databases.ts. The connection
// strings come from .env.neon (git-ignored), loaded by Node's
// --env-file-if-exists in package.json. Each is the branch's DIRECT string
// (connection pooling off): the runner holds a lock for its whole session,
// and a pooler can hand each transaction to a different server connection.
//
// It runs every database even if one fails, then reports each one,. The test databases are
// migrated by the test setup, not by this script.

async function migrateOne(connectionString: string, label: string, dryRun: boolean): Promise<string> {
  const migrations = parseMigrations(await readMigrationFiles());
  // Say where, never the password.
  console.log(`${dryRun ? "Checking" : "Migrating"} ${label}: ${describeTarget(connectionString)}`);
  const client = new Client({
    connectionString,
    application_name: "learn-mcp-step-21-migrate",
    // Node's TLS sockets expose the server certificate, so scripts can use
    // channel binding (SCRAM-SHA-256-PLUS). pg ignores channel_binding in the URL.
    enableChannelBinding: true,
  });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    const result = await applyMigrations(client, migrations, { dryRun, log: (line) => console.log(`  ${line}`) });
    return dryRun
      ? `${result.alreadyApplied} applied, ${result.pending.length} pending${result.pending.length ? `: ${result.pending.join(", ")}` : ""}`
      : `${result.applied.length} applied now, ${result.alreadyApplied} already applied`;
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const [target, ...flags] = process.argv.slice(2);
  if (!isStage(target) && target !== "all") throw new MigrationError("Say which databases to migrate: dev, step or all.");
  const stages: Stage[] = target === "all" ? ["dev", "step"] : [target];
  const dryRun = flags.includes("--dry-run");
  const databases = selectDatabases(flags);

  const report: string[] = [];
  let failed = 0;
  for (const stage of stages) {
    for (const db of databases) {
      const label = `${db.name} (${db.branch[stage]})`;
      try {
        report.push(`${label}: ${await migrateOne(ownerUrlOf(db, stage), label, dryRun)}`);
      } catch (error) {
        failed += 1;
        const message = error instanceof MigrationError || error instanceof TenantDatabaseError ? error.message : String(error);
        report.push(`${label}: FAILED: ${message}`);
      }
    }
  }
  console.log(`\n${dryRun ? "Checked" : "Done"} ${report.length} of ${stages.length * TENANT_DATABASES.length} tenant database(s):`);
  for (const line of report) console.log(`  ${line}`);
  if (failed) throw new MigrationError(`${failed} database(s) failed; fix them and run again (applied files are skipped).`);
}

main().catch((error: unknown) => {
  // A MigrationError's message says what to fix; anything else is unexpected, so show it all.
  console.error(error instanceof MigrationError ? `Migration stopped: ${error.message}` : error);
  process.exitCode = 1;
});
