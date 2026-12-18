import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { assertSeparateTestDatabase } from "./database-guard.ts";

// Reads the test database's connection string for vitest.config.ts and the
// test setup. Runs in Node, never in the Worker, and never prints a value.
//
// Mission Hours has one tenant database, so the tests own one database:
// TEST_DATABASE_URL, WIPED on every run. It must differ from every real
// database in .env.neon. (An earlier step's TEST_ENTERPRISE_DATABASE_URL, if
// still in the file, is checked as a real database too and otherwise unused.)

/** Every other database in .env.neon: `npm run dev`, Hyperdrive and the scripts use these. */
const OTHER_DATABASES = ["MIGRATE_URL_DEV", "MIGRATE_URL_STEP", "MIGRATE_URL_ENTERPRISE_DEV", "MIGRATE_URL_ENTERPRISE", "TEST_ENTERPRISE_DATABASE_URL"] as const;

function readEnvFile(path: string): Record<string, string | undefined> {
  return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
}

/** The test database's OWNER connection string. */
export function testDatabaseUrl(): string {
  const neon = readEnvFile(".env.neon");
  const url = neon.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      "The tests need a Postgres database of their own, and TEST_DATABASE_URL is not set. Add a test branch's " +
        "connection string, connection pooling OFF, to step-21-capstone-mcp-app/.env.neon. See .env.neon.example.",
    );
  }
  assertSeparateTestDatabase(url, Object.fromEntries(OTHER_DATABASES.map((name) => [name, neon[name]])));
  return url;
}
