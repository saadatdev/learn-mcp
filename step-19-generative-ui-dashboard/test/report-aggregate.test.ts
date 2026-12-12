import { describe, expect, it } from "vitest";
import { TOP, cents, computeReport, totalPage } from "../src/reports/aggregate";

// Step 13: the report's arithmetic, with no database and no Workflow. The
// Workflow sums each page of orders (totalPage) and then adds the pages
// together (computeReport), so splitting the year into pages must never
// change the answer.

const orders = [
  { order_id: 1, order_date: "2026-01-15", customer_id: 10 },
  { order_id: 2, order_date: "2026-01-20", customer_id: 11 },
  { order_id: 3, order_date: "2026-03-02", customer_id: 10 },
  { order_id: 4, order_date: "2026-12-31", customer_id: 12 }, // an order with no lines still counts
];
const lines = [
  { order_id: 1, product_id: 100, quantity: 2, revenue: 20 },
  { order_id: 1, product_id: 100, quantity: 1, revenue: 10 }, // the same product twice in one order
  { order_id: 1, product_id: 200, quantity: 5, revenue: 2.5 },
  { order_id: 2, product_id: 200, quantity: 1, revenue: 0.5 },
  { order_id: 3, product_id: 100, quantity: 4, revenue: 40 },
];

describe("totalPage", () => {
  it("sums a page by month, product and customer, counting each order once per product", () => {
    const page = totalPage(orders, lines);
    expect(page).toMatchObject({ orders: 4, units: 13, revenue: 73 });
    // Step 14: months are keyed "YYYY-MM", because a report's period can span years.
    expect(page.months).toEqual({
      "2026-01": { orders: 2, units: 9, revenue: 33 },
      "2026-03": { orders: 1, units: 4, revenue: 40 },
      "2026-12": { orders: 1, units: 0, revenue: 0 },
    });
    expect(page.products["100"]).toEqual({ orders: 2, units: 7, revenue: 70 });
    expect(page.products["200"]).toEqual({ orders: 2, units: 6, revenue: 3 });
    expect(page.customers["10"]).toEqual({ orders: 2, units: 12, revenue: 72.5 });
  });

  it("ignores lines of orders that aren't on the page", () => {
    expect(totalPage([orders[1]!], lines)).toMatchObject({ orders: 1, units: 1, revenue: 0.5 });
  });
});

describe("computeReport", () => {
  it("gives the same totals however the year is split into pages", () => {
    const whole = computeReport(2026, [totalPage(orders, lines)]);
    const split = computeReport(2026, [
      totalPage(orders.slice(0, 1), lines),
      totalPage(orders.slice(1, 3), lines),
      totalPage(orders.slice(3), lines),
    ]);
    expect(split).toEqual(whole);
  });

  it("lists all twelve months, January first, with zeros for months without sales", () => {
    const report = computeReport(2026, [totalPage(orders, lines)]);
    expect(report.months.map((m) => m.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`));
    expect(report.months[1]).toEqual({ month: "2026-02", orders: 0, units: 0, revenue: 0 });
    expect(report.months.reduce((sum, m) => sum + m.orders, 0)).toBe(report.orders);
  });

  it("ranks products and customers by revenue, ties by ID, and keeps the top ten", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ order_id: i + 1, order_date: "2026-05-01", customer_id: i + 1 }));
    // Every order has the same revenue except order 15, so ranks 2 to 11 are a tie broken by ID.
    const manyLines = many.map((o) => ({ order_id: o.order_id, product_id: o.order_id, quantity: 1, revenue: o.order_id === 15 ? 99 : 5 }));
    const report = computeReport(2026, [totalPage(many, manyLines)]);
    expect(report.topProducts).toHaveLength(TOP);
    expect(report.topProducts.map((p) => p.id)).toEqual([15, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(report.productsWithSales).toBe(15);
    expect(report.customersWithSales).toBe(15);
  });

  it("rounds money to the cent", () => {
    expect(cents(0.1 + 0.2)).toBe(0.3);
    const report = computeReport(2026, [totalPage([orders[0]!], [{ order_id: 1, product_id: 1, quantity: 3, revenue: 3.016 }])]);
    expect(report.revenue).toBe(3.02);
  });

  it("is all zeros for a year with no orders", () => {
    const report = computeReport(2030, []);
    expect(report).toMatchObject({ year: 2030, orders: 0, units: 0, revenue: 0, topProducts: [], topCustomers: [], productsWithSales: 0 });
    expect(report.months).toHaveLength(12);
  });
});
