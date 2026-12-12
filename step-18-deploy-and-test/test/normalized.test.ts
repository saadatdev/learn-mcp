import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { DEMO_ORG_ID, SeedError, copyDemoCompany } from "../scripts/lib/seed";
import { forTenant } from "../src/db/client";
import { readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// The normalized design built by migrations 0002 (1NF), 0003 (2NF) and 0004
// (3NF), checked on the test branch. Anything that writes runs in a
// transaction that is rolled back, so the sample data never changes.

const DEMO = sharedTenant(DEMO_ORG_ID);
const OTHER = "org_other_company";
const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

async function inRolledBackTransaction<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

/** Run the setup, then the statement that should fail, and return its Postgres error code. */
function errorCodeOf(statement: string, params: unknown[] = [], setup: string[] = []): Promise<string | undefined> {
  return inRolledBackTransaction(async (client) => {
    for (const sql of setup) await client.query(sql);
    try {
      await client.query(statement, params);
      return undefined;
    } catch (error) {
      return (error as { code?: string }).code;
    }
  });
}

describe("normalizing the flat sales, one form at a time", () => {
  it("keeps every line through 1NF, 2NF and 3NF", async () => {
    // The 1NF and 2NF staging tables belong to the migrations, so read them as the owner.
    const counts = await readAsOwner(DEMO_ORG_ID, async (query) =>
      (
        await query<Record<string, number>>(
          `SELECT (SELECT count(*) FROM staging.sales_1nf       WHERE org_id = $1)::int AS sales_1nf,
                  (SELECT count(*) FROM staging.orders_2nf      WHERE org_id = $1)::int AS orders_2nf,
                  (SELECT count(*) FROM staging.products_2nf    WHERE org_id = $1)::int AS products_2nf,
                  (SELECT count(*) FROM staging.order_lines_2nf WHERE org_id = $1)::int AS order_lines_2nf,
                  (SELECT count(*) FROM categories  WHERE org_id = $1)::int AS categories,
                  (SELECT count(*) FROM customers   WHERE org_id = $1)::int AS customers,
                  (SELECT count(*) FROM products    WHERE org_id = $1)::int AS products,
                  (SELECT count(*) FROM orders      WHERE org_id = $1)::int AS orders,
                  (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
        )
      )[0]!,
    );
    // 303 spreadsheet rows, six of which held two products: 309 order lines.
    expect(counts).toEqual({
      sales_1nf: 309,
      orders_2nf: 121,
      products_2nf: 17,
      order_lines_2nf: 309,
      categories: 5,
      customers: 12,
      products: 17,
      orders: 121,
      order_items: 309,
    });
  });

  it("gives the same year's revenue from the 1NF table and the 3NF tables", async () => {
    const revenue = await readAsOwner(DEMO_ORG_ID, async (query) =>
      (
        await query<{ first_nf: string; third_nf: string }>(
          `SELECT (SELECT sum(quantity * unit_price) FROM staging.sales_1nf WHERE org_id = $1)::text AS first_nf,
                  (SELECT sum(quantity * unit_price) FROM order_items       WHERE org_id = $1)::text AS third_nf`,
        )
      )[0]!,
    );
    expect(revenue).toEqual({ first_nf: "4120050.00", third_nf: "4120050.00" });
  });

  it("stores each fact once: one city per customer, one spelling per category", async () => {
    const facts = await forTenant(DEMO, async (query) =>
      (
        await query<{ ayesha_city: string; categories: string[]; hex_nut_category: string }>(
          `SELECT (SELECT city FROM customers WHERE org_id = $1 AND name = 'Ayesha Traders') AS ayesha_city,
                  (SELECT array_agg(name ORDER BY name) FROM categories WHERE org_id = $1) AS categories,
                  (SELECT c.name FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
                    WHERE p.org_id = $1 AND p.name = 'Hex nut M8 (box of 100)') AS hex_nut_category`,
        )
      )[0]!,
    );
    expect(facts).toEqual({
      ayesha_city: "Islamabad", // the city on their latest order
      categories: ["Electrical", "Fasteners", "Paint", "Plumbing", "Tools"],
      hex_nut_category: "Fasteners",
    });
  });

  it("keeps the sale price on each line on purpose, apart from today's list price", async () => {
    const bolt = await forTenant(DEMO, async (query) =>
      (
        await query<{ list_price: string; sold_at: string[] }>(
          `SELECT p.list_price::text,
                  array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS sold_at
             FROM products p JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
            WHERE p.org_id = $1 AND p.name = 'Steel hex bolt M8x50 (box of 100)'
            GROUP BY p.list_price`,
        )
      )[0]!,
    );
    expect(bolt).toEqual({ list_price: "1600.00", sold_at: ["1450.00", "1600.00"] });

    // Raising the list price changes no past order.
    const before = await inRolledBackTransaction(async (client) => {
      const total = `SELECT sum(quantity * unit_price)::text AS t FROM order_items WHERE org_id = $1`;
      const old = (await client.query<{ t: string }>(total, [DEMO_ORG_ID])).rows[0]!.t;
      await client.query(`UPDATE products SET list_price = 9999 WHERE org_id = $1 AND name LIKE 'Steel hex bolt%'`, [DEMO_ORG_ID]);
      return [old, (await client.query<{ t: string }>(total, [DEMO_ORG_ID])).rows[0]!.t];
    });
    expect(before[1]).toBe(before[0]);
  });
});

describe("the company in every key (book lesson 19.7)", () => {
  it("starts every primary key with org_id and puts org_id in every foreign key", async () => {
    // The catalog isn't company data, so this reads it directly rather than through forTenant.
    const constraints = await inRolledBackTransaction(async (client) =>
      (
        await client.query<{ table_name: string; type: string; columns: string[] }>(
          `SELECT c.conrelid::regclass::text AS table_name, c.contype::text AS type,
                  array_agg(a.attname::text ORDER BY k.ord) AS columns
             FROM pg_constraint c
             CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
            WHERE c.contype IN ('p', 'f', 'u') AND c.connamespace = 'public'::regnamespace
              AND c.conrelid::regclass::text = ANY($1)
            GROUP BY c.oid, c.conrelid, c.contype`,
          [TABLES],
        )
      ).rows,
    );
    for (const table of TABLES) {
      expect(constraints.find((c) => c.table_name === table && c.type === "p")?.columns[0], `${table} primary key`).toBe("org_id");
    }
    const foreignKeys = constraints.filter((c) => c.type === "f");
    // products -> categories, orders -> customers, order_items -> orders and -> products,
    // and (step 12) orders -> imports, for orders that came from a bulk import.
    expect(foreignKeys).toHaveLength(5);
    for (const fk of [...foreignKeys, ...constraints.filter((c) => c.type === "u")]) {
      expect(fk.columns[0], `${fk.table_name} ${fk.columns.join(", ")}`).toBe("org_id");
    }
  });

  it("refuses an order that points at another company's customer", async () => {
    // Customer 1 exists, but only in the demo company, so (OTHER, 1) doesn't.
    expect(
      await errorCodeOf(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'X-1', 1, '2026-12-01')`, [OTHER]),
    ).toBe("23503"); // foreign_key_violation
  });

  it("refuses an order line that points at another company's order or product", async () => {
    const setup = [
      `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('${OTHER}', 1, 'Other customer', 'buyer@other.example', 'Quetta')`,
      `INSERT INTO categories (org_id, category_id, name) VALUES ('${OTHER}', 1, 'Tools')`,
      `INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ('${OTHER}', 1, 1, 'Spanner', 500)`,
    ];
    // The demo company's order 1 and product 2 exist; the other company has no order 1 and no product 2.
    expect(
      await errorCodeOf(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 1, 500)`, [OTHER], setup),
    ).toBe("23503");
    expect(
      await errorCodeOf(`INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, 2, 'Borrowed category', 1)`, [OTHER], setup),
    ).toBe("23503");
  });

  it("lets two companies use the same IDs, emails and order numbers", async () => {
    const counts = await inRolledBackTransaction(async (client) => {
      await client.query(`INSERT INTO customers (org_id, customer_id, name, email, city)
                          SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`, [OTHER, DEMO_ORG_ID]);
      return (
        await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM customers WHERE customer_id = 1 AND org_id IN ($1, $2)`, [OTHER, DEMO_ORG_ID])
      ).rows[0]!.n;
    });
    expect(counts).toBe(2);
  });
});

