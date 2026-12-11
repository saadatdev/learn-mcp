import pg, { Client } from "pg";
import { describeTarget } from "./lib/migrations.ts";

// npm run db:anomalies: show the update, insert and delete anomalies of
// staging.flat_sales on the step-09-dev branch.
//
// Everything runs in ONE transaction that is always rolled back at the end, so
// the demo changes nothing: the updates, inserts and deletes below happen,
// you see their effect, and then they are undone. It uses MIGRATE_URL_DEV from
// .env.neon (the owner's direct connection), because the demo writes.

type Step = {
  title: string;
  /** Run this, show what comes back. */
  sql: string;
  /** The statement is supposed to fail; show the error and carry on. */
  expectError?: boolean;
};

const DEMO_ORG = "org_demo";
const DEMO = `org_id = '${DEMO_ORG}'`;

// Row-level security (migration 0006) shows a transaction only the company it
// set, the same way the Worker's forTenant() does. The demo works on the demo
// company, so it sets that company first. (The owner role has BYPASSRLS on
// Neon and would see every company anyway; this keeps the script correct where
// it doesn't.)
const SET_COMPANY = "SELECT set_config('app.tenant_id', $1, true)";

// Show a date column as the date itself (2026-08-20). By default pg turns it into a
// JavaScript Date at local midnight, which prints as the previous day in UTC.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

const sections: Array<{ heading: string; explanation: string; steps: Step[] }> = [
  {
    heading: "UPDATE ANOMALY",
    explanation:
      "One fact (where a customer is) is typed on every row of every order, so changing it means changing many rows. Miss one and the table contradicts itself.",
    steps: [
      {
        title: "It already happened: customers who appear with more than one city",
        sql: `SELECT customer_name, string_agg(DISTINCT customer_city, ' / ') AS cities, count(*)::int AS rows
                FROM staging.flat_sales WHERE ${DEMO}
               GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1`,
      },
      {
        title: "Ayesha Traders' rows that still say Lahore after their first Islamabad order (copied from an old row)",
        sql: `SELECT row_no, order_no, order_date, customer_city
                FROM staging.flat_sales WHERE ${DEMO} AND customer_name = 'Ayesha Traders' AND customer_city = 'Lahore'
                 AND order_date > (SELECT min(order_date) FROM staging.flat_sales
                                    WHERE ${DEMO} AND customer_name = 'Ayesha Traders' AND customer_city = 'Islamabad')
               ORDER BY order_date`,
      },
      {
        title: "The same with a category: one product, two spellings",
        sql: `SELECT product_name, category, count(*)::int AS rows
                FROM staging.flat_sales WHERE ${DEMO} AND product_name = 'Hex nut M8 (box of 100)'
               GROUP BY product_name, category ORDER BY rows DESC`,
      },
      {
        title: "Make it happen: Bilal Hardware Store moves to Hyderabad. How many rows hold Bilal's city?",
        sql: `SELECT count(*)::int AS rows_to_change FROM staging.flat_sales WHERE ${DEMO} AND customer_name = 'Bilal Hardware Store'`,
      },
      {
        title: "A clerk updates only the latest order's rows",
        sql: `UPDATE staging.flat_sales SET customer_city = 'Hyderabad'
               WHERE ${DEMO} AND order_no = (SELECT max(order_no) FROM staging.flat_sales
                                              WHERE ${DEMO} AND customer_name = 'Bilal Hardware Store')`,
      },
      {
        title: "Now, which city is Bilal in? The table gives two answers",
        sql: `SELECT customer_city, count(*)::int AS rows FROM staging.flat_sales
               WHERE ${DEMO} AND customer_name = 'Bilal Hardware Store' GROUP BY customer_city ORDER BY rows DESC`,
      },
    ],
  },
  {
    heading: "INSERT ANOMALY",
    explanation:
      "A row is an order line, so a fact that isn't part of an order (a new product, a new customer) has nowhere to go.",
    steps: [
      {
        title: "Add the new 'Cordless drill 18V' to the catalog before anyone has bought one",
        sql: `INSERT INTO staging.flat_sales (org_id, row_no, product_name, category, unit_price, quantity)
              VALUES ('org_demo', 10000, 'Cordless drill 18V', 'Tools', '18500', '0')`,
        expectError: true,
      },
      {
        title: "Customers and orders before the usual workaround",
        sql: `SELECT count(DISTINCT customer_name)::int AS customers, count(DISTINCT order_no)::int AS orders
                FROM staging.flat_sales WHERE ${DEMO}`,
      },
      {
        title: "The workaround: a fake order with a fake customer, just to hold the product",
        sql: `INSERT INTO staging.flat_sales
                (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
                 product_name, category, unit_price, quantity)
              VALUES ('org_demo', 10000, 'NO-ORDER', CURRENT_DATE, '(none)', '(none)', '(none)',
                      'Cordless drill 18V', 'Tools', '18500', '0')`,
      },
      {
        title: "Customers and orders after it: one customer and one order that don't exist",
        sql: `SELECT count(DISTINCT customer_name)::int AS customers, count(DISTINCT order_no)::int AS orders
                FROM staging.flat_sales WHERE ${DEMO}`,
      },
    ],
  },
  {
    heading: "DELETE ANOMALY",
    explanation:
      "Deleting an order line also deletes the only copy of any fact stored on it: a product's price, a customer's email and city.",
    steps: [
      {
        title: "The pipe wrench has been sold exactly once",
        sql: `SELECT row_no, order_no, order_date, customer_name, product_name, unit_price
                FROM staging.flat_sales WHERE ${DEMO} AND product_name = 'Pipe wrench 18in'`,
      },
      {
        title: "The customer returns it, so that order is deleted",
        sql: `DELETE FROM staging.flat_sales
               WHERE ${DEMO} AND order_no IN (SELECT order_no FROM staging.flat_sales
                                               WHERE ${DEMO} AND product_name = 'Pipe wrench 18in')`,
      },
      {
        title: "What do we sell the pipe wrench for? The table has forgotten it exists",
        sql: `SELECT DISTINCT product_name, category, unit_price
                FROM staging.flat_sales WHERE ${DEMO} AND product_name = 'Pipe wrench 18in'`,
      },
      {
        title: "Lucky Electric Co. has placed one order. Delete it, then look for their email and city",
        sql: `DELETE FROM staging.flat_sales
               WHERE ${DEMO} AND customer_name = 'Lucky Electric Co.'
              RETURNING order_no, customer_email, customer_city`,
      },
      {
        title: "Lucky Electric's contact details after the delete",
        sql: `SELECT DISTINCT customer_email, customer_city
                FROM staging.flat_sales WHERE ${DEMO} AND customer_name = 'Lucky Electric Co.'`,
      },
    ],
  },
];

