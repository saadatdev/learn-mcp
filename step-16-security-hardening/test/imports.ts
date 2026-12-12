import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import worker from "../src/index";
import { IMPORT_BATCH_SIZE, readImportCsv } from "../src/imports/csv";
import { IMPORT_QUEUE, type ImportMessage, buildMessages } from "../src/imports/messages";
import { recordImport } from "../src/imports/start";
import type { TenantRoute } from "../src/db/client";
import type { TenantContext } from "../src/tenant/context";
import { envelopeFor } from "../src/tenant/keys";
import { importStatus } from "../src/tools/get-import-status";
import { readAsOwner } from "./owner-db";

// Helpers for the step 12 import tests. They record an import and build its
// queue messages WITHOUT sending them, then hand the messages to the Worker's
// queue() handler themselves, so a test decides exactly when each batch runs,
// in which order, how often, and what changes in between (a removal, a
// demotion). Miniflare's own consumer never sees these messages.

export const HEADER = "order_date,customer_email,product,quantity";

/** A user acting in one company, as the tests use them. */
export type Importer = TenantRoute & { userId: string; token: string };

/** The tenant context a request by `user` would have (role as given; the consumer re-reads it anyway). */
export function contextOf(user: Importer, role: TenantContext["role"] = "admin"): TenantContext {
  return { orgId: user.orgId, userId: user.userId, role, tier: user.tier, database: user.database, clientId: "test", requestId: `test-${crypto.randomUUID()}` };
}

/** Record an import of these CSV lines (header added) for `user`, and return its unsent messages. */
export async function prepareImport(user: Importer, lines: string[], label: string | null = null): Promise<{ importId: string; messages: ImportMessage[] }> {
  const read = readImportCsv([HEADER, ...lines].join("\n"));
  if (!read.ok) throw new Error(read.message);
  const tenant = contextOf(user);
  const importId = await recordImport(tenant, read.rows, label, Math.ceil(read.rows.length / IMPORT_BATCH_SIZE));
  return { importId, messages: buildMessages(envelopeFor(tenant), importId, read.rows) };
}

let nextId = 0;

/** Deliver these message bodies to the Worker's queue() handler as one batch, and report what it acked or retried. */
export async function deliver(bodies: unknown[], { queue = IMPORT_QUEUE, attempts = 1 }: { queue?: string; attempts?: number } = {}) {
  const ids = bodies.map(() => `msg-${++nextId}`);
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: ids[i]!, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<unknown>);
  return { ids, result: await getQueueResult(batch, ctx) };
}

/** The import's orders as the owner sees them (row-level security bypassed), in CSV row order. */
export function importedOrders(orgId: string, importId: string) {
  return readAsOwner(orgId, (q) =>
    q<{ order_no: string; import_row: number; email: string; product: string; quantity: number; unit_price: number; list_price: number; order_date: string }>(
      `SELECT o.order_no, o.import_row, cu.email, p.name AS product, oi.quantity, oi.unit_price::float8 AS unit_price,
              p.list_price::float8 AS list_price, to_char(o.order_date, 'YYYY-MM-DD') AS order_date
         FROM orders AS o
         JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = o.customer_id
         JOIN order_items AS oi ON oi.org_id = $1 AND oi.order_id = o.order_id
         JOIN products AS p ON p.org_id = $1 AND p.product_id = oi.product_id
        WHERE o.org_id = $1 AND o.import_id = $2::uuid
        ORDER BY o.import_row`,
      [importId],
    ),
  );
}

/** All of a company's orders, counted as the owner. */
export const orderCount = (orgId: string) =>
  readAsOwner(orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM orders AS o WHERE o.org_id = $1"))[0]!.n);

/** get_import_status's answer for `user`'s import. */
export async function statusOf(user: Importer, importId?: string) {
  const status = await importStatus(contextOf(user), importId);
  if (!status) throw new Error(`No import ${importId ?? "(newest)"} for this user`);
  return status;
}

/** Valid CSV lines, cycling through the company's customers and products. */
export function validLines(count: number, customers: string[], products: string[], date = "2026-12-01"): string[] {
  return Array.from({ length: count }, (_, i) => `${date},${customers[i % customers.length]},"${products[i % products.length]}",${(i % 9) + 1}`);
}
