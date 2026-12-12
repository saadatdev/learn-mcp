import { z } from "zod";
import { tenantEnvelopeSchema } from "../tenant/keys";

// Step 15: the one message the events queue carries, one webhook delivery:
// one event to one subscription. The EventHub relay sends it; the consumer
// (src/events/consumer.ts) re-checks everything before it POSTs.

/** The queue names (also in cloudflare.config.ts). They carry the step number, like every queue. */
export const EVENTS_QUEUE = "learn-mcp-step-15-events";
export const EVENTS_DLQ = "learn-mcp-step-15-events-dlq";

export const deliverMessageSchema = z.strictObject({
  v: z.literal(1),
  // The tenant envelope (step 7): the company, and the SUBSCRIBER the delivery
  // is for. The consumer re-checks that this user is still a member right
  // before it sends anything.
  envelope: tenantEnvelopeSchema,
  subscriptionId: z.string().regex(/^sub_[0-9a-f]{32}$/),
  /** The event's position in the company's outbox. */
  seq: z.string().regex(/^\d{1,18}$/),
  /** Reused on every retry of this message, so the receiver can drop repeats. */
  webhookId: z.string().regex(/^msg_[A-Za-z0-9_-]{1,100}$/),
});
export type DeliverMessage = z.infer<typeof deliverMessageSchema>;

export const isEventsQueue = (queue: string): boolean => queue === EVENTS_QUEUE || queue === EVENTS_DLQ;
