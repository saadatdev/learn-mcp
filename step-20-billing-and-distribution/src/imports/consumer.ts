import { planInTransaction } from "../billing/plans";
import { type TenantQuery, type TenantRoute, forTenant } from "../db/client";
import { SERVICE } from "../security/service-identity";
import { FIND_PRODUCTS_SQL, LOCK_ORDER_NUMBERS_SQL, NEXT_ORDER_NO_SQL } from "../sales/create-order";
import { companyRoute } from "../tenant/context";
import { type TenantEnvelope, tenantFromEnvelope } from "../tenant/keys";
import { loggableError } from "../tools/errors";
import { IMPORTERS, type ImportMessage, MAX_DELIVERIES, importDlq, importMessageSchema, importQueue } from "./messages";
import { checkRow, orderNumber, orderNumberValue } from "./rows";
import {
  DONE_ROWS_SQL,
  FIND_CUSTOMERS_SQL,
  INSERT_IMPORTED_LINES_SQL,
  INSERT_IMPORTED_ORDERS_SQL,
  INSERT_IMPORT_ROWS_SQL,
  LOCK_IMPORT_SQL,
  REFUSE_IMPORT_SQL,
  UPDATE_PROGRESS_SQL,
} from "./sql";
import { inQueueMessageSpan } from "../observability/background";
import { log } from "../observability/log";
import { recordCaughtError } from "../observability/trace";

// The queue consumers (step 12). The Worker's queue() handler sends every
// batch here; the queue's name says which consumer it is for.
//
// learn-mcp-step-20-order-imports: one message is one batch of up to 50 CSV
// rows. For each message, in this order:
//
//   1. Read the message. A malformed one is acknowledged and logged: no retry
//      can fix it, and nothing is written.
//   2. Re-check the user in the envelope against D1 NOW: still a member of the
//      company, still an admin? The role from when the import started is never
//      trusted, because the user may have been removed or demoted since.
//   3. In ONE transaction for the envelope's company (row-level security on):
//      lock the import; it must belong to this company AND have been started
//      by this user, or the message is ignored (a message can't write into an
//      import, or a company, that isn't its own). If the user lost the right
//      to import, mark the import refused with the reason and stop. Otherwise
//      skip rows that already have an outcome, check the rest, write one order
//      per valid row and one outcome per row, and move the import on.
//   4. Acknowledge. If anything THREW (the database or D1 unreachable, a
//      timeout), the transaction rolled back and the message is retried with a
//      growing delay; after MAX_DELIVERIES attempts it goes to the DLQ.
//
// Which errors retry, and which don't:
//   * retried: failures of the platform, not of the data: a dropped
//     connection, a statement timeout, D1 or Hyperdrive unavailable. The same
//     message may well succeed in a few seconds, and the transaction rolled
//     back, so a retry starts clean.
//   * not retried: everything about the data. A bad row (unknown product, bad
//     quantity, bad date) is recorded as failed with its reason, and the
//     message is acknowledged: retrying it would fail the same way forever. A
//     malformed message, a message whose import isn't its company's, or an
//     import already finished, refused or failed is acknowledged too.
//
// learn-mcp-step-20-order-imports-dlq: messages that failed MAX_DELIVERIES
// times. The same checks run (envelope, ownership, the user's right), then
// each of the batch's rows that has no outcome yet is recorded as failed with
// a reason, so the import still finishes and the user sees which rows to redo.
//
// Delivery is at least once, so every write here is safe to repeat: the lock
// on the import makes copies of one message take turns, rows with an outcome
// are skipped, and the unique key (org_id, import_id, import_row) on orders
// means one CSV row can never become two orders.

/** What happened to one message, for the logs and the tests. */
export type MessageOutcome =
  | { kind: "bad_message" }
  | { kind: "no_company" }
  | { kind: "not_found" }
  | { kind: "already_stopped"; status: string }
  | { kind: "refused"; reason: string }
  | { kind: "processed"; imported: number; failed: number; skipped: number; status: string };

/** Seconds to wait before the next attempt: 5, 10, 20, at most 60. */
export function retryDelay(attempts: number): number {
  return Math.min(60, 5 * 2 ** Math.max(0, attempts - 1));
}

/** The reason recorded on an import whose user lost the right to import, or null if they still have it. */
async function refusalFor(envelope: TenantEnvelope, batch: number): Promise<{ route: TenantRoute | null; refusal: string | null }> {
  // Step 7's helper: reads the membership and role from D1 again, right now.
  const tenant = await tenantFromEnvelope(envelope);
  if (tenant && IMPORTERS.includes(tenant.role)) return { route: tenant, refusal: null };
  const why = tenant
    ? "is no longer an admin of the company (only admins may import orders)"
    : "is no longer a member of the company";
  return {
    // The company's database, with no user: only to record the refusal.
    route: tenant ?? (await companyRoute(envelope.orgId)),
    refusal:
      `Refused from batch ${batch}: the user who started this import ${why}, so the remaining rows were not imported. ` +
      "Orders imported before that stay. A current admin can import the remaining rows.",
  };
}

