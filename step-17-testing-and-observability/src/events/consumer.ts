import { forTenant } from "../db/client";
import { SERVICE } from "../security/service-identity";
import { eventHub } from "../state/user-state-client";
import { tenantFromEnvelope } from "../tenant/keys";
import { loggableError } from "../tools/errors";
import { EVENT_NAMES, type EventName, RECEIVERS } from "./catalog";
import type { Subscription } from "./hub";
import { type DeliverMessage, EVENTS_DLQ, deliverMessageSchema } from "./messages";
import { occurrence, readOne } from "./outbox";
import { type Resolver, checkCallbackUrl, newWebhookId, post, resolveWithDoh } from "./webhook";
import { inQueueMessageSpan } from "../observability/background";
import { log } from "../observability/log";
import { recordCaughtError } from "../observability/trace";

// Step 15: the events queue's consumer, one webhook delivery per message.
// Before anything is sent, every link in the chain is checked again, because
// the message may have waited, and a lot can change in a minute:
//
//   1. the message is well-formed (a strict schema), with its tenant envelope;
//   2. the subscription still exists, unexpired, for THIS user in THIS company
//      (the hub refuses a call for another company);
//   3. the subscriber is STILL a member of the company, with a role that may
//      receive this event, read from D1 now (tenantFromEnvelope). A removed
//      member's subscriptions ALL end; a demoted member's end for every event
//      the new role may no longer receive (the rest carry on). Each endpoint
//      whose subscription ends is told with a signed "terminated" envelope;
//   4. the event is read from the company's own outbox (forTenant, so
//      row-level security), never from the message: a message can't make the
//      server send a payload it didn't write;
//   5. the URL passes checkCallbackUrl again (its DNS may have changed). A
//      DNS lookup that itself failed is retried like a failed POST; a URL that
//      now points somewhere private is refused for good.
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
  | "endpoint_refused"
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
  if (!tenant) {
    await endSubscriptionsOf(orgId, userId, "The subscriber is no longer a member of this company.", { resolve });
    return "subscriber_removed";
  }
  if (!RECEIVERS[subscription.name].includes(tenant.role)) {
    // Demoted: only the events the new role can't receive. Subscriptions to
    // events it still may receive are left alone.
    const lost = EVENT_NAMES.filter((name) => !RECEIVERS[name].includes(tenant.role));
    await endSubscriptionsOf(orgId, userId, "The subscriber's role can no longer receive this event.", { names: lost, resolve });
    return "subscriber_removed";
  }

  const event = await forTenant(tenant, (query) => readOne(query, message.seq));
  if (!event || event.name !== subscription.name) return "event_missing";

  const check = await checkCallbackUrl(subscription.url, resolve);
  if (!check.ok) {
    await hub.stub.recordDelivery(orgId, subscription.id, { ok: false, category: "connection_refused" });
    // DNS itself failed (its timeout or 5xx): retry, like a POST that failed.
    // Anything else (the name now points somewhere private) stays refused.
    return check.retryable ? "failed_will_retry" : "url_refused";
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
  return result.retry ? "failed_will_retry" : "endpoint_refused";
}

/**
 * End a user's subscriptions in a company (all of them, or with `names` only
 * those to these event types), and tell each endpoint with a signed
 * "terminated" envelope. Used by the consumer when it finds the subscriber
 * removed or demoted, and by remove_member at the moment of removal.
 */
export async function endSubscriptionsOf(
  orgId: string,
  userId: string,
  reason: string,
  { names, resolve = resolveWithDoh }: { names?: readonly EventName[]; resolve?: Resolver } = {},
): Promise<number> {
  const ended = await eventHub({ orgId }).stub.terminateUser(orgId, userId, names);
  await Promise.all(ended.map((sub) => tellTerminated(sub, reason, resolve)));
  return ended.length;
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
      // Both secrets during a rotation, like every delivery: the endpoint may not have switched yet.
      secrets: secretsOf(sub),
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
    // Step 17: one span per delivery, linked to the span that queued it.
    await inQueueMessageSpan(batch.queue, message, async () => {
      try {
        if (dead) {
          await deadLetter(message.body);
          log.error({ event: "event_delivery_abandoned", actor: SERVICE.deadLetter, ...describe });
          message.ack();
          return "abandoned";
        }
        const outcome = await deliver(message.body);
        log.info({ event: "event_delivery", outcome, ...describe });
        if (outcome === "failed_will_retry") message.retry({ delaySeconds: backoff(message.attempts) });
        else message.ack();
        return outcome;
      } catch (error) {
        // A database or hub error: try the whole delivery again later.
        log.error({ event: "event_delivery_error", ...describe, error: loggableError(error) });
        recordCaughtError(error);
        message.retry({ delaySeconds: backoff(message.attempts) });
        return "retry";
      }
    });
  }
}
