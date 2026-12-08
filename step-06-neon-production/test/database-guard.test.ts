import { describe, expect, it } from "vitest";
import { assertSafeToWipe, assertSeparateTestDatabase, sameDatabase } from "./database-guard";

// The checks that stop the test setup wiping a real database.

const DIRECT = "postgresql://owner:pw@ep-cool-dew-123456.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
const POOLED = "postgresql://owner:pw@ep-cool-dew-123456-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
const TEST = "postgresql://owner:pw@ep-other-leaf-654321.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";

describe("telling databases apart", () => {
  it("treats a branch's pooled and direct strings as the same database", () => {
    expect(sameDatabase(DIRECT, POOLED)).toBe(true);
  });

  it("treats another endpoint, or another database on the same endpoint, as different", () => {
    expect(sameDatabase(DIRECT, TEST)).toBe(false);
    expect(sameDatabase(DIRECT, DIRECT.replace("/neondb", "/otherdb"))).toBe(false);
  });

  it("refuses a test database that is the dev or step branch, in either form", () => {
    expect(() => assertSeparateTestDatabase(DIRECT, { MIGRATE_URL_DEV: DIRECT })).toThrow(/same database as MIGRATE_URL_DEV/);
    expect(() => assertSeparateTestDatabase(DIRECT, { "DATABASE_URL in .dev.vars": POOLED })).toThrow(/DATABASE_URL in \.dev\.vars/);
    expect(() => assertSeparateTestDatabase(TEST, { MIGRATE_URL_DEV: DIRECT, MIGRATE_URL_STEP: undefined })).not.toThrow();
  });
});

describe("deciding whether a database may be wiped", () => {
  it("allows an empty database or one the test setup marked", () => {
    expect(() => assertSafeToWipe({ hasMarker: false, tables: [] })).not.toThrow();
    expect(() => assertSafeToWipe({ hasMarker: true, tables: ["public.orders"] })).not.toThrow();
  });

  it("refuses a database with tables and no marker, naming what it found", () => {
    expect(() => assertSafeToWipe({ hasMarker: false, tables: ["public.customers", "public.orders"] })).toThrow(
      /2 table\(s\) \(public\.customers, public\.orders\) and no _test_database_marker/,
    );
  });
});
