// Safety checks for the test database. The test setup WIPES the database it
// is given, so it must never be handed a real one. Pure functions, so they
// are tested on their own (test/database-guard.test.ts).

/**
 * True if two connection strings reach the same database on the same Neon
 * endpoint. A branch's pooled host is its direct host plus "-pooler", so both
 * forms of one branch count as the same database.
 */
export function sameDatabase(a: string, b: string): boolean {
  const key = (connectionString: string) => {
    const url = new URL(connectionString);
    return `${url.hostname.toLowerCase().replace("-pooler.", ".")}${url.pathname}`;
  };
  return key(a) === key(b);
}

/**
 * Throw unless the test database is different from every other database this
 * project uses (the dev and step branches of every tenant database).
 * `testName` is the variable the test URL came from, for the message.
 */
export function assertSeparateTestDatabase(
  testUrl: string,
  others: Record<string, string | undefined>,
  testName = "TEST_DATABASE_URL",
): void {
  for (const [name, url] of Object.entries(others)) {
    if (url && sameDatabase(testUrl, url)) {
      throw new Error(
        `${testName} points at the same database as ${name}. The tests wipe their database, so give them ` +
          "their own Neon branch (step-05-test, or enterprise-test for the dedicated database) and use its connection string.",
      );
    }
  }
}

/** What the setup found in the database before wiping it. */
export type DatabaseContents = { hasMarker: boolean; tables: string[] };

/**
 * Throw unless the database is safe to wipe: either it is empty, or it carries
 * the marker table that only this test setup creates. A database with tables
 * and no marker is someone's real data.
 */
export function assertSafeToWipe({ hasMarker, tables }: DatabaseContents): void {
  if (hasMarker || tables.length === 0) return;
  const shown = tables.slice(0, 5).join(", ") + (tables.length > 5 ? ", ..." : "");
  throw new Error(
    `Refusing to wipe the test database: it has ${tables.length} table(s) (${shown}) and no _test_database_marker, ` +
      "so it doesn't look like a database these tests created. Check that TEST_DATABASE_URL is the step-05-test branch. " +
      "If it is, and you are sure it holds nothing you need, reset the branch in the Neon console and run the tests again.",
  );
}
