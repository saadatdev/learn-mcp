// The fixed SQL behind create_order. As everywhere in src/sales/, $1 is the
// caller's company (bound by forTenant from the token) and every table a
// query reads is filtered by "<alias>.org_id = $1" (test/sales-sql.test.ts).
// All of it runs in ONE forTenant(..., { write: true }) transaction, so either
// the order and all its lines are saved, or nothing is.

/** The customer, by email (unique within a company). $2 = email, lower-cased. */
export const FIND_CUSTOMER_SQL = `
  SELECT cu.customer_id, cu.name, cu.city
    FROM customers AS cu
   WHERE cu.org_id = $1 AND cu.email = $2`;

/** The products named on the order, by their exact catalog name. $2 = names. */
export const FIND_PRODUCTS_SQL = `
  SELECT p.product_id, p.name
    FROM products AS p
   WHERE p.org_id = $1 AND p.name = ANY($2::text[])`;

/**
 * Two create_order calls for the same company at the same moment must not
 * pick the same INV number. This lock is held until the transaction ends
 * (COMMIT or ROLLBACK), so the second call waits for the first one's number.
 * It is per company, so one company's orders never wait for another's.
 */
export const LOCK_ORDER_NUMBERS_SQL = `SELECT pg_advisory_xact_lock(hashtext('order_no:' || $1::text))`;

/**
 * The next INV-NNNN for this company: one more than its highest, at least
 * INV-1001. Padded to at least four digits but never cut (lpad alone would
 * turn 10000 into "1000"), so INV-9999 is followed by INV-10000.
 */
export const NEXT_ORDER_NO_SQL = `
  SELECT 'INV-' || lpad(n::text, greatest(4, length(n::text)), '0') AS order_no
    FROM (SELECT coalesce(max(substring(o.order_no FROM '^INV-([0-9]{1,15})$')::bigint), 1000) + 1 AS n
            FROM orders AS o
           WHERE o.org_id = $1) AS next_number`;

/**
 * The order header. order_id comes from the column's identity default: the
 * connector role needs no right on the sequence behind it (Postgres checks
 * the INSERT right on the table only), so it has none.
 * $2 order_no, $3 customer_id, $4 order_date, $5 draft_id (step 11: the
 * draft it came from, or NULL for create_order and the form).
 */
export const INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_no, customer_id, order_date, draft_id)
  VALUES ($1, $2, $3, $4::date, $5::uuid)
  RETURNING order_id`;

/**
 * Step 11: the order already saved from this draft, if any (migration 0011).
 * Run after LOCK_ORDER_NUMBERS_SQL, so two submits of one draft at the same
 * moment take turns and the second one finds the first one's order.
 * $2 = draft_id.
 */
export const ORDER_FOR_DRAFT_SQL = `
  SELECT o.order_no
    FROM orders AS o
   WHERE o.org_id = $1 AND o.draft_id = $2::uuid`;

/**
 * The lines, each priced at the product's list price right now: the copy on
 * purpose from step 5. order_items.unit_price keeps the price of the day of
 * the sale, so a later price change never rewrites this order. The price is
 * read from products inside this same transaction, never taken from the model.
 * $2 order_id, $3 product IDs, $4 quantities (same order).
 */
export const INSERT_LINES_SQL = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2, p.product_id, l.quantity, p.list_price
    FROM unnest($3::int[], $4::int[]) AS l(product_id, quantity)
    JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
  RETURNING product_id, quantity, unit_price::float8 AS unit_price`;
