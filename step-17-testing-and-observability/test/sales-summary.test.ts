import { beforeAll, describe, expect, it } from "vitest";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany } from "./companies";
import { callTool } from "./mcp";

// get_sales_summary through /mcp as signed-in users. The seeded companies hold
// a copy of the demo data: 121 orders, 12 months, PKR 4,120,050 in all.

type SummaryRow = { key: string; label: string; orders: number; units: number; revenue: number };
type Summary = {
  companyHasSalesData: boolean;
  rows: SummaryRow[];
  totals: { orders: number; units: number; revenue: number };
  groups: number;
  moreGroups: boolean;
};
type Answer = { rows: Array<Record<string, string | number | null>> };

let seeded: TestCompany;
let other: TestCompany;
let empty: TestCompany;

const summary = (args: Record<string, unknown>, company = seeded) => callOk<Summary>("get_sales_summary", args, company);
const question = async (args: Record<string, unknown>) => (await callOk<Answer>("answer_business_question", args, seeded)).data.rows;

beforeAll(async () => {
  [seeded, other, empty] = await Promise.all([userWithCompany(true), userWithCompany(true), userWithCompany(false)]);
  // A huge order in the other company only: it must never show up in the seeded company's totals.
  await inOwnerTransaction(async (client) => {
    await client.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 9999, 'INV-9999', 1, '2026-11-30')`, [other.orgId]);
    await client.query(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 9999, 1, 1000, 99999)`, [other.orgId]);
  });
}, 60_000);

describe("get_sales_summary agrees with answer_business_question", () => {
  it("by month: the same orders and revenue as monthly_revenue, latest month first", async () => {
    const { data, text } = await summary({ groupBy: "month", limit: 50 });
    const expected = await question({ question: "monthly_revenue" });
    expect(data.rows.map((r) => [r.key, r.orders, r.revenue])).toEqual(
      expected.map((r) => [r.month, r.orders, r.revenue]).reverse(),
    );
    expect(data.rows[0]).toMatchObject({ key: "2026-11", label: "November 2026" });
    expect(data).toMatchObject({ totals: { orders: 121, revenue: 4_120_050 }, groups: 12, moreGroups: false });
    expect(text).toMatch(/^Sales: 121 orders, \d+ units, PKR 4,120,050, across 12 months\. By month: November 2026/);
  });

  it("by product: the same ranking and revenue as top_products", async () => {
    const { data } = await summary({ groupBy: "product", limit: 50 });
    const expected = await question({ question: "top_products", limit: 50 });
    expect(data.rows.map((r) => [r.key, r.units, r.revenue])).toEqual(expected.map((r) => [r.product, r.units, r.revenue]));
    expect(data.rows[0]!.label).toBe(`${expected[0]!.product} (${expected[0]!.category})`);
  });

  it("by customer: the same ranking and revenue as best_customers", async () => {
    const { data } = await summary({ groupBy: "customer", limit: 50 });
    const expected = await question({ question: "best_customers", limit: 50 });
    expect(data.rows.map((r) => [r.label, r.orders, r.revenue])).toEqual(
      expected.map((r) => [`${r.customer}, ${r.city}`, r.orders, r.revenue]),
    );
    expect(data.rows.every((r) => r.key.includes("@"))).toBe(true); // keyed by email, unique per company
  });
});

describe("get_sales_summary: ranges and limits", () => {
  it("totals only the sales in the date range, both ends included", async () => {
    const quarter = await summary({ groupBy: "month", from: "2026-07-01", to: "2026-09-30" });
    expect(quarter.data.rows.map((r) => r.key)).toEqual(["2026-09", "2026-08", "2026-07"]);
    const sum = quarter.data.rows.reduce((total, r) => total + r.revenue, 0);
    expect(quarter.data.totals.revenue).toBeCloseTo(sum, 2);
    expect(quarter.data.totals.revenue).toBeLessThan(4_120_050);
  });

  it("keeps the grand totals whole when the limit cuts the rows, and says so", async () => {
    const { data, text } = await summary({ groupBy: "month", limit: 3 });
    expect(data.rows).toHaveLength(3);
    expect(data).toMatchObject({ groups: 12, moreGroups: true, totals: { orders: 121, revenue: 4_120_050 } });
    expect(text).toMatch(/Showing 3 of 12\./);
  });

  it("stays small: a full 50-row summary is a few kilobytes", async () => {
    const { data } = await summary({ groupBy: "product", limit: 50 });
    expect(JSON.stringify(data).length).toBeLessThan(6_000);
  });

  it("returns a clear error for a range that ends before it starts", async () => {
    expect(await callError("get_sales_summary", { groupBy: "month", from: "2026-12-01", to: "2026-01-01" }, seeded)).toMatch(/after "to"/);
  });

  it("refuses an unknown grouping and a limit over 50", async () => {
    for (const args of [{ groupBy: "city" }, { groupBy: "month", limit: 51 }]) {
      const reply = await callTool("get_sales_summary", args, { token: seeded.token });
      expect(reply.error ?? reply.result?.isError, JSON.stringify(args)).toBeTruthy();
    }
  });
});

describe("get_sales_summary: whose sales", () => {
  it("counts only the caller's company", async () => {
    const mine = await summary({ groupBy: "month" });
    const theirs = await summary({ groupBy: "month" }, other);
    expect(mine.data.totals.revenue).toBe(4_120_050);
    expect(theirs.data.totals.revenue).toBe(4_120_050 + 1000 * 99999);
  });

  it("tells an empty company apart from a quiet period", async () => {
    const none = await summary({ groupBy: "month" }, empty);
    expect(none.data).toMatchObject({ companyHasSalesData: false, rows: [], totals: { orders: 0, revenue: 0 } });
    expect(none.text).toMatch(/no sales data yet/);
    const quiet = await summary({ groupBy: "month", from: "2030-01-01" });
    expect(quiet.data).toMatchObject({ companyHasSalesData: true, rows: [], totals: { orders: 0 } });
    expect(quiet.text).toBe("No sales from 2030-01-01 to today.");
  });
});
