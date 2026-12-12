import { describe, expect, it } from "vitest";
import { matchOne, prefillFrom } from "../src/tools/open-order-form";
import { bars, describeChart } from "../widgets/shared/chart";
import { compact, money, monthLabel } from "../widgets/shared/format";

// The widgets' pure helpers (no DOM), and the order form's prefill matching.

const ROWS = [
  { key: "2026-11", label: "November 2026", orders: 4, units: 40, revenue: 2000 },
  { key: "2026-10", label: "October 2026", orders: 2, units: 10, revenue: 500 },
  { key: "2026-09", label: "September 2026", orders: 0, units: 0, revenue: 0 },
];

describe("SalesChart bars", () => {
  it("shows months oldest first, sized against the largest value", () => {
    expect(bars(ROWS, "month", "revenue")).toEqual([
      { key: "2026-09", label: "September 2026", value: 0, percent: 0 },
      { key: "2026-10", label: "October 2026", value: 500, percent: 25 },
      { key: "2026-11", label: "November 2026", value: 2000, percent: 100 },
    ]);
  });

  it("keeps products and customers in the tool's order (largest first), for any measure", () => {
    expect(bars(ROWS, "product", "units").map((bar) => [bar.key, bar.percent])).toEqual([
      ["2026-11", 100],
      ["2026-10", 25],
      ["2026-09", 0],
    ]);
  });

  it("an all-zero range gives empty bars, not a division by zero", () => {
    expect(bars([ROWS[2]!], "month", "orders")).toEqual([{ key: "2026-09", label: "September 2026", value: 0, percent: 0 }]);
  });

  it("describes the chart in one sentence for screen readers", () => {
    expect(describeChart({ rows: ROWS, groupBy: "month" }, "revenue", String)).toBe(
      "Bar chart of revenue across 3 months. Highest: November 2026, 2000.",
    );
    expect(describeChart({ rows: [], groupBy: "product" }, "units", String)).toBe("No sales to chart.");
  });
});

describe("widget formatting", () => {
  // Intl puts a no-break space (U+00A0) after the currency code, so "PKR" never wraps away from its number.
  const plain = (text: string) => text.replace(/ /g, " ");

  it("formats PKR in the host's language, with paisa only when there are some", () => {
    expect(plain(money(12345, "en-US"))).toBe("PKR 12,345");
    expect(plain(money(12.5, "en-US"))).toBe("PKR 12.50");
    // A host language the runtime doesn't know falls back to English rather than failing.
    expect(plain(money(1000, "not-a-locale-!!"))).toBe("PKR 1,000");
  });

  it("shortens big numbers for bar labels and names months without time-zone drift", () => {
    expect(compact(1_250_000, "en-US")).toBe("1.3M");
    expect(monthLabel("2026-01", "en-US")).toBe("January 2026");
    expect(monthLabel("2026-01", "en-US", true)).toBe("Jan 26");
    expect(monthLabel("Copper wire", "en-US")).toBe("Copper wire");
  });
});

describe("open_order_form prefill", () => {
  const customers = [
    { email: "ayesha@traders.example", name: "Ayesha Traders", city: "Lahore" },
    { email: "ali@ali-sons.example", name: "Ali & Sons", city: "Karachi" },
    { email: "ali.k@kazmi.example", name: "Ali Kazmi Stores", city: "Multan" },
  ];
  const products = [
    { name: "Hex bolt M8 (box of 100)", category: "Fasteners", list_price: 900 },
    { name: "Hex bolt M10 (box of 100)", category: "Fasteners", list_price: 1200 },
    { name: "PVC pipe 1in (6m)", category: "Plumbing", list_price: 650 },
  ];

  it("matches exactly (any case) first, then the one record that contains the text; two candidates match nothing", () => {
    expect(matchOne(customers, "AYESHA TRADERS", (c) => [c.name, c.email])?.email).toBe("ayesha@traders.example");
    expect(matchOne(customers, "kazmi", (c) => [c.name, c.email])?.email).toBe("ali.k@kazmi.example");
    expect(matchOne(customers, "ali", (c) => [c.name, c.email])).toBeNull();
    expect(matchOne(products, "hex bolt", (p) => [p.name])).toBeNull();
    expect(matchOne(products, "pvc", (p) => [p.name])?.name).toBe("PVC pipe 1in (6m)");
  });

  it("keeps what matched, reports what didn't, and never lists a product twice", () => {
    const prefill = prefillFrom(
      {
        customer: "ayesha",
        orderDate: "2026-12-01",
        lines: [
          { product: "pvc", quantity: 4 },
          { product: "PVC pipe 1in (6m)", quantity: 1 },
          { product: "hex bolt", quantity: 2 },
        ],
      },
      customers,
      products,
      "2026-12-12",
    );
    expect(prefill).toEqual({
      customerEmail: "ayesha@traders.example",
      orderDate: "2026-12-01",
      lines: [{ product: "PVC pipe 1in (6m)", quantity: 4 }],
      unmatched: ["product “PVC pipe 1in (6m)” (listed twice)", "product “hex bolt”"],
    });
  });

  it("drops a date the order couldn't have, and says so", () => {
    expect(prefillFrom({ orderDate: "2027-01-01" }, customers, products, "2026-12-12")).toMatchObject({
      orderDate: null,
      unmatched: ["date 2027-01-01 (must be from 2000-01-01 to 2026-12-12)"],
    });
  });
});
