import { z } from "zod";

// The fixed SQL behind list_orders. As everywhere in src/sales/:
//   * $1 is always the caller's company, bound by forTenant from the token;
//   * every table a query reads is filtered by its own "<alias>.org_id = $1"
//     (test/sales-sql.test.ts checks it), on top of row-level security;
//   * filters are bound parameters that may be NULL, so the SQL text never
//     changes with the input: nothing the model sends is ever pasted into SQL.
//
// Parameters shared by both queries:
//   $2 from date, $3 to date (inclusive, NULL = open)
//   $4 customer name pattern, $5 product name pattern (ILIKE, NULL = any)

const ORDER_FILTERS = `
       o.org_id = $1 AND cu.org_id = $1
   AND ($2::date IS NULL OR o.order_date >= $2::date)
   AND ($3::date IS NULL OR o.order_date <= $3::date)
   AND ($4::text IS NULL OR cu.name ILIKE $4::text)
   AND ($5::text IS NULL OR EXISTS (
         SELECT 1
           FROM order_items AS fi
           JOIN products AS fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
          WHERE fi.org_id = $1 AND fp.org_id = $1 AND fi.order_id = o.order_id AND fp.name ILIKE $5::text))`;

/**
 * One page of orders, newest first, with each order's line count and total.
 * Keyset paging: $6 and $7 are the (order_date, order_id) of the last order on
 * the previous page (NULL for the first page), so each page starts right after
 * it, however many orders came before. $8 is the page size plus one: the extra
 * row only tells us whether there is a next page.
 */
export const ORDER_PAGE_SQL = `
  WITH page AS (
    SELECT o.order_id, o.order_no, o.order_date, cu.name AS customer, cu.city
      FROM orders AS o
      JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE ${ORDER_FILTERS}
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8
  )
  SELECT p.order_id, p.order_no, p.order_date::text AS order_date, p.customer, p.city,
         count(i.order_id)::int AS lines,
         coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS total
    FROM page AS p
    LEFT JOIN order_items AS i ON i.org_id = $1 AND i.order_id = p.order_id
   GROUP BY p.order_id, p.order_no, p.order_date, p.customer, p.city
   ORDER BY p.order_date DESC, p.order_id DESC`;

/** How many orders match the filters on all pages together, and their revenue. */
export const ORDER_TOTALS_SQL = `
  SELECT count(*)::int AS orders, coalesce(sum(t.total), 0)::float8 AS revenue
    FROM (SELECT o.order_id,
                 (SELECT sum(i.quantity * i.unit_price) FROM order_items AS i
                   WHERE i.org_id = $1 AND i.order_id = o.order_id) AS total
            FROM orders AS o
            JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           WHERE ${ORDER_FILTERS}) AS t`;

export type OrderFilters = { from?: string; to?: string; customer?: string; product?: string };

export type OrderRow = {
  order_id: number;
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
};

/** "part of a name" → an ILIKE pattern that matches it literally, anywhere in the name. */
export function containsPattern(text: string | undefined): string | null {
  if (text === undefined) return null;
  // Escape LIKE's wildcards (and the escape character), so "50%" means fifty percent.
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The shared parameters $2 to $5, in order. */
export function filterParams(filters: OrderFilters): unknown[] {
  return [filters.from ?? null, filters.to ?? null, containsPattern(filters.customer), containsPattern(filters.product)];
}

// ---------------------------------------------------------------------------
// The cursor: where the next page starts, as an opaque string for the model.
//
// It holds the last order's date and ID, plus a short fingerprint of the
// filters it was made with, so a cursor reused with different filters is
// refused instead of silently skipping orders. It never holds the company:
// that always comes from the token, so a cursor copied from another company's
// conversation would only page through the caller's own orders.

const cursorSchema = z.object({
  d: z.iso.date(),
  id: z.number().int().positive(),
  f: z.string().regex(/^[0-9a-f]{8}$/),
});
export type Cursor = z.infer<typeof cursorSchema>;

/** FNV-1a, 32 bits: a fingerprint of the filters, not a security measure. */
export function filtersFingerprint(filters: OrderFilters): string {
  const text = JSON.stringify([filters.from ?? null, filters.to ?? null, filters.customer ?? null, filters.product ?? null]);
  let hash = 0x811c9dc5;
  for (const char of new TextEncoder().encode(text)) hash = Math.imul(hash ^ char, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

export function encodeCursor(cursor: Cursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The cursor, or null if it isn't one this server made (garbled, edited or truncated). */
export function decodeCursor(text: string): Cursor | null {
  try {
    const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const json = new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
    const parsed = cursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// get_order (step 7): one order by its number, e.g. "INV-0042".
//
// Order numbers are per company (UNIQUE (org_id, order_no)), so two companies
// can both have an INV-0042. "$1" makes the lookup mean "MY INV-0042"; a number
// that only exists in another company finds nothing, with the same wording as
// a number that exists nowhere. $2 is the order number.

export const ORDER_DETAIL_SQL = `
  SELECT o.order_no, o.order_date::text AS order_date, cu.name AS customer, cu.email AS customer_email, cu.city
    FROM orders AS o
    JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
   WHERE o.org_id = $1 AND cu.org_id = $1 AND o.order_no = $2`;

export const ORDER_LINES_SQL = `
  SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
         (i.quantity * i.unit_price)::float8 AS line_total
    FROM orders AS o
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
    JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
   WHERE o.org_id = $1 AND i.org_id = $1 AND p.org_id = $1 AND o.order_no = $2
   ORDER BY p.name`;