type ImportWork = (query: TenantQuery, message: ImportMessage, status: string) => Promise<MessageOutcome>;

/**
 * Steps 1 to 3 above, shared by both consumers: read the message, re-check the
 * user, then, in one transaction for the envelope's company, lock the import
 * and check it is this company's and this user's before `work` writes anything.
 */
async function withImport(body: unknown, work: ImportWork): Promise<MessageOutcome> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) return { kind: "bad_message" };
  const message = parsed.data;
  const { envelope } = message;

  const { route, refusal } = await refusalFor(envelope, message.batch);
  if (!route) return { kind: "no_company" };

  return forTenant(
    { ...route, requestId: envelope.requestId },
    async (query) => {
      const [current] = await query<{ started_by: string; status: string }>(LOCK_IMPORT_SQL, [message.importId]);
      // Not this company's import (row-level security and org_id = $1 hide it),
      // or not this user's: write nothing, not even a refusal.
      if (!current || current.started_by !== envelope.userId) return { kind: "not_found" };
      if (current.status !== "queued" && current.status !== "running") return { kind: "already_stopped", status: current.status };
      if (refusal) {
        await query(REFUSE_IMPORT_SQL, [message.importId, refusal]);
        return { kind: "refused", reason: refusal };
      }
      // Step 20: the plan, read from Neon in this same transaction (never the
      // cache). A company whose plan no longer includes bulk imports (it was
      // downgraded or cancelled after the import started) stops here.
      const { plan } = await planInTransaction(query);
      if (!plan.bulkImports) {
        const reason = `The company's plan (${plan.name}) no longer includes bulk imports, so the import was stopped at batch ${message.batch}. Rows already imported stay.`;
        await query(REFUSE_IMPORT_SQL, [message.importId, reason]);
        return { kind: "refused", reason };
      }
      return work(query, message, current.status);
    },
    { write: true },
  );
}

/** The rows of this message that have no outcome yet (a redelivered message skips the rest). */
async function pendingRows(query: TenantQuery, message: ImportMessage) {
  const done = await query<{ row_no: number }>(DONE_ROWS_SQL, [message.importId, message.rows.map((r) => r.row)]);
  const seen = new Set(done.map((r) => r.row_no));
  return { pending: message.rows.filter((r) => !seen.has(r.row)), skipped: seen.size };
}

type Outcome = { row: number; outcome: "imported" | "failed"; orderNo: string | null; reason: string | null };

async function recordOutcomes(query: TenantQuery, importId: string, outcomes: Outcome[]): Promise<string> {
  if (outcomes.length) {
    await query(INSERT_IMPORT_ROWS_SQL, [
      importId,
      outcomes.map((o) => o.row),
      outcomes.map((o) => o.outcome),
      outcomes.map((o) => o.orderNo),
      outcomes.map((o) => o.reason),
    ]);
  }
  const [progress] = await query<{ status: string }>(UPDATE_PROGRESS_SQL, [importId]);
  return progress?.status ?? "running";
}

