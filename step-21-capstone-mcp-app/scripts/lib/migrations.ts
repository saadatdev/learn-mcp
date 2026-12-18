import { createHash } from "node:crypto";
import type { Client } from "pg";

// A small migration runner for Neon Postgres, used in two places:
//  - scripts/migrate.ts, the `npm run db:migrate:*` command;
//  - the test setup, which builds the test database from empty on every run.
// So every test run also proves the migrations apply cleanly to a fresh database.
//
// The rules it enforces:
//  - Migrations are files named NNNN_short_name.sql in db/migrations/,
//    numbered 0001, 0002, ... with no gaps and no duplicates.
//  - Each one is applied once, in number order, and recorded in the
//    schema_migrations table with a checksum of its contents.
//  - Each file runs in its own transaction together with its record, so a file
//    is applied completely or not at all.
//  - A file that was already applied may never change (its checksum is
//    compared): to change the schema, add a new migration. That is how every
//    database (dev, test, the step's branch) ends up the same.
//  - Forward only: there are no "down" files. On Neon, a branch is the undo
//    (reset the dev branch from its parent and start again).
//
// This file has no Node-only imports besides node:crypto, so the tests can
// run it inside the Workers runtime too. Reading files from disk is in
// read-migrations.ts.

export type MigrationFile = { fileName: string; sql: string };
export type Migration = MigrationFile & { version: number; name: string; checksum: string };

/** A problem the person running migrations has to fix; the message says how. */
export class MigrationError extends Error {
  override name = "MigrationError";
}

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
// The runner owns the transaction around each file, so a file must not open or close one itself.
// This matches a statement on its own line such as "BEGIN;", "COMMIT;", "END;" or
// "START TRANSACTION ...;", but not the BEGIN and END of a PL/pgSQL block in
// "DO $$ ... END $$;", which runs inside the runner's transaction.
const TRANSACTION_CONTROL = /^\s*(?:(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|ABORT)\b[^;$\n]*|END(?:\s+(?:TRANSACTION|WORK))?\s*);/im;
// Two runs at once would apply the same file twice. This lock makes the second wait.
const LOCK_KEY = 5_052_026;

/**
 * Step 21: Mission Hours keeps its tables, and its migration history, in a
 * schema of its own. The step-21 branches began as copies of step 20, whose
 * public.schema_migrations lists step 20's sixteen sales migrations; a
 * separate schema lets this product start again at 0001 without dropping
 * anything (db/migrations/0001_schema_and_connector_role.sql).
 */
export const APP_SCHEMA = "missionhours";

/** SHA-256 of a file's contents, with Windows line endings normalized so a Git checkout can't change it. */
export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

/** Check the file names and numbering, and return the migrations in order. */
export function parseMigrations(files: MigrationFile[]): Migration[] {
  const migrations = files
    .map((file): Migration => {
      const match = FILE_NAME.exec(file.fileName);
      if (!match) {
        throw new MigrationError(
          `"${file.fileName}" is not a migration file name. Name migrations NNNN_short_name.sql in lowercase, ` +
            "for example 0001_schema_and_connector_role.sql.",
        );
      }
      if (TRANSACTION_CONTROL.test(file.sql)) {
        throw new MigrationError(
          `${file.fileName} contains BEGIN, COMMIT or ROLLBACK. Remove them: the runner already runs each file in its own transaction.`,
        );
      }
      return { ...file, version: Number(match[1]), name: match[2]!, checksum: checksumOf(file.sql) };
    })
    .sort((a, b) => a.version - b.version);

  migrations.forEach((migration, index) => {
    const expected = index + 1;
    if (migration.version === expected) return;
    const previous = migrations[index - 1];
    throw new MigrationError(
      previous?.version === migration.version
        ? `Two migrations are numbered ${migration.fileName.slice(0, 4)}: ${previous.fileName} and ${migration.fileName}. Renumber one.`
        : `Migration ${String(expected).padStart(4, "0")} is missing (found ${migration.fileName} instead). Number migrations 0001, 0002, ... with no gaps.`,
    );
  });
  return migrations;
}

export type MigrationOptions = {
  /** The schema that holds the schema_migrations table (Mission Hours' own by default). */
  schema?: string;
  /** Only report what would run. */
  dryRun?: boolean;
  log?: (line: string) => void;
};

export type MigrationResult = { alreadyApplied: number; applied: string[]; pending: string[] };

/**
 * Apply every migration this database hasn't had yet, in order.
 * Needs a direct (unpooled) connection: the lock lasts for the whole session.
 */
export async function applyMigrations(client: Client, migrations: Migration[], options: MigrationOptions = {}): Promise<MigrationResult> {
  const { schema = APP_SCHEMA, dryRun = false, log = () => {} } = options;
  const table = `${client.escapeIdentifier(schema)}.schema_migrations`;

  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    // The runner's own bookkeeping table: one row per applied migration.
    // A dry run must change nothing, so it only looks for the table.
    const { rows: found } = await client.query<{ exists: boolean }>("SELECT to_regclass($1) IS NOT NULL AS exists", [table]);
    const tableExists = found[0]!.exists;
    if (!tableExists && !dryRun) {
      // The history lives inside the app's schema, so the schema must exist first.
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${client.escapeIdentifier(schema)}`);
      await client.query(`
        CREATE TABLE ${table} (
          version    integer     PRIMARY KEY CHECK (version > 0),
          name       text        NOT NULL,
          checksum   text        NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`);
    }
    const applied = tableExists || !dryRun
      ? (await client.query<{ version: number; name: string; checksum: string }>(`SELECT version, name, checksum FROM ${table} ORDER BY version`)).rows
      : [];

    // Everything already applied must still be on disk, unchanged.
    const files = new Map(migrations.map((migration) => [migration.version, migration]));
    applied.forEach((row, index) => {
      const file = files.get(row.version);
      if (!file) {
        throw new MigrationError(
          `Migration ${row.version} (${row.name}) was applied to this database, but its file is missing from db/migrations/. Restore it.`,
        );
      }
      if (file.checksum !== row.checksum) {
        throw new MigrationError(
          `${file.fileName} was changed after it was applied to this database. Undo the edit and put the change in a new migration.`,
        );
      }
      if (row.version !== index + 1) {
        throw new MigrationError(`This database's schema_migrations table has a gap before version ${row.version}. Fix it by hand.`);
      }
    });

    const pending = migrations.slice(applied.length);
    const result: MigrationResult = { alreadyApplied: applied.length, applied: [], pending: pending.map((m) => m.fileName) };
    if (dryRun) return result;

    for (const migration of pending) {
      await client.query("BEGIN");
      try {
        // No parameters, so pg sends it as a simple query: a file may hold several statements.
        await client.query(migration.sql);
        await client.query(`INSERT INTO ${table} (version, name, checksum) VALUES ($1, $2, $3)`, [
          migration.version,
          migration.name,
          migration.checksum,
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        const reason = error instanceof Error ? error.message : String(error);
        throw new MigrationError(`${migration.fileName} failed and was rolled back, so it changed nothing: ${reason}`);
      }
      result.applied.push(migration.fileName);
      log(`applied ${migration.fileName}`);
    }
    result.pending = [];
    return result;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
  }
}

/** Where a connection string points, without its password: role@host/database. */
export function describeTarget(connectionString: string): string {
  const url = new URL(connectionString);
  return `${decodeURIComponent(url.username)}@${url.hostname}${url.pathname}`;
}
