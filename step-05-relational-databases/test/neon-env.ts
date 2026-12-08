import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { assertSeparateTestDatabase } from "./database-guard.ts";

// Reads the test database's connection string for vitest.config.ts and the
// test setup. Runs in Node, never in the Worker, and never prints a value.
//
//  - .env.neon (git-ignored) holds TEST_DATABASE_URL, plus MIGRATE_URL_DEV
//    and MIGRATE_URL_STEP for the migration script.
//  - .dev.vars (git-ignored) holds the local Worker's DATABASE_URL.
// The test database must differ from all of those, because the tests wipe it.

function readEnvFile(path: string): Record<string, string | undefined> {
  return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
}

export function testDatabaseUrl(): string {
  const neon = readEnvFile(".env.neon");
  const url = neon.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      "The tests need their own Postgres database, and TEST_DATABASE_URL is not set. Create a Neon branch named " +
        "step-05-test, then add its connection string (connection pooling OFF) to step-05-relational-databases/.env.neon " +
        "as TEST_DATABASE_URL. See .env.neon.example.",
    );
  }
  assertSeparateTestDatabase(url, {
    MIGRATE_URL_DEV: neon.MIGRATE_URL_DEV,
    MIGRATE_URL_STEP: neon.MIGRATE_URL_STEP,
    "DATABASE_URL in .dev.vars": readEnvFile(".dev.vars").DATABASE_URL,
  });
  return url;
}
