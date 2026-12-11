// The fixed SQL behind get_sales_summary: totals grouped by month, product or
// customer, for an optional date range.
//
// These are the queries behind answer_business_question's monthly_revenue,
// top_products and best_customers, with the same joins and the same revenue
// definition (quantity times the price on the day of each sale, the copy on
// purpose in order_items.unit_price), plus a date range and a common row shape.
// test/sales-summary.test.ts checks that, with no date range, the totals
// agree with those three questions.
//
// Parameters: $1 the caller's company (from forTenant), $2 from date, $3 to
// date (inclusive, NULL = open), and in the grouped queries $4 = row limit.

// The groupings are defined once, in the contract the SalesChart widget shares.
import { SUMMARY_GROUPS, type SummaryGroup } from "../contracts/sales-summary";

export { SUMMARY_GROUPS, type SummaryGroup };

/** The sales lines in the date range: every grouped query starts from these. */
const LINES_IN_RANGE = `
        FROM orders AS o
        JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id`;
const IN_RANGE = `
         AND ($2::date IS NULL OR o.order_date >= $2::date)
         AND ($3::date IS NULL OR o.order_date <= $3::date)`;

/**
 * One query per grouping. Each row: key (stable: a month, a product name,
 * a customer email), label (for people), orders, units and revenue.
 */
export const SUMMARY_SQL: Record<SummaryGroup, string> = {
  // The latest months first, so a limit keeps the most recent ones.
  month: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS key,
             to_char(o.order_date, 'FMMonth YYYY') AS label,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity)::int AS units,
             sum(i.quantity * i.unit_price)::float8 AS revenue
        ${LINES_IN_RANGE}
       WHERE o.org_id = $1 AND i.org_id = $1 ${IN_RANGE}
       GROUP BY key, label
       ORDER BY key DESC
       LIMIT $4`,

  product: `
      SELECT p.name AS key,
             p.name || ' (' || c.name || ')' AS label,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity)::int AS units,
             sum(i.quantity * i.unit_price)::float8 AS revenue
        ${LINES_IN_RANGE}
        JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE o.org_id = $1 AND i.org_id = $1 AND p.org_id = $1 AND c.org_id = $1 ${IN_RANGE}
       GROUP BY p.product_id, p.name, c.name
       ORDER BY revenue DESC, key
       LIMIT $4`,

  customer: `
      SELECT cu.email AS key,
             cu.name || ', ' || cu.city AS label,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity)::int AS units,
             sum(i.quantity * i.unit_price)::float8 AS revenue
        ${LINES_IN_RANGE}
        JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND i.org_id = $1 AND cu.org_id = $1 ${IN_RANGE}
       GROUP BY cu.customer_id, cu.email, cu.name, cu.city
       ORDER BY revenue DESC, key
       LIMIT $4`,
};

/**
 * Totals over the whole range, whatever the limit: all orders, units and
 * revenue, plus how many months, products and customers had sales, so the
 * tool can say whether the grouped rows are all of them.
 */
export const SUMMARY_TOTALS_SQL = `
      SELECT count(DISTINCT o.order_id)::int AS orders,
             coalesce(sum(i.quantity), 0)::int AS units,
             coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS revenue,
             count(DISTINCT to_char(o.order_date, 'YYYY-MM'))::int AS months,
             count(DISTINCT i.product_id)::int AS products,
             count(DISTINCT o.customer_id)::int AS customers
        ${LINES_IN_RANGE}
       WHERE o.org_id = $1 AND i.org_id = $1 ${IN_RANGE}`;

export type SummaryRow = { key: string; label: string; orders: number; units: number; revenue: number };
export type SummaryTotals = { orders: number; units: number; revenue: number; months: number; products: number; customers: number };

/** Which count in the totals says how many groups there are. */
export const GROUP_COUNT: Record<SummaryGroup, keyof SummaryTotals> = { month: "months", product: "products", customer: "customers" };
