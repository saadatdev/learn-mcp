import type { Row } from "./questions";

// Comparing the flat spreadsheet with the normalized tables: a row-by-row
// diff of one question's answers, and the anomalies found in the company's
// flat rows that explain the differences.

export type Difference = {
  key: string;
  kind: "only_in_flat" | "only_in_normalized" | "different";
  flat: Row | null;
  normalized: Row | null;
};

function keyOf(row: Row, key: string[]): string {
  return key.length === 0 ? "(whole answer)" : key.map((column) => String(row[column])).join(" | ");
}

function sameValue(a: Row[string] | undefined, b: Row[string] | undefined): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 0.005; // money to the paisa
  return a === b;
}

/** Match rows by their key columns and report what differs. Pure, so it is tested on its own. */
export function diffRows(key: string[], flat: Row[], normalized: Row[]): { same: number; differences: Difference[] } {
  const flatByKey = new Map(flat.map((row) => [keyOf(row, key), row]));
  const differences: Difference[] = [];
  let same = 0;
  for (const row of normalized) {
    const k = keyOf(row, key);
    const other = flatByKey.get(k);
    flatByKey.delete(k);
    if (!other) differences.push({ key: k, kind: "only_in_normalized", flat: null, normalized: row });
    else if (Object.keys(row).every((column) => sameValue(row[column], other[column]))) same += 1;
    else differences.push({ key: k, kind: "different", flat: other, normalized: row });
  }
  for (const [k, row] of flatByKey) differences.push({ key: k, kind: "only_in_flat", flat: row, normalized: null });
  return { same, differences };
}

export type AnomalyKind =
  | "several_values_in_one_cell"
  | "product_with_several_categories"
  | "customer_with_several_cities"
  | "fact_stored_on_one_order";

export const ANOMALIES: Record<AnomalyKind, { breaks: "1NF" | "2NF" | "3NF"; explanation: string }> = {
  several_values_in_one_cell: {
    breaks: "1NF",
    explanation:
      "These rows put two products in one cell, so their price and quantity are text lists that can't be added up. " +
      "The flat answers leave these lines out; the normalized design gives each product its own order line.",
  },
  product_with_several_categories: {
    breaks: "2NF",
    explanation:
      "The category is typed again on every line, and a typo on some lines gives one product two categories (an " +
      "update anomaly). The normalized design stores each product's category once.",
  },
  customer_with_several_cities: {
    breaks: "3NF",
    explanation:
      "The city is typed on every order, and orders copied from old ones still carry the old city, so one customer " +
      "has two cities (an update anomaly). The normalized design stores each customer's city once.",
  },
  fact_stored_on_one_order: {
    breaks: "3NF",
    explanation:
      "These facts appear on a single order. Deleting that order from the flat table would erase the product's price " +
      "or the customer's email and city (a delete anomaly). The normalized design keeps them in products and customers.",
  },
};

// Every branch reads only the caller's company: "s.org_id = $1" in each.
export const ANOMALY_SQL = `
  SELECT 'several_values_in_one_cell' AS kind, count(*)::int AS count,
         coalesce((array_agg(format('row %s (%s): %s', s.row_no, s.order_no, s.product_name) ORDER BY s.row_no))[1:3], '{}') AS examples
    FROM staging.flat_sales AS s
   WHERE s.org_id = $1 AND s.product_name LIKE '%,%'
  UNION ALL
  SELECT 'product_with_several_categories', count(*)::int,
         coalesce((array_agg(format('%s: %s', t.product_name, t.categories) ORDER BY t.product_name))[1:3], '{}')
    FROM (SELECT s.product_name, string_agg(DISTINCT s.category, ', ') AS categories
            FROM staging.flat_sales AS s
           WHERE s.org_id = $1 AND s.product_name NOT LIKE '%,%'
           GROUP BY s.product_name
          HAVING count(DISTINCT s.category) > 1) AS t
  UNION ALL
  SELECT 'customer_with_several_cities', count(*)::int,
         coalesce((array_agg(format('%s: %s', t.customer_name, t.cities) ORDER BY t.customer_name))[1:3], '{}')
    FROM (SELECT s.customer_name, string_agg(DISTINCT s.customer_city, ', ') AS cities
            FROM staging.flat_sales AS s
           WHERE s.org_id = $1
           GROUP BY s.customer_name
          HAVING count(DISTINCT s.customer_city) > 1) AS t
  UNION ALL
  SELECT 'fact_stored_on_one_order', count(*)::int,
         coalesce((array_agg(t.fact ORDER BY t.fact))[1:3], '{}')
    FROM (SELECT format('product %s is only on %s', s.product_name, min(s.order_no)) AS fact
            FROM staging.flat_sales AS s
           WHERE s.org_id = $1 AND s.product_name NOT LIKE '%,%'
           GROUP BY s.product_name
          HAVING count(DISTINCT s.order_no) = 1
          UNION ALL
          SELECT format('customer %s has only order %s', s.customer_name, min(s.order_no))
            FROM staging.flat_sales AS s
           WHERE s.org_id = $1
           GROUP BY s.customer_name
          HAVING count(DISTINCT s.order_no) = 1) AS t`;

export type AnomalyRow = { kind: AnomalyKind; count: number; examples: string[] };