async function main(): Promise<void> {
  const connectionString = process.env.MIGRATE_URL_DEV;
  if (!connectionString) throw new Error("MIGRATE_URL_DEV is not set in .env.neon (the step-09-dev branch, direct connection).");
  console.log(`Showing anomalies on ${describeTarget(connectionString)} (dev). Everything is rolled back at the end.\n`);

  const client = new Client({ connectionString, application_name: "learn-mcp-step-09-anomalies", enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(SET_COMPANY, [DEMO_ORG]);
    for (const section of sections) {
      console.log(`\n=== ${section.heading} ===\n${section.explanation}\n`);
      for (const step of section.steps) {
        console.log(`-- ${step.title}\n${step.sql.replace(/^\s+/gm, "   ")}`);
        // A savepoint lets the transaction carry on after a statement that is meant to fail.
        await client.query("SAVEPOINT step");
        try {
          const result = await client.query(step.sql);
          if (result.rows.length > 0) console.table(result.rows);
          else if (result.command === "SELECT") console.log("   (no rows)");
          if (result.command !== "SELECT") console.log(`   ${result.command}: ${result.rowCount} row(s)`);
          await client.query("RELEASE SAVEPOINT step");
        } catch (error) {
          if (!step.expectError) throw error;
          console.log(`   ERROR (expected): ${(error as Error).message}`);
          await client.query("ROLLBACK TO SAVEPOINT step");
        }
        console.log("");
      }
    }
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
  // A short read-only transaction of its own, so the company can be set for it too.
  await client.query("BEGIN TRANSACTION READ ONLY");
  await client.query(SET_COMPANY, [DEMO_ORG]);
  const { rows } = await client.query<{ rows: number }>(`SELECT count(*)::int AS rows FROM staging.flat_sales WHERE ${DEMO}`);
  await client.query("COMMIT");
  console.log(`Rolled back: staging.flat_sales still has ${rows[0]!.rows} rows, exactly as the migration loaded them.`);
  await client.end();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
