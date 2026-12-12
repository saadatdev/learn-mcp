// The fixed SQL behind bulk imports (step 12). As everywhere in the server,
// $1 is the company, bound by forTenant() from the verified token or the
// re-checked envelope, and every table a query reads is filtered by
// "<alias>.org_id = $1" (test/sales-sql.test.ts). Row-level security applies
// on top, so a query that forgot the filter would still see one company only.

/** bulk_import_orders: record a new import. $2 import_id, $3 started_by, $4 label, $5 total_rows, $6 total_batches. */
export const INSERT_IMPORT_SQL = `
  INSERT INTO imports (org_id, import_id, started_by, label, total_rows, total_batches)
  VALUES ($1, $2::uuid, $3, $4, $5, $6)`;

/** bulk_import_orders: the batches couldn't all be queued, so stop the import with a reason. $2 import_id, $3 reason. */
export const FAIL_IMPORT_SQL = `
  UPDATE imports AS i
     SET status = 'failed', reason = $3, updated_at = now(), finished_at = now()
   WHERE i.org_id = $1 AND i.import_id = $2::uuid AND i.status IN ('queued', 'running')`;

/**
 * The consumer: the import a message belongs to, locked until the batch's
 * transaction ends. The lock makes two batches of one import (or two copies of
 * one message) take turns, so each sees what the other wrote. $2 import_id.
 */
export const LOCK_IMPORT_SQL = `
  SELECT i.started_by, i.status, i.total_rows
    FROM imports AS i
   WHERE i.org_id = $1 AND i.import_id = $2::uuid
     FOR UPDATE`;

/** The consumer: stop the import because its user lost the right to import. $2 import_id, $3 reason. */
export const REFUSE_IMPORT_SQL = `
  UPDATE imports AS i
     SET status = 'refused', reason = $3, updated_at = now(), finished_at = now()
   WHERE i.org_id = $1 AND i.import_id = $2::uuid AND i.status IN ('queued', 'running')`;

/** Which of these rows already have an outcome (a redelivered message skips them). $2 import_id, $3 row numbers. */
export const DONE_ROWS_SQL = `
  SELECT ir.row_no
    FROM import_rows AS ir
   WHERE ir.org_id = $1 AND ir.import_id = $2::uuid AND ir.row_no = ANY($3::int[])`;

/** The customers named in a batch, by email. $2 emails (lower-cased). */
export const FIND_CUSTOMERS_SQL = `
  SELECT cu.customer_id, cu.email
    FROM customers AS cu
   WHERE cu.org_id = $1 AND cu.email = ANY($2::text[])`;

/**
 * One order per valid row, each remembering its import and CSV row. The
 * unique index on (org_id, import_id, import_row) means a row can never get
 * two orders, even if this ran twice. $2 import_id, then one array per column.
 */
export const INSERT_IMPORTED_ORDERS_SQL = `
  INSERT INTO orders (org_id, order_no, customer_id, order_date, import_id, import_row)
  SELECT $1, u.order_no, u.customer_id, u.order_date, $2::uuid, u.row_no
    FROM unnest($3::text[], $4::int[], $5::date[], $6::int[]) AS u(order_no, customer_id, order_date, row_no)
  RETURNING order_id, import_row`;

/**
 * Each order's one line, priced at the product's catalog price right now, as
 * create_order does: the CSV never sets a price. $2 order IDs, $3 product IDs,
 * $4 quantities (same order).
 */
export const INSERT_IMPORTED_LINES_SQL = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, u.order_id, p.product_id, u.quantity, p.list_price
    FROM unnest($2::int[], $3::int[], $4::int[]) AS u(order_id, product_id, quantity)
    JOIN products AS p ON p.org_id = $1 AND p.product_id = u.product_id
  RETURNING order_id`;

/** Every processed row's outcome. $2 import_id, then row numbers, outcomes, order numbers, reasons. */
export const INSERT_IMPORT_ROWS_SQL = `
  INSERT INTO import_rows (org_id, import_id, row_no, outcome, order_no, reason)
  SELECT $1, $2::uuid, u.row_no, u.outcome, u.order_no, u.reason
    FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) AS u(row_no, outcome, order_no, reason)`;

/**
 * Move the import on: finished once every row has an outcome, running before
 * that. Only an import still in progress changes, so a refused or failed one
 * stays as it is. $2 import_id.
 */
export const UPDATE_PROGRESS_SQL = `
  UPDATE imports AS i
     SET status = CASE WHEN done.n >= i.total_rows THEN 'finished' ELSE 'running' END,
         updated_at = now(),
         finished_at = CASE WHEN done.n >= i.total_rows THEN now() END
    FROM (SELECT count(*)::int AS n
            FROM import_rows AS ir
           WHERE ir.org_id = $1 AND ir.import_id = $2::uuid) AS done
   WHERE i.org_id = $1 AND i.import_id = $2::uuid AND i.status IN ('queued', 'running')
  RETURNING i.status`;

/**
 * get_import_status: one of the CALLER's imports, the newest if no ID is
 * given. started_by = $2 keeps another user's imports out, even in the same
 * company. $2 user ID, $3 import_id or NULL.
 */
export const IMPORT_FOR_USER_SQL = `
  SELECT i.import_id::text AS import_id, i.label, i.status, i.total_rows, i.total_batches, i.reason,
         to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         to_char(i.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at
    FROM imports AS i
   WHERE i.org_id = $1 AND i.started_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
   ORDER BY i.created_at DESC
   LIMIT 1`;

/** get_import_status: rows imported and failed so far. $2 import_id. */
export const IMPORT_COUNTS_SQL = `
  SELECT count(*) FILTER (WHERE ir.outcome = 'imported')::int AS imported,
         count(*) FILTER (WHERE ir.outcome = 'failed')::int AS failed
    FROM import_rows AS ir
   WHERE ir.org_id = $1 AND ir.import_id = $2::uuid`;

/** get_import_status: the first failed rows, with their reasons. $2 import_id, $3 how many. */
export const IMPORT_FAILURES_SQL = `
  SELECT ir.row_no, ir.reason
    FROM import_rows AS ir
   WHERE ir.org_id = $1 AND ir.import_id = $2::uuid AND ir.outcome = 'failed'
   ORDER BY ir.row_no
   LIMIT $3`;

/**
 * get_import_status: failed rows counted by kind. A reason is written as
 * "<kind>: <detail>" (src/imports/rows.ts), so the part before the first
 * colon groups them. $2 import_id.
 */
export const IMPORT_FAILURE_KINDS_SQL = `
  SELECT split_part(ir.reason, ':', 1) AS kind, count(*)::int AS rows
    FROM import_rows AS ir
   WHERE ir.org_id = $1 AND ir.import_id = $2::uuid AND ir.outcome = 'failed'
   GROUP BY 1
   ORDER BY 2 DESC, 1`;
