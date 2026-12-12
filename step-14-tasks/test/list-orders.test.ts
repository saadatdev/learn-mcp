import { beforeAll, describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "../src/sales/orders";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany } from "./companies";
import { callTool } from "./mcp";
import { readAsOwner } from "./owner-db";

// list_orders through /mcp as signed-in users. The seeded companies hold a copy
// of the demo data: 121 orders worth PKR 4,120,050, the newest on 2026-11-25.

type Order = { order_no: string; order_date: string; customer: string; city: string; lines: number; total: number };
type Page = {
  companyHasSalesData: boolean;
  matching: { orders: number; revenue: number };
  orders: Order[];
  nextCursor: string | null;
};

let seeded: TestCompany;
let other: TestCompany;
let empty: TestCompany;

const list = (args: Record<string, unknown>, company = seeded) => callOk<Page>("list_orders", args, company);

/** Every page for these filters, following nextCursor to the end. */
async function allPages(args: Record<string, unknown>, company = seeded): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | undefined;
  do {
    const { data } = await list({ ...args, ...(cursor ? { cursor } : {}) }, company);
    pages.push(data);
    cursor = data.nextCursor ?? undefined;
  } while (cursor && pages.length < 20);
  return pages;
}

beforeAll(async () => {
  [seeded, other, empty] = await Promise.all([userWithCompany(true), userWithCompany(true), userWithCompany(false)]);
  // An order that only the other company has, newer than any of the demo's.
  await inOwnerTransaction(async (client) => {
    await client.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 9999, 'INV-9999', 1, '2026-11-30')`, [other.orgId]);
    await client.query(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 9999, 1, 1000, 99999)`, [other.orgId]);
  });
}, 60_000);

