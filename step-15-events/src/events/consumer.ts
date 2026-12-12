import { forTenant } from "../db/client";
import { eventHub } from "../state/user-state-client";
import { tenantFromEnvelope } from "../tenant/keys";
import { loggableError } from "../tools/errors";
import { RECEIVERS } from "./catalog";
import type { Subscription } from "./hub";
import { type DeliverMessage, EVENTS_DLQ, deliverMessageSchema } from "./messages";
import { occurrence, readOne } from "./outbox";
import { type Resolver, checkCallbackUrl, newWebhookId, post, resolveWithDoh } from "./webhook";

// Step 15: the events queue's consumer, one webhook delivery per message.
// Before anything is sent, every link in the chain is checked again, because
// the message may have waited, and a lot can change in a minute:
//
//   1. the message is well-formed (a strict schema), with its tenant envelope;
//   2. the subscription still exists, unexpired, for THIS user in THIS company
//      (the hub refuses a call for another company);
//   3. the subscriber is STILL a member of the company, with a role that may
//      receive this event, read from D1 now (tenantFromEnvelope). If not, ALL
//      their subscriptions in the company end and each endpoint is told with a
//      signed "terminated" envelope;
//   4. the event is read from the company's own outbox (forTenant, so
//      row-level security), never from the message: a message can't make the
//      server send a payload it didn't write;
//   5. the URL passes checkCallbackUrl again (its DNS may have changed).
//
// Delivery is at least once: a failure retries with growing delays, keeping
// the same webhook-id, and after the last retry the message goes to the
// dead-letter queue, which records the failure and stops.

/** Delays between attempts: 10 s, 30 s, 90 s, 270 s (4 retries, about 7 minutes in all). */
function backoff(attempts: number): number {
  return Math.min(10 * 3 ** Math.max(0, attempts - 1), 600);
}

type Outcome =
  | "delivered"
  | "invalid_message"
  | "no_subscription"
  | "subscriber_removed"
  | "event_missing"
  | "url_refused"
  | "endpoint_refused_413"
  | "failed_will_retry";

/** Process one delivery. Returns what happened; "failed_will_retry" asks the caller to retry the message. */
export async function deliver(body: unknown, { resolve = resolveWithDoh }: { resolve?: Resolver } = {}): Promise<Outcome> {
  const parsed = deliverMessageSchema.safeParse(body);
  if (!parsed.success) return "invalid_message";
  const message = parsed.data;
  const { orgId, userId } = message.envelope;
  const hub = eventHub({ orgId });

  const subscription = await hub.stub.find(orgId, userId, message.subscriptionId);
  if (!subscription) return "no_subscription"; // unsubscribed or expired meanwhile: nothing to do

  // Authority at run time: the subscriber's membership, now.
  const tenant = await tenantFromEnvelope(message.envelope);
  if (!tenant || !RECEIVERS[subscription.name].includes(tenant.role)) {
    const ended = await hub.stub.terminateUser(orgId, userId);
    const reason = tenant ? "The subscriber's role can no longer receive this event." : "The subscriber is no longer a member of this company.";
    await Promise.all(ended.map((sub) => tellTerminated(sub, reason, resolve)));
    return "subscriber_removed";
  }

  const event = await forTenant(tenant, (query) => readOne(query, message.seq));
  if (!event || event.name !== subscription.name) return "event_missing";

  const check = await checkCallbackUrl(subscription.url, resolve);
  if (!check.ok) {
    await hub.stub.recordDelivery(orgId, subscription.id, { ok: false, category: "connection_refused" });
    return "url_refused";
  }

  const result = await post(check.url, {
    secrets: secretsOf(subscription),
    webhookId: message.webhookId,
    subscriptionId: subscription.id,
    // An EventOccurrence. No cursor: webhook deliveries here don't support
    // replay (BUILD-NOTES.md); a client that needs to resume uses events/poll.
    body: JSON.stringify(occurrence(event)),
  });
  await hub.stub.recordDelivery(orgId, subscription.id, result.ok ? { ok: true } : { ok: false, category: result.category });
  if (result.ok) return "delivered";
  return result.retry ? "failed_will_retry" : "endpoint_refused_413";
}

/** The current secret, and the previous one during a rotation's grace window (dual signing). */
function secretsOf(sub: Subscription, now = Date.now()): string[] {
  return sub.previousSecret && sub.previousUntil && sub.previousUntil > now ? [sub.secret, sub.previousSecret] : [sub.secret];
}

/** Best effort: tell an endpoint its subscription has ended. Never retried, never throws. */
async function tellTerminated(sub: Subscription, reason: string, resolve: Resolver): Promise<void> {
  try {
    const check = await checkCallbackUrl(sub.url, resolve);
    if (!check.ok) return;
    await post(check.url, {
      secrets: [sub.secret],
      webhookId: newWebhookId("terminated"),
      subscriptionId: sub.id,
      body: JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason } } }),
    });
  } catch {
    // The subscription is gone either way.
  }
}

/** A message that ran out of retries: record it against the subscription, and stop. */
async function deadLetter(body: unknown): Promise<void> {
  const parsed = deliverMessageSchema.safeParse(body);
  if (!parsed.success) return;
  const message: DeliverMessage = parsed.data;
  const hub = eventHub({ orgId: message.envelope.orgId });
  const sub = await hub.stub.find(message.envelope.orgId, message.envelope.userId, message.subscriptionId);
  if (sub) await hub.stub.recordDelivery(message.envelope.orgId, sub.id, { ok: false, category: sub.lastError ?? "connection_refused" });
}

export async function handleEventsQueue(batch: MessageBatch<unknown>): Promise<void> {
  const dead = batch.queue === EVENTS_DLQ;
  for (const message of batch.messages) {
    const body = message.body as Partial<DeliverMessage> | undefined;
    const describe = { org: body?.envelope?.orgId, subscription: body?.subscriptionId, seq: body?.seq, attempt: message.attempts };
    try {
      if (dead) {
        await deadLetter(message.body);
        console.error(JSON.stringify({ event: "event_delivery_abandoned", ...describe }));
        message.ack();
        continue;
      }
      const outcome = await deliver(message.body);
      console.log(JSON.stringify({ event: "event_delivery", outcome, ...describe }));
      if (outcome === "failed_will_retry") message.retry({ delaySeconds: backoff(message.attempts) });
      else message.ack();
    } catch (error) {
      // A database or hub error: try the whole delivery again later.
      console.error(JSON.stringify({ event: "event_delivery_error", ...describe, error: loggableError(error) }));
      message.retry({ delaySeconds: backoff(message.attempts) });
    }
  }
}