describe("constraints refuse values that can never be right", () => {
  it.each([
    ["a zero quantity", `UPDATE order_items SET quantity = 0 WHERE org_id = $1`, "23514"],
    ["a negative list price", `UPDATE products SET list_price = -1 WHERE org_id = $1`, "23514"],
    ["an email with capitals", `UPDATE customers SET email = 'Sales@Example.com' WHERE org_id = $1`, "23514"],
    ["an email without an @", `UPDATE customers SET email = 'not-an-email' WHERE org_id = $1`, "23514"],
    ["an empty product name", `UPDATE products SET name = '' WHERE org_id = $1`, "23514"],
    ["a name with stray spaces", `UPDATE categories SET name = ' Tools' WHERE org_id = $1`, "23514"],
    ["a missing order date", `UPDATE orders SET order_date = NULL WHERE org_id = $1`, "23502"],
    ["a second customer with the same email", `UPDATE customers SET email = 'twice@example.com' WHERE org_id = $1`, "23505"],
    ["a second order with the same number", `UPDATE orders SET order_no = 'INV-1001' WHERE org_id = $1`, "23505"],
    [
      "the same product twice on one order",
      `UPDATE order_items SET product_id = 1 WHERE org_id = $1
          AND order_id = (SELECT order_id FROM order_items WHERE org_id = $1 GROUP BY order_id HAVING count(*) > 1 LIMIT 1)`,
      "23505",
    ],
  ])("refuses %s", async (_, statement, code) => {
    expect(await errorCodeOf(statement, [DEMO_ORG_ID])).toBe(code);
  });
});