describe("list_orders: one page at a time", () => {
  it("returns the newest orders first, with totals for everything that matches", async () => {
    const { data, text } = await list({});
    expect(data.companyHasSalesData).toBe(true);
    expect(data.matching).toEqual({ orders: 121, revenue: 4_120_050 });
    expect(data.orders).toHaveLength(20); // the default page
    expect(data.orders[0]!.order_date).toBe("2026-11-25");
    const dates = data.orders.map((o) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(data.nextCursor).toBeTypeOf("string");
    expect(text).toMatch(/^121 matching orders, worth PKR 4,120,050 in total\. This page has 20/);
  });

  it("pages through every order exactly once, ending with no cursor", async () => {
    const pages = await allPages({ limit: 50 });
    expect(pages.map((p) => p.orders.length)).toEqual([50, 50, 21]);
    expect(pages.at(-1)!.nextCursor).toBeNull();
    const numbers = pages.flatMap((p) => p.orders.map((o) => o.order_no));
    expect(new Set(numbers).size).toBe(121);
    const total = pages.flatMap((p) => p.orders).reduce((sum, o) => sum + o.total, 0);
    expect(total).toBeCloseTo(4_120_050, 2);
  });

  it("keeps a page small enough for the model's context", async () => {
    const { data } = await list({ limit: 50 }); // the largest page allowed
    expect(JSON.stringify(data).length).toBeLessThan(12_000);
    const reply = await list({});
    expect(JSON.stringify(reply.data).length).toBeLessThan(5_000);
  });
});

describe("list_orders: filters", () => {
  it("filters by part of the customer's name, ignoring case", async () => {
    const pages = await allPages({ customer: "AYESHA", limit: 50 });
    const orders = pages.flatMap((p) => p.orders);
    expect(new Set(orders.map((o) => o.customer))).toEqual(new Set(["Ayesha Traders"]));
    const expected = await readAsOwner(seeded.orgId, (query) =>
      query<{ n: number }>(
        `SELECT count(*)::int AS n FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1 AND c.name = 'Ayesha Traders'`,
      ),
    );
    expect(orders).toHaveLength(expected[0]!.n);
    expect(pages[0]!.matching.orders).toBe(expected[0]!.n);
  });

  it("filters by part of a product's name: orders with at least one such line", async () => {
    const { data } = await list({ product: "hex bolt", limit: 50 });
    const expected = await readAsOwner(seeded.orgId, (query) =>
      query<{ n: number }>(
        `SELECT count(DISTINCT i.order_id)::int AS n FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE i.org_id = $1 AND p.name ILIKE '%hex bolt%'`,
      ),
    );
    expect(data.matching.orders).toBe(expected[0]!.n);
    expect(data.orders.length).toBe(Math.min(50, expected[0]!.n));
  });

  it("filters by a date range, both ends included", async () => {
    const { data } = await list({ from: "2026-11-01", to: "2026-11-30", limit: 50 });
    expect(data.orders.length).toBeGreaterThan(0);
    for (const order of data.orders) expect(order.order_date >= "2026-11-01" && order.order_date <= "2026-11-30").toBe(true);
    const single = await list({ from: "2026-11-25", to: "2026-11-25" });
    expect(single.data.orders.every((o) => o.order_date === "2026-11-25")).toBe(true);
    expect(single.data.orders.length).toBeGreaterThan(0);
  });

  it("treats % and _ in a name as plain characters, not wildcards", async () => {
    const { data } = await list({ customer: "%" });
    expect(data.matching.orders).toBe(0);
    expect(data.orders).toEqual([]);
  });

  it("returns a clear error for a range that ends before it starts", async () => {
    expect(await callError("list_orders", { from: "2026-12-01", to: "2026-11-01" }, seeded)).toMatch(/after "to"/);
  });

  it("refuses dates that aren't YYYY-MM-DD, names over 100 characters and pages over 50", async () => {
    for (const args of [{ from: "1 Nov 2026" }, { from: "2026-02-30" }, { customer: "x".repeat(101) }, { limit: 51 }]) {
      const reply = await callTool("list_orders", args, { token: seeded.token });
      expect(reply.error ?? reply.result?.isError, JSON.stringify(args)).toBeTruthy();
    }
  });
});

describe("list_orders: the cursor", () => {
  it("refuses a garbled cursor with a recoverable error", async () => {
    expect(await callError("list_orders", { cursor: "not-a-cursor" }, seeded)).toMatch(/without a cursor/);
  });

  it("refuses a cursor made for different filters, instead of skipping orders", async () => {
    const { data } = await list({ customer: "ayesha", limit: 5 });
    expect(await callError("list_orders", { cursor: data.nextCursor }, seeded)).toMatch(/different filters/);
  });

  it("holds the position and a filter fingerprint, never the company", async () => {
    const { data } = await list({ limit: 5 });
    const cursor = decodeCursor(data.nextCursor!);
    expect(Object.keys(cursor!).sort()).toEqual(["d", "f", "id"]);
    expect(data.nextCursor).not.toContain(seeded.orgId);
    expect(JSON.stringify(cursor)).not.toContain(seeded.orgId);
  });

  it("can't be used to reach another company: the company always comes from the token", async () => {
    // A cursor made by the other company, positioned after its own INV-9999.
    const first = await list({ limit: 1 }, other);
    expect(first.data.orders[0]!.order_no).toBe("INV-9999");
    // Used by the seeded company, it pages through the seeded company's own orders.
    const { data } = await list({ cursor: first.data.nextCursor, limit: 50 }, seeded);
    expect(data.orders.some((o) => o.order_no === "INV-9999")).toBe(false);
    expect(data.matching).toEqual({ orders: 121, revenue: 4_120_050 });
  });

  it("round-trips, and anything that isn't one of ours decodes to nothing", () => {
    const cursor = { d: "2026-11-25", id: 121, f: "0a1b2c3d" };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    expect(decodeCursor(btoa(JSON.stringify({ d: "2026-11-25", id: 1, f: "x", orgId: "org_demo" })))).toBeNull();
    expect(decodeCursor(btoa(JSON.stringify({ d: "not a date", id: 1, f: "0a1b2c3d" })))).toBeNull();
    expect(decodeCursor("%%%")).toBeNull();
  });
});

describe("list_orders: whose orders", () => {
  it("never shows another company's orders", async () => {
    const numbers = (await allPages({ limit: 50 })).flatMap((p) => p.orders.map((o) => o.order_no));
    expect(numbers).not.toContain("INV-9999");
    const theirs = await list({ limit: 1 }, other);
    expect(theirs.data.matching.orders).toBe(122);
  });

  it("tells an empty company apart from a search with no results", async () => {
    const { data, text } = await list({}, empty);
    expect(data).toMatchObject({ companyHasSalesData: false, matching: { orders: 0, revenue: 0 }, orders: [], nextCursor: null });
    expect(text).toMatch(/no orders yet/);
  });
});