/** The main consumer's work for one batch: check the rows, write the valid ones as orders, record every outcome. */
export function importBatch(now = new Date()): ImportWork {
  return async (query, message) => {
    const { pending, skipped } = await pendingRows(query, message);
    const outcomes: Outcome[] = [];
    const valid: Array<{ row: number; customerId: number; productId: number; quantity: number; orderDate: string }> = [];

    const withValues = pending.flatMap((r) => ("values" in r ? [r] : []));
    if (withValues.length) {
      // Look up the batch's customers and products once, in this company only.
      const emails = [...new Set(withValues.map((r) => r.values.customer_email.toLowerCase()))];
      const names = [...new Set(withValues.map((r) => r.values.product))];
      const customers = await query<{ customer_id: number; email: string }>(FIND_CUSTOMERS_SQL, [emails]);
      const products = await query<{ product_id: number; name: string }>(FIND_PRODUCTS_SQL, [names]);
      const lookups = {
        customers: new Map(customers.map((c) => [c.email, c.customer_id])),
        products: new Map(products.map((p) => [p.name, p.product_id])),
      };
      for (const r of withValues) {
        const check = checkRow(r.values, lookups, now);
        if (check.ok) valid.push({ row: r.row, ...check.order });
        else outcomes.push({ row: r.row, outcome: "failed", orderNo: null, reason: check.reason });
      }
    }
    for (const r of pending) if ("problem" in r) outcomes.push({ row: r.row, outcome: "failed", orderNo: null, reason: r.problem });

    if (valid.length) {
      // The same per-company lock as create_order, so imported and hand-made
      // orders never pick the same INV number.
      await query(LOCK_ORDER_NUMBERS_SQL);
      const [{ order_no: next }] = (await query<{ order_no: string }>(NEXT_ORDER_NO_SQL)) as [{ order_no: string }];
      const first = orderNumberValue(next);
      const numbers = valid.map((_, i) => orderNumber(first + i));
      const orders = await query<{ order_id: number; import_row: number }>(INSERT_IMPORTED_ORDERS_SQL, [
        message.importId,
        numbers,
        valid.map((v) => v.customerId),
        valid.map((v) => v.orderDate),
        valid.map((v) => v.row),
      ]);
      const orderId = new Map(orders.map((o) => [o.import_row, o.order_id]));
      const lines = await query(INSERT_IMPORTED_LINES_SQL, [valid.map((v) => orderId.get(v.row)), valid.map((v) => v.productId), valid.map((v) => v.quantity)]);
      // Every order must have its line; if not, throwing rolls the whole batch back.
      if (orders.length !== valid.length || lines.length !== valid.length) throw new Error("an import batch wrote fewer orders or lines than it checked");
      valid.forEach((v, i) => outcomes.push({ row: v.row, outcome: "imported", orderNo: numbers[i]!, reason: null }));
    }

    outcomes.sort((a, b) => a.row - b.row);
    const status = await recordOutcomes(query, message.importId, outcomes);
    const imported = outcomes.filter((o) => o.outcome === "imported").length;
    return { kind: "processed", imported, failed: outcomes.length - imported, skipped, status };
  };
}

/** The reason recorded for each row of a message that went to the dead-letter queue. */
export const DEAD_LETTER_REASON =
  `Not processed: this row's batch failed ${MAX_DELIVERIES} times on the server (a database or network error, not a ` +
  "problem with the row), so nothing was imported from it. Import this row again.";

/** The DLQ consumer's work for one batch: every row still without an outcome is recorded as failed. */
const failBatch: ImportWork = async (query, message) => {
  const { pending, skipped } = await pendingRows(query, message);
  const outcomes: Outcome[] = pending.map((r) => ({ row: r.row, outcome: "failed", orderNo: null, reason: DEAD_LETTER_REASON }));
  const status = await recordOutcomes(query, message.importId, outcomes);
  return { kind: "processed", imported: 0, failed: outcomes.length, skipped, status };
};

/** One message from the main queue. Exported for the tests. */
export function processImportMessage(body: unknown, now = new Date()): Promise<MessageOutcome> {
  return withImport(body, importBatch(now));
}

/** One message from the dead-letter queue. Exported for the tests. */
export function processDeadLetter(body: unknown): Promise<MessageOutcome> {
  return withImport(body, failBatch);
}

/** A short, safe description of a message for the logs: whose and which, never the rows. */
function describe(body: unknown): Record<string, unknown> {
  const parsed = importMessageSchema.safeParse(body);
  return parsed.success
    ? { org: parsed.data.envelope.orgId, requestId: parsed.data.envelope.requestId, importId: parsed.data.importId, batch: parsed.data.batch }
    : { malformed: true };
}

/** The Worker's queue() handler: both queues' batches arrive here. */
export async function handleQueue(batch: MessageBatch<unknown>): Promise<void> {
  if (batch.queue !== importQueue() && batch.queue !== importDlq()) {
    // A queue this Worker doesn't know (step 18: including another environment's):
    // leave every message for a later, fixed deploy, and touch no data.
    log.error({ event: "unknown_queue", queue: batch.queue });
    batch.retryAll({ delaySeconds: 60 });
    return;
  }
  const deadLetter = batch.queue === importDlq();
  // One message at a time: each is its own transaction, and batches of one
  // import wait for each other on the import's lock anyway.
  for (const message of batch.messages) {
    // Step 17: one span per message, linked to the tool call that queued it.
    await inQueueMessageSpan(batch.queue, message, async () => {
      try {
        const outcome = deadLetter ? await processDeadLetter(message.body) : await processImportMessage(message.body);
        log.info({ event: deadLetter ? "import_dead_letter" : "import_batch", ...(deadLetter && { actor: SERVICE.deadLetter }), ...describe(message.body), attempt: message.attempts, ...outcome });
        message.ack();
        return outcome.kind;
      } catch (error) {
        // Rolled back: nothing of this message was written. Try again later.
        const delaySeconds = retryDelay(message.attempts);
        log.error({ event: "import_batch_retry", queue: batch.queue, ...describe(message.body), attempt: message.attempts, delaySeconds, error: loggableError(error) });
        recordCaughtError(error, { "stockroom.retry_delay_s": delaySeconds });
        message.retry({ delaySeconds });
        return "retry";
      }
    });
  }
}
