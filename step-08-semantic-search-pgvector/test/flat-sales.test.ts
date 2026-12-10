import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { sharedTenant } from "./tenants";

// The flat spreadsheet loaded by db/migrations/0001_staging_flat_sales.sql,
// checked on the test branch (the test setup applied the migration). These
// pin down the facts the anomaly demo (npm run db:anomalies) and the
// normalization in the next migrations rely on.

const DEMO = sharedTenant("org_demo");

describe("staging.flat_sales", () => {
  it("holds a year of the demo company's sales, one row per order line", async () => {
    const summary = await forTenant(DEMO, async (query) =>
      (
        await query<{ rows: number; orders: number; customers: number; first: string; last: string; foreign_rows: number }>(
          `SELECT count(*)::int AS rows,
                  count(DISTINCT order_no)::int AS orders,
                  count(DISTINCT customer_name)::int AS customers,
                  min(order_date)::text AS first,
                  max(order_date)::text AS last
             FROM staging.flat_sales WHERE org_id = $1`,
        )
      )[0]!,
    );
    expect(summary).toEqual({ rows: 303, orders: 121, customers: 12, first: "2025-12-01", last: "2026-11-25" });
  });

  it("has six rows that squeeze two products into one cell, with every list the same length", async () => {
    const rows = await forTenant(DEMO, (query) =>
      query<{ product_name: string; category: string; unit_price: string; quantity: string }>(
        `SELECT product_name, category, unit_price, quantity FROM staging.flat_sales
          WHERE org_id = $1 AND product_name LIKE '%,%' ORDER BY row_no`,
      ),
    );
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      const lengths = [row.product_name, row.category, row.unit_price, row.quantity].map((cell) => cell.split(",").length);
      expect(lengths).toEqual([2, 2, 2, 2]);
    }
  });

  it("repeats facts inconsistently: a customer with two cities, a category with two spellings", async () => {
    const [cities, spellings] = await forTenant(DEMO, async (query) => [
      await query<{ customer_name: string; cities: string[] }>(
        `SELECT customer_name, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
           FROM staging.flat_sales WHERE org_id = $1
          GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1`,
      ),
      await query<{ category: string; rows: number }>(
        `SELECT category, count(*)::int AS rows FROM staging.flat_sales
          WHERE org_id = $1 AND category IN ('Fasteners', 'Fastners') AND product_name NOT LIKE '%,%'
          GROUP BY category ORDER BY category`,
      ),
    ]);
    expect(cities).toEqual([{ customer_name: "Ayesha Traders", cities: ["Islamabad", "Lahore"] }]);
    expect(spellings.find((row) => row.category === "Fastners")?.rows).toBe(2);
  });

  it("records the price each line was sold at, which changes over the year", async () => {
    const prices = await forTenant(DEMO, (query) =>
      query<{ unit_price: string; first: string; last: string }>(
        `SELECT unit_price, min(order_date)::text AS first, max(order_date)::text AS last
           FROM staging.flat_sales WHERE org_id = $1 AND product_name = 'Steel hex bolt M8x50 (box of 100)'
          GROUP BY unit_price ORDER BY first`,
      ),
    );
    expect(prices.map((p) => p.unit_price)).toEqual(["1450", "1600"]);
    expect(prices[0]!.last < "2026-07-01" && prices[1]!.first >= "2026-07-01").toBe(true);
  });

  it("has facts stored only once, which a delete would lose: one pipe wrench sale, one Lucky Electric order", async () => {
    const counts = await forTenant(DEMO, async (query) =>
      (
        await query<{ wrench_rows: number; lucky_orders: number }>(
          `SELECT count(*) FILTER (WHERE product_name = 'Pipe wrench 18in')::int AS wrench_rows,
                  count(DISTINCT order_no) FILTER (WHERE customer_name = 'Lucky Electric Co.')::int AS lucky_orders
             FROM staging.flat_sales WHERE org_id = $1`,
        )
      )[0]!,
    );
    expect(counts).toEqual({ wrench_rows: 1, lucky_orders: 1 });
  });

  it("can't record a product without an order (the insert anomaly)", async () => {
    const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
    client.on("error", () => {});
    await client.connect();
    try {
      await client.query("BEGIN");
      await expect(
        client.query(
          `INSERT INTO staging.flat_sales (org_id, row_no, product_name, category, unit_price, quantity)
           VALUES ('org_demo', 10000, 'Cordless drill 18V', 'Tools', '18500', '0')`,
        ),
      ).rejects.toMatchObject({ code: "23502", column: "order_no" }); // not_null_violation
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });
});
