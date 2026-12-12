import { type TenantEnvelope, tenantEnvelopeSchema } from "../tenant/keys";
import { recordMetric } from "./metrics";
import { inSpan, linkToOrigin, tenantAttributes } from "./trace";

// Step 17: observability for background work (queue consumers). A consumer
// runs in its own invocation, so it starts a new trace. This module opens one
// span per message, LINKS it to the span that queued the message (the trace
// context in the message's tenant envelope), tags it with the envelope's
// company, user and request IDs, and writes one metrics data point with the
// message's outcome.
//
// The message body is untrusted input. Only an envelope that passes the
// strict tenant envelope schema is read here, and only to label the span: the
// consumer itself still validates the whole message and re-checks the user
// against D1 before it does anything.

/** The envelope of a queue message body, or undefined if the body has no valid one. */
export function envelopeOf(body: unknown): TenantEnvelope | undefined {
  if (typeof body !== "object" || body === null || !("envelope" in body)) return undefined;
  const parsed = tenantEnvelopeSchema.safeParse((body as { envelope: unknown }).envelope);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Run one queue message's work in a span named "queue.process <queue>".
 * `work` returns the outcome to record (a short category such as "processed",
 * "delivered" or "retry"). A throw is recorded as outcome "exception" and rethrown.
 */
export async function inQueueMessageSpan(
  queue: string,
  message: { id: string; attempts: number; body: unknown },
  work: () => Promise<string>,
): Promise<string> {
  const envelope = envelopeOf(message.body);
  const started = Date.now();
  const measure = (outcome: string) =>
    envelope && recordMetric({ kind: "queue", name: queue, outcome, errorType: outcome === "exception" ? "exception" : null, ms: Date.now() - started, orgId: envelope.orgId });
  return inSpan(
    `queue.process ${queue}`,
    {
      "messaging.system": "cloudflare_queues",
      "messaging.operation.type": "process",
      "messaging.destination.name": queue,
      "messaging.message.id": message.id,
      "messaging.message.delivery_attempt": message.attempts,
      ...(envelope ? tenantAttributes(envelope) : { "stockroom.envelope": "invalid" }),
    },
    async (span) => {
      linkToOrigin(envelope?.trace, "queued_by", span);
      try {
        const outcome = await work();
        span?.setAttribute("stockroom.outcome", outcome);
        measure(outcome);
        return outcome;
      } catch (error) {
        measure("exception");
        throw error;
      }
    },
  );
}