describe("the anomalies of the flat table are gone", () => {
  it("update: a customer's city is changed in one row and every order sees it", async () => {
    const cities = await inRolledBackTransaction(async (client) => {
      const changed = await client.query(`UPDATE customers SET city = 'Hyderabad' WHERE org_id = $1 AND name = 'Bilal Hardware Store'`, [DEMO_ORG_ID]);
      const seen = await client.query<{ city: string }>(
        `SELECT DISTINCT c.city FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1 AND c.name = 'Bilal Hardware Store'`,
        [DEMO_ORG_ID],
      );
      return { rowsChanged: changed.rowCount, cities: seen.rows.map((r) => r.city) };
    });
    expect(cities).toEqual({ rowsChanged: 1, cities: ["Hyderabad"] });
  });

  it("insert: a new product goes in before anyone has bought it", async () => {
    const added = await inRolledBackTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO products (org_id, category_id, name, list_price)
         SELECT $1, category_id, 'Cordless drill 18V', 18500 FROM categories WHERE org_id = $1 AND name = 'Tools'`,
        [DEMO_ORG_ID],
      );
      return result.rowCount;
    });
    expect(added).toBe(1);
  });

  it("delete: deleting an order removes its lines, but the product and the customer stay", async () => {
    const after = await inRolledBackTransaction(async (client) => {
      await client.query(`DELETE FROM orders WHERE org_id = $1 AND order_no = 'INV-1085'`, [DEMO_ORG_ID]); // the only pipe wrench sale
      const { rows } = await client.query<{ lines: number; wrench: string; ghani: string }>(
        `SELECT (SELECT count(*) FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
                  WHERE o.org_id = $1 AND o.order_no = 'INV-1085')::int AS lines,
                (SELECT list_price::text FROM products WHERE org_id = $1 AND name = 'Pipe wrench 18in') AS wrench,
                (SELECT city FROM customers WHERE org_id = $1 AND name = 'Ghani Construction Supplies') AS ghani`,
        [DEMO_ORG_ID],
      );
      return rows[0];
    });
    expect(after).toEqual({ lines: 0, wrench: "3900.00", ghani: "Peshawar" });
  });

  it("delete: a customer who has orders can't be deleted by accident", async () => {
    expect(await errorCodeOf(`DELETE FROM customers WHERE org_id = $1 AND name = 'Lucky Electric Co.'`, [DEMO_ORG_ID])).toBe("23503");
  });
});

describe("seeding your own company from the demo company", () => {
  const orgId = `org_seed_${crypto.randomUUID().slice(0, 8)}`;

  it("copies every table, with the same revenue, and refuses to copy twice", async () => {
    const result = await inRolledBackTransaction(async (client) => {
      const counts = await copyDemoCompany(client, orgId);
      const { rows } = await client.query<{ revenue: string }>(
        `SELECT sum(quantity * unit_price)::text AS revenue FROM order_items WHERE org_id = $1`,
        [orgId],
      );
      const second = await copyDemoCompany(client, orgId).catch((error: unknown) => error);
      return { counts, revenue: rows[0]!.revenue, second };
    });
    expect(result.counts).toEqual({ categories: 5, customers: 12, products: 17, orders: 121, order_items: 309, flat_sales: 303 });
    expect(result.revenue).toBe("4120050.00");
    expect(result.second).toBeInstanceOf(SeedError);
    expect((result.second as Error).message).toMatch(/already has sales data/);
  });

  it.each([
    ["the demo company itself", DEMO_ORG_ID, /demo company itself/],
    ["an ID with a quote in it", "org'; DROP TABLE orders; --", /doesn't look like a company ID/],
  ])("refuses %s", async (_, target, message) => {
    await expect(inRolledBackTransaction((client) => copyDemoCompany(client, target))).rejects.toThrow(message);
  });
});
