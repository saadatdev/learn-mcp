import { type Period, addMonths, monthsIn } from "./params";

// The arithmetic of a sales report (step 13). Pure functions with no database
// and no Workflow, so the tests can check them directly and every run computes
// the same totals from the same pages.
//
// The Workflow reads the year (step 14: any period of whole months) page by page. Each page step returns only small
// running totals keyed by month, product ID and customer ID: never the raw
// rows, and no names or emails, so what Workflows saves for a step stays a few
// KB and holds no personal data. The compute step adds the pages together.

/** Orders, units and revenue for one month, product or customer. */
export type Tally = { orders: number; units: number; revenue: number };

/** One page's running totals. An order is wholly inside one page, so page totals simply add up. */
export type PageTotals = {
  orders: number;
  units: number;
  revenue: number;
  /** "YYYY-MM" (step 14: a period can span years, so the year is part of the key). */
  months: Record<string, Tally>;
  /** Keyed by product_id. */
  products: Record<string, Tally>;
  /** Keyed by customer_id. */
  customers: Record<string, Tally>;
};

export type PageOrder = { order_id: number; order_date: string; customer_id: number };
export type PageLine = { order_id: number; product_id: number; quantity: number; revenue: number };

const empty = (): Tally => ({ orders: 0, units: 0, revenue: 0 });

function add(into: Record<string, Tally>, key: string, tally: Tally): void {
  const current = (into[key] ??= empty());
  current.orders += tally.orders;
  current.units += tally.units;
  current.revenue += tally.revenue;
}

/** Sum one page: its orders and their lines. */
export function totalPage(orders: PageOrder[], lines: PageLine[]): PageTotals {
  const page: PageTotals = { orders: orders.length, units: 0, revenue: 0, months: {}, products: {}, customers: {} };
  const byOrder = new Map<number, PageLine[]>();
  for (const line of lines) {
    const list = byOrder.get(line.order_id) ?? [];
    list.push(line);
    byOrder.set(line.order_id, list);
  }
  for (const order of orders) {
    const its = byOrder.get(order.order_id) ?? [];
    const units = its.reduce((sum, l) => sum + l.quantity, 0);
    const revenue = its.reduce((sum, l) => sum + l.revenue, 0);
    page.units += units;
    page.revenue += revenue;
    add(page.months, order.order_date.slice(0, 7), { orders: 1, units, revenue });
    add(page.customers, String(order.customer_id), { orders: 1, units, revenue });
    // Each product counts the order once, however many lines of it the order has.
    const perProduct = new Map<number, Tally>();
    for (const line of its) {
      const t = perProduct.get(line.product_id) ?? { orders: 1, units: 0, revenue: 0 };
      t.units += line.quantity;
      t.revenue += line.revenue;
      perProduct.set(line.product_id, t);
    }
    for (const [productId, t] of perProduct) add(page.products, String(productId), t);
  }
  return page;
}

/** How many products and customers the finished report lists by name. */
export const TOP = 10;

export type Ranked = Tally & { id: number };

/** The report before names are added: what the compute step returns. */
export type ReportTotals = {
  /** The year the period starts in (the whole report, for a calendar-year report). */
  year: number;
  /** The first and last month covered, "YYYY-MM" (step 14). */
  from: string;
  to: string;
  orders: number;
  units: number;
  revenue: number;
  /** Every month of the period, oldest first, with zeros for months without sales. */
  months: Array<Tally & { month: string }>;
  topProducts: Ranked[];
  topCustomers: Ranked[];
  productsWithSales: number;
  customersWithSales: number;
};

/** Money to the cent, so the saved report reads cleanly and the same pages always give the same numbers. */
export const cents = (amount: number): number => Math.round(amount * 100) / 100;

function rank(tallies: Record<string, Tally>): Ranked[] {
  return Object.entries(tallies)
    .map(([id, t]) => ({ id: Number(id), orders: t.orders, units: t.units, revenue: cents(t.revenue) }))
    // Highest revenue first; ties by ID, so the order never depends on how the pages fell.
    .sort((a, b) => b.revenue - a.revenue || a.id - b.id)
    .slice(0, TOP);
}

/**
 * Add the pages together into the report's totals. `over` is a calendar year
 * (step 13's reports) or a period of whole months (step 14's).
 */
export function computeReport(over: number | Period, pages: PageTotals[]): ReportTotals {
  const period: Period = typeof over === "number" ? { start: `${over}-01-01`, end: `${over + 1}-01-01` } : over;
  const first = period.start.slice(0, 7);
  const count = monthsIn(period);
  const all: PageTotals = { orders: 0, units: 0, revenue: 0, months: {}, products: {}, customers: {} };
  for (const page of pages) {
    all.orders += page.orders;
    all.units += page.units;
    all.revenue += page.revenue;
    for (const [k, t] of Object.entries(page.months)) add(all.months, k, t);
    for (const [k, t] of Object.entries(page.products)) add(all.products, k, t);
    for (const [k, t] of Object.entries(page.customers)) add(all.customers, k, t);
  }
  const months = Array.from({ length: count }, (_, i) => {
    const month = addMonths(first, i).slice(0, 7);
    const t = all.months[month] ?? empty();
    return { month, orders: t.orders, units: t.units, revenue: cents(t.revenue) };
  });
  return {
    year: Number(first.slice(0, 4)),
    from: first,
    to: addMonths(first, count - 1).slice(0, 7),
    orders: all.orders,
    units: all.units,
    revenue: cents(all.revenue),
    months,
    topProducts: rank(all.products),
    topCustomers: rank(all.customers),
    productsWithSales: Object.keys(all.products).length,
    customersWithSales: Object.keys(all.customers).length,
  };
}
