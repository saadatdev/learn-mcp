// The fixed SQL behind sales reports (step 13; step 14 adds periods and tasks). As everywhere in the server,
// $1 is always the caller's company (forTenant binds it from the verified
// token or the run's tenant envelope), every table is filtered by
// org_id = $1, and row-level security checks the same company again.

/** Record a new run (start_sales_report), before its Workflow instance exists. $2 report, $3 user, $4 year. */
export const INSERT_REPORT_SQL = `
      INSERT INTO reports (org_id, report_id, started_by, year)
      VALUES ($1, $2::uuid, $3, $4)`;

/** Lock one run for the rest of the transaction, so two copies of a step take turns. $2 report. */
export const LOCK_REPORT_SQL = `
      SELECT r.started_by, r.stage, r.year
        FROM reports AS r
       WHERE r.org_id = $1 AND r.report_id = $2::uuid
         FOR UPDATE`;

/** Move a run to a new stage (only from a stage that isn't final). $2 report, $3 stage, $4 reason. */
export const SET_STAGE_SQL = `
      UPDATE reports AS r
         SET stage = $3, reason = $4, updated_at = now(),
             finished_at = CASE WHEN $3 IN ('published', 'refused', 'expired', 'cancelled', 'failed') THEN now() END
       WHERE r.org_id = $1 AND r.report_id = $2::uuid
         AND r.stage NOT IN ('published', 'refused', 'expired', 'cancelled', 'failed')`;

/** A page has been read: progress for get_report_status. Idempotent: the same page sets the same numbers. $2 report, $3 pages, $4 orders. */
export const UPDATE_PROGRESS_SQL = `
      UPDATE reports AS r
         SET stage = 'reading', pages_read = $3, orders_read = $4, updated_at = now()
       WHERE r.org_id = $1 AND r.report_id = $2::uuid AND r.stage IN ('starting', 'reading')`;

/**
 * One page of the year's orders, oldest first, after the cursor (keyset paging,
 * so a page never skips or repeats an order). $2 first day of the year,
 * $3 first day of the next year, $4/$5 the cursor (last date and order ID read,
 * NULL for the first page), $6 page size.
 */
export const PAGE_ORDERS_SQL = `
      SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, o.customer_id
        FROM orders AS o
       WHERE o.org_id = $1
         AND o.order_date >= $2::date AND o.order_date < $3::date
         AND ($4::date IS NULL OR (o.order_date, o.order_id) > ($4::date, $5::int))
       ORDER BY o.order_date, o.order_id
       LIMIT $6`;

/** The lines of those orders, with revenue at the price of the day (order_items.unit_price, the copy on purpose). $2 order IDs. */
export const PAGE_LINES_SQL = `
      SELECT i.order_id, i.product_id, i.quantity, (i.quantity * i.unit_price)::float8 AS revenue
        FROM order_items AS i
       WHERE i.org_id = $1 AND i.order_id = ANY($2::int[])`;

/** Names for the top products in the finished report. $2 product IDs. */
export const PRODUCT_NAMES_SQL = `
      SELECT p.product_id, p.name
        FROM products AS p
       WHERE p.org_id = $1 AND p.product_id = ANY($2::int[])`;

/** Names and cities for the top customers (no emails: the report doesn't need them). $2 customer IDs. */
export const CUSTOMER_NAMES_SQL = `
      SELECT cu.customer_id, cu.name, cu.city
        FROM customers AS cu
       WHERE cu.org_id = $1 AND cu.customer_id = ANY($2::int[])`;

/**
 * Save the finished report and wait for approval. Only from 'reading': if the
 * row is already awaiting approval (the step committed, then was retried) the
 * row is left as it is, and a cancelled run is never brought back.
 * $2 report, $3 summary, $4 pages, $5 orders.
 */
export const SAVE_REPORT_SQL = `
      UPDATE reports AS r
         SET summary = $3::jsonb, stage = 'awaiting_approval', pages_read = $4, orders_read = $5, updated_at = now()
       WHERE r.org_id = $1 AND r.report_id = $2::uuid AND r.stage IN ('starting', 'reading')`;

/** Publish an approved report (only one that is still awaiting approval). $2 report, $3 approver. */
export const PUBLISH_REPORT_SQL = `
      UPDATE reports AS r
         SET stage = 'published', approved_by = $3, reason = NULL, updated_at = now(), finished_at = now()
       WHERE r.org_id = $1 AND r.report_id = $2::uuid AND r.stage = 'awaiting_approval'`;

/** The columns a report row is read with (ReportRow in runs.ts). Step 14 adds the task flag, the period and updated_at. */
const REPORT_COLUMNS = `
      SELECT r.report_id, r.started_by, r.year, r.stage, r.pages_read, r.orders_read, r.summary,
             r.approved_by, r.reason, r.task,
             to_char(r.period_start, 'YYYY-MM') AS period_from,
             to_char(r.period_end - interval '1 month', 'YYYY-MM') AS period_to,
             to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
             to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
             to_char(r.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at
        FROM reports AS r`;

/**
 * The run the caller asked about, or their newest: their own runs, or any run
 * in the company for an admin ($4 = true). $2 report ID or NULL, $3 user.
 * A run of another company never matches (org_id = $1 and row-level security),
 * and nor does another member's run for a caller who isn't an admin.
 */
export const REPORT_FOR_CALLER_SQL = `${REPORT_COLUMNS}
       WHERE r.org_id = $1
         AND ($2::uuid IS NULL OR r.report_id = $2::uuid)
         AND (r.started_by = $3 OR $4::boolean)
       ORDER BY r.created_at DESC
       LIMIT 1`;

// ---------------------------------------------------------------- step 14: tasks

/**
 * Record a new run over a period, as an MCP task or not (generate_sales_report).
 * $2 report, $3 user, $4 year (the period's first year), $5/$6 the period
 * (first day, and first day after the last month), $7 task. Returns the times
 * the task handle reports, read from the row so tasks/get agrees with them.
 */
export const INSERT_PERIOD_REPORT_SQL = `
      INSERT INTO reports (org_id, report_id, started_by, year, period_start, period_end, task)
      VALUES ($1, $2::uuid, $3, $4, $5::date, $6::date, $7)
      RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

/**
 * One TASK run by its exact ID, for tasks/get, tasks/update and tasks/cancel:
 * only rows started as tasks (task = true), only in the caller's company
 * (org_id = $1 and row-level security), and only the caller's own unless
 * $4 is true (an admin reading or cancelling; tasks/update always passes false,
 * because only the person who was asked may answer). $2 task ID, $3 user.
 */
export const TASK_FOR_CALLER_SQL = `${REPORT_COLUMNS}
       WHERE r.org_id = $1
         AND r.report_id = $2::uuid
         AND r.task
         AND (r.started_by = $3 OR $4::boolean)`;
