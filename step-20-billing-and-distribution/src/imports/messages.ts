import { z } from "zod";
import { resourceName } from "../environment";
import { type TenantEnvelope, tenantEnvelopeSchema } from "../tenant/keys";
import type { Role } from "../tenant/context";
import { IMPORT_BATCH_SIZE, IMPORT_COLUMNS, type ImportRow, MAX_VALUE_LENGTH } from "./csv";

// What goes on the order-imports queue (step 12), and who may import.

/**
 * The queues, as cloudflare.config.ts declares them for THIS Worker's
 * environment (step 18): <Worker name>-order-imports and its dead-letter
 * queue. The Worker's queue() handler tells them apart by name.
 */
export const importQueue = (): string => resourceName("order-imports");
export const importDlq = (): string => resourceName("order-imports-dlq");

/**
 * Who may import orders: admins only. One import can add up to 1,000 orders at
 * once, which is a bigger decision than create_order's one (open to members).
 * Checked when the import starts AND again before every batch is written, so
 * a demotion or removal stops an import that is already running.
 */
export const IMPORTERS: readonly Role[] = ["admin"];

/** How many times the main queue delivers a message before it goes to the dead-letter queue (cloudflare.config.ts: maxRetries + 1). */
export const MAX_DELIVERIES = 4;

const value = z.string().max(MAX_VALUE_LENGTH);
const valuesSchema = z.strictObject({ order_date: value, customer_email: value, product: value, quantity: value });
// If a column is ever added to the CSV, this line stops compiling until the message schema has it too.
const _sameColumns: Record<(typeof IMPORT_COLUMNS)[number], unknown> = valuesSchema.shape;

const rowSchema = z.union([
  z.strictObject({ row: z.number().int().min(2).max(1_000_000), values: valuesSchema }),
  z.strictObject({ row: z.number().int().min(2).max(1_000_000), problem: z.string().min(1).max(200) }),
]);

/**
 * One queue message: one batch of up to 50 CSV rows of one import.
 *
 * The envelope says whose work it is (company, user, the request that started
 * it). It carries no role: the consumer reads the role again before writing.
 * The rows are the CSV's raw text; the consumer validates them, so a row the
 * producer let through can still fail with a reason.
 */
export const importMessageSchema = z.strictObject({
  v: z.literal(1),
  envelope: tenantEnvelopeSchema,
  importId: z.uuid(),
  batch: z.number().int().min(1).max(100),
  rows: z.array(rowSchema).min(1).max(IMPORT_BATCH_SIZE),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

/** Split an import's rows into queue messages of IMPORT_BATCH_SIZE rows, each in the tenant envelope. */
export function buildMessages(envelope: TenantEnvelope, importId: string, rows: ImportRow[]): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let start = 0; start < rows.length; start += IMPORT_BATCH_SIZE) {
    messages.push({ v: 1, envelope, importId, batch: messages.length + 1, rows: rows.slice(start, start + IMPORT_BATCH_SIZE) });
  }
  return messages;
}
