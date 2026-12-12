import { env } from "cloudflare:workers";
import { type TenantRoute, forTenant } from "../db/client";
import { log } from "../observability/log";
import { inSpan } from "../observability/trace";
import type { TenantContext } from "../tenant/context";
import { envelopeFor } from "../tenant/keys";
import { IMPORT_BATCH_SIZE, type ImportRow } from "./csv";
import { type ImportMessage, buildMessages, importQueue } from "./messages";
import { FAIL_IMPORT_SQL, INSERT_IMPORT_SQL } from "./sql";

// The producer side of an import (step 12): record the import in Neon, then
// put its batches on the queue. The tool returns as soon as this is done; the
// queue consumer (src/imports/consumer.ts) does the slow part.

/**
 * Messages per sendBatch call. A sendBatch takes at most 100 messages and
 * 256 KB in all; 5 messages of 50 rows stays well under the size limit even
 * when every value is long.
 */
const SEND_CHUNK = 5;

export type StartedImport = { ok: true; importId: string; totalRows: number; batches: number } | { ok: false; message: string };

type Starter = TenantRoute & Pick<TenantContext, "userId" | "requestId">;

/** Record a new import for the caller's company and user. Exported so tests can create one without queueing it. */
export async function recordImport(tenant: Starter, rows: ImportRow[], label: string | null, batches: number): Promise<string> {
  const importId = crypto.randomUUID();
  await forTenant(tenant, (query) => query(INSERT_IMPORT_SQL, [importId, tenant.userId, label, rows.length, batches]), { write: true });
  return importId;
}

/** Put an import's messages on the queue, a few at a time. */
export async function sendMessages(messages: ImportMessage[], queue: Queue = env.ORDER_IMPORTS): Promise<void> {
  // Step 17: one span for the whole send. Each message already carries this
  // trace's context in its envelope (envelopeFor), which the consumer links to.
  await inSpan(
    `queue.send ${importQueue()}`,
    { "messaging.system": "cloudflare_queues", "messaging.operation.type": "send", "messaging.destination.name": importQueue(), "messaging.batch.message_count": messages.length },
    async () => {
      for (let start = 0; start < messages.length; start += SEND_CHUNK) {
        // contentType "json": the consumer gets the parsed object back.
        await queue.sendBatch(messages.slice(start, start + SEND_CHUNK).map((body) => ({ body, contentType: "json" as const })));
      }
    },
  );
}

/**
 * Start an import: record it, then queue its batches, each message in the
 * tenant envelope of this request. If queueing fails part-way, the import is
 * marked failed with a reason, so get_import_status never shows it waiting
 * for batches that will never come (and the consumer skips any that did go).
 */
export async function startImport(tenant: Starter, rows: ImportRow[], label: string | null, queue?: Queue): Promise<StartedImport> {
  const importId = await recordImport(tenant, rows, label, Math.ceil(rows.length / IMPORT_BATCH_SIZE));
  const messages = buildMessages(envelopeFor(tenant), importId, rows);
  try {
    await sendMessages(messages, queue);
  } catch (error) {
    log.error({ event: "import_queue_failed", org: tenant.orgId, requestId: tenant.requestId, importId, message: String(error) });
    await forTenant(
      tenant,
      (query) => query(FAIL_IMPORT_SQL, [importId, "The import couldn't be queued (the queue was unavailable). Rows that were queued are skipped; start the import again."]),
      { write: true },
    );
    return { ok: false, message: `The import was recorded (ID ${importId}) but couldn't be queued, so it was stopped and nothing will be imported from it. Try again in a minute.` };
  }
  log.info({ event: "import_queued", org: tenant.orgId, requestId: tenant.requestId, importId, rows: rows.length, batches: messages.length });
  return { ok: true, importId, totalRows: rows.length, batches: messages.length };
}
