import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type MigrationFile, MigrationError, applyMigrations, checksumOf, parseMigrations } from "../scripts/lib/migrations";

// The migration runner, run against the real test branch. Each test works in
// a throwaway schema of its own, so it never touches the schema the real
// migrations built.

const CUSTOMERS: MigrationFile = {
  fileName: "0001_customers.sql",
  sql: "CREATE TABLE customers (customer_id integer PRIMARY KEY, name text NOT NULL);",
};
const ORDERS: MigrationFile = {
  fileName: "0002_orders.sql",
  sql: `CREATE TABLE orders (
          order_id    integer PRIMARY KEY,
          customer_id integer NOT NULL REFERENCES customers (customer_id)
        );`,
};
const BROKEN: MigrationFile = {
  fileName: "0003_broken.sql",
  // The first statement works, the second fails: the whole file must be undone.
  sql: "CREATE TABLE half_done (id integer); SELECT 1 / 0;",
};

let client: Client;
let schema: string;

beforeEach(async () => {
  schema = `runner_test_${crypto.randomUUID().replaceAll("-", "")}`;
  client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);
  // The fixtures' unqualified table names land in the throwaway schema.
  await client.query(`SET search_path TO ${schema}`);
});

afterEach(async () => {
  await client.query(`DROP SCHEMA ${schema} CASCADE`);
  await client.end();
});

function migrate(files: MigrationFile[], options: { dryRun?: boolean } = {}) {
  return applyMigrations(client, parseMigrations(files), { schema, ...options });
}

async function recorded() {
  const { rows } = await client.query<{ version: number; name: string; checksum: string }>(
    `SELECT version, name, checksum FROM ${schema}.schema_migrations ORDER BY version`,
  );
  return rows;
}

async function tableExists(name: string): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>("SELECT to_regclass($1) IS NOT NULL AS found", [`${schema}.${name}`]);
  return rows[0]!.found;
}

describe("applying migrations", () => {
  it("applies the files in number order and records each one with its checksum", async () => {
    // Given out of order on purpose: 0002 refers to 0001's table, so order matters.
    const result = await migrate([ORDERS, CUSTOMERS]);
    expect(result).toMatchObject({ alreadyApplied: 0, applied: ["0001_customers.sql", "0002_orders.sql"] });
    expect(await recorded()).toEqual([
      { version: 1, name: "customers", checksum: checksumOf(CUSTOMERS.sql) },
      { version: 2, name: "orders", checksum: checksumOf(ORDERS.sql) },
    ]);
    expect(await tableExists("orders")).toBe(true);
  });

  it("applies nothing the second time", async () => {
    await migrate([CUSTOMERS, ORDERS]);
    expect(await migrate([CUSTOMERS, ORDERS])).toMatchObject({ alreadyApplied: 2, applied: [] });
  });

  it("applies only the new file when one is added", async () => {
    await migrate([CUSTOMERS]);
    expect(await migrate([CUSTOMERS, ORDERS])).toMatchObject({ alreadyApplied: 1, applied: ["0002_orders.sql"] });
  });

  it("rolls back a failing file completely and records nothing for it", async () => {
    await expect(migrate([CUSTOMERS, ORDERS, BROKEN])).rejects.toThrow(/0003_broken\.sql failed and was rolled back.*division by zero/);
    expect(await tableExists("half_done")).toBe(false);
    expect((await recorded()).map((row) => row.version)).toEqual([1, 2]);
  });

  it("refuses to run if an applied file was edited", async () => {
    await migrate([CUSTOMERS]);
    const edited = { ...CUSTOMERS, sql: CUSTOMERS.sql.replace("name text", "full_name text") };
    await expect(migrate([edited, ORDERS])).rejects.toThrow(/0001_customers\.sql was changed after it was applied/);
    expect(await tableExists("orders")).toBe(false);
  });

  it("refuses to run if an applied file is missing", async () => {
    await migrate([CUSTOMERS, ORDERS]);
    await expect(migrate([CUSTOMERS])).rejects.toThrow(/Migration 2 \(orders\) was applied.*file is missing/);
  });

  it("only lists what would run on a dry run", async () => {
    await migrate([CUSTOMERS]);
    expect(await migrate([CUSTOMERS, ORDERS], { dryRun: true })).toMatchObject({ alreadyApplied: 1, applied: [], pending: ["0002_orders.sql"] });
    expect(await tableExists("orders")).toBe(false);
  });

  it("changes nothing on a dry run of a brand-new database, not even its own table", async () => {
    expect(await migrate([CUSTOMERS], { dryRun: true })).toMatchObject({ alreadyApplied: 0, pending: ["0001_customers.sql"] });
    expect(await tableExists("schema_migrations")).toBe(false);
  });

  it("a foreign key refuses an order for a customer that doesn't exist", async () => {
    await migrate([CUSTOMERS, ORDERS]);
    await client.query("INSERT INTO customers (customer_id, name) VALUES (1, 'Ayesha Traders')");
    await client.query("INSERT INTO orders (order_id, customer_id) VALUES (100, 1)");
    await expect(client.query("INSERT INTO orders (order_id, customer_id) VALUES (101, 99)")).rejects.toMatchObject({ code: "23503" });
    // And the primary key refuses a second customer 1.
    await expect(client.query("INSERT INTO customers (customer_id, name) VALUES (1, 'Someone else')")).rejects.toMatchObject({ code: "23505" });
  });
});

describe("checking the migration files", () => {
  it.each([
    ["a gap in the numbering", [CUSTOMERS, { ...ORDERS, fileName: "0003_orders.sql" }], /Migration 0002 is missing/],
    ["two files with one number", [CUSTOMERS, { ...ORDERS, fileName: "0001_orders.sql" }], /Two migrations are numbered 0001/],
    ["a badly named file", [{ ...CUSTOMERS, fileName: "1_customers.sql" }], /not a migration file name/],
    ["a file that manages its own transaction", [{ ...CUSTOMERS, sql: `BEGIN;\n${CUSTOMERS.sql}\nCOMMIT;` }], /contains BEGIN, COMMIT or ROLLBACK/],
    ["a file that starts a transaction with options", [{ ...CUSTOMERS, sql: `START TRANSACTION ISOLATION LEVEL SERIALIZABLE;\n${CUSTOMERS.sql}` }], /contains BEGIN, COMMIT or ROLLBACK/],
    ["a file that ends with END", [{ ...CUSTOMERS, sql: `${CUSTOMERS.sql}\nEND;` }], /contains BEGIN, COMMIT or ROLLBACK/],
  ])("refuses %s", (_, files, message) => {
    expect(() => parseMigrations(files)).toThrow(MigrationError);
    expect(() => parseMigrations(files)).toThrow(message);
  });

  it("accepts a DO block, whose BEGIN and END are PL/pgSQL, not transaction control", () => {
    const check: MigrationFile = {
      fileName: "0001_check.sql",
      sql: "DO $$\nBEGIN\n  IF (SELECT 1) <> 1 THEN\n    RAISE EXCEPTION 'impossible';\n  END IF;\nEND $$;",
    };
    expect(parseMigrations([check])).toHaveLength(1);
  });

  it("gives a file the same checksum whatever its line endings", () => {
    expect(checksumOf("CREATE TABLE a ();\r\nCREATE TABLE b ();\r\n")).toBe(checksumOf("CREATE TABLE a ();\nCREATE TABLE b ();\n"));
  });
});
