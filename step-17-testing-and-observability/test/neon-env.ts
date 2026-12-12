import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { assertSeparateTestDatabase } from "./database-guard.ts";

// Reads the test databases' connection strings for vitest.config.ts and the
// test setup. Runs in Node, never in the Worker, and never prints a value.
//
// The tests own two databases, one per kind of tenant database:
//  - TEST_DATABASE_URL: the shared database's test branch (step-05-test, shared
//    with steps 5 and 6: never run those suites at the same time as this one);
//  - TEST_ENTERPRISE_DATABASE_URL: the dedicated database's test branch
//    (enterprise-test in the stockroom-enterprise-2 project).
// Both are WIPED on every run, so each must differ from every real database
// in .env.neon (the dev and step branches of both projects) and from each other.

/** Every non-test database in .env.neon: `npm run dev`, Hyperdrive and the scripts use these. */
const REAL_DATABASES = ["MIGRATE_URL_DEV", "MIGRATE_URL_STEP", "MIGRATE_URL_ENTERPRISE_DEV", "MIGRATE_URL_ENTERPRISE"] as const;

function readEnvFile(path: string): Record<string, string | undefined> {
  return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
}

export type TestDatabases = { shared: string; enterprise: string };

export function testDatabaseUrls(): TestDatabases {
  const neon = readEnvFile(".env.neon");
  const shared = neon.TEST_DATABASE_URL;
  const enterprise = neon.TEST_ENTERPRISE_DATABASE_URL;
  if (!shared || !enterprise) {
    throw new Error(
      `The tests need two Postgres databases of their own, and ${!shared ? "TEST_DATABASE_URL" : "TEST_ENTERPRISE_DATABASE_URL"} ` +
        "is not set. Add the step-05-test branch (TEST_DATABASE_URL) and the enterprise-test branch " +
        "(TEST_ENTERPRISE_DATABASE_URL) connection strings, connection pooling OFF, to step-17-testing-and-observability/.env.neon. " +
        "See .env.neon.example.",
    );
  }
  const real = Object.fromEntries(REAL_DATABASES.map((name) => [name, neon[name]]));
  assertSeparateTestDatabase(shared, { ...real, TEST_ENTERPRISE_DATABASE_URL: enterprise });
  assertSeparateTestDatabase(enterprise, real, "TEST_ENTERPRISE_DATABASE_URL");
  return { shared, enterprise };
}

/** The shared test database (kept for callers that need only that one). */
export function testDatabaseUrl(): string {
  return testDatabaseUrls().shared;
}
