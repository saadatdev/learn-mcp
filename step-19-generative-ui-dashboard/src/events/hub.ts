import { DurableObject, env } from "cloudflare:workers";
import { SERVICE } from "../security/service-identity";
import { forTenant } from "../db/client";
import { companyRoute } from "../tenant/context";
import { loggableError } from "../tools/errors";
import type { EventName } from "./catalog";
import { type DeliverMessage, eventsQueue } from "./messages";
import { readForRelay } from "./outbox";
import { type WebhookErrorCategory, newWebhookId } from "./webhook";
import { log } from "../observability/log";
import { currentTraceContext, inSpan } from "../observability/trace";

// Step 15: one EventHub Durable Object per company, named org:<orgId> by
// tenantObjectName from the verified company (src/state/user-state-client.ts,
// eventHub). It holds the company's webhook subscriptions, and it is the
// relay from the outbox to the events queue.
//
// Why one object per company and not each user's UserState (README prompt 4;
// BUILD-NOTES.md has the trade-off): sales.threshold_reached is company-wide,
// so publishing it means finding every subscriber in the company. Here that is
// one read of one object. Per-user objects would need a separate list of who
// subscribed, kept in step with every subscribe, expiry and removal. The cost:
// this object holds every member's subscriptions, so each entry carries its
// userId and every call says which company it is for (checked below).
//
// The relay, on alarm (a nudge after each order, and every minute while
// anyone is subscribed, so an event whose nudge was lost still goes out):
//   1. drop expired subscriptions; with none left, stop;
//   2. read the outbox after the oldest subscriber's position;
//   3. queue one delivery message per (event, matching subscription), then
//      move that subscription's position on.
// A position ahead of the company's outbox (its data moved to another
// database) is moved back to the head, as events/poll does, so the relay
// doesn't wait forever for a seq the new database will take months to reach.
// Whatever happens, the next alarm is always scheduled (finally), and a nudge
// that arrives while a relay runs is kept, not overwritten.
// The HTTP POSTs happen in the queue consumer, never here, so a slow endpoint
// can't hold up the hub, and each delivery retries on its own.

export type Subscription = {
  id: string;
  orgId: string;
  userId: string;
  name: EventName;
  /** Canonical JSON of the subscription arguments. */
  args: string;
  url: string;
  secret: string;
  /** The secret before the last rotation, signed with too until previousUntil, so in-flight deliveries still verify. */
  previousSecret?: string;
  previousUntil?: number;
  createdAt: number;
  expiresAt: number;
  /** The outbox position this subscription has been relayed up to. */
  relayedSeq: string;
  lastDeliveryAt?: number;
  lastError?: WebhookErrorCategory | null;
  failedSince?: number;
};

export type DeliveryStatus = {
  active: boolean;
  lastDeliveryAt: string | null;
  lastError: WebhookErrorCategory | null;
  failedSince?: string;
};

/** Limits, so one user (or a leaked token) can't make the hub POST without end. */
export const MAX_SUBSCRIPTIONS_PER_USER = 10;
export const MAX_SUBSCRIPTIONS_PER_COMPANY = 100;
/** How long a verified (user, URL) pair stays verified. */
const VERIFIED_FOR_MS = 24 * 3_600_000;
/** The relay's safety net: how often it checks the outbox while anyone is subscribed. */
const RELAY_EVERY_MS = 60_000;
/** Events the relay reads per run; more waiting means it runs again at once. */
const RELAY_BATCH = 200;
/** How long deliveries are also signed with the old secret after a rotation. */
const ROTATION_GRACE_MS = 3_600_000;

const ORG = "org";
const SUB = "sub:";
const VERIFIED = "verified:";

type WrongCompany = { ok: false; reason: "wrong_company" };
const WRONG_COMPANY: WrongCompany = { ok: false, reason: "wrong_company" };

export class EventHub extends DurableObject<Env> {
  /** True while alarm() runs; a nudge meanwhile sets nudgePending instead of the alarm. Memory only: lost on eviction, like the run itself. */
  private relaying = false;
  private nudgePending = false;

  /**
   * The company this object serves, recorded on first use. Every call states
   * its company; a call for another one is refused. The name already comes
   * from the verified company, so this is a second, independent check.
   */
  protected isFor(orgId: string): boolean {
    const kv = this.ctx.storage.kv;
    const stored = kv.get<string>(ORG);
    if (!stored) {
      kv.put(ORG, orgId);
      return true;
    }
    return stored === orgId;
  }

  protected subscriptions(): Subscription[] {
    return [...this.ctx.storage.kv.list<Subscription>({ prefix: SUB })].map(([, sub]) => sub);
  }

  /** Has this user proved, recently, that this URL wants deliveries? */
  isVerified(orgId: string, userId: string, urlKey: string, now = Date.now()): boolean {
    if (!this.isFor(orgId)) return false;
    const until = this.ctx.storage.kv.get<number>(`${VERIFIED}${userId}:${urlKey}`);
    return until !== undefined && until > now;
  }

  /**
   * Create or refresh a subscription (events/subscribe is an idempotent
   * upsert). `fresh` holds the values for a new one; on a refresh the
   * position stays, and the secret, expiry and activity are updated.
   */
  upsert(
    orgId: string,
    fresh: Omit<Subscription, "orgId" | "createdAt" | "lastDeliveryAt" | "lastError" | "failedSince">,
    { verifiedUrlKey, now = Date.now() }: { verifiedUrlKey?: string; now?: number } = {},
  ): { ok: true; subscription: Subscription; created: boolean } | { ok: false; reason: "user_limit" | "company_limit" } | WrongCompany {
    if (!this.isFor(orgId)) return WRONG_COMPANY;
    const kv = this.ctx.storage.kv;
    this.dropExpired(now);
    const existing = kv.get<Subscription>(SUB + fresh.id);
    let subscription: Subscription;
    if (existing) {
      const rotated = existing.secret !== fresh.secret;
      subscription = {
        ...existing,
        secret: fresh.secret,
        ...(rotated ? { previousSecret: existing.secret, previousUntil: now + ROTATION_GRACE_MS } : {}),
        expiresAt: fresh.expiresAt,
      };
    } else {
      const all = this.subscriptions();
      if (all.filter((s) => s.userId === fresh.userId).length >= MAX_SUBSCRIPTIONS_PER_USER) return { ok: false, reason: "user_limit" };
      if (all.length >= MAX_SUBSCRIPTIONS_PER_COMPANY) return { ok: false, reason: "company_limit" };
      subscription = { ...fresh, orgId, createdAt: now, lastError: null };
    }
    kv.put(SUB + subscription.id, subscription);
    if (verifiedUrlKey) kv.put(`${VERIFIED}${fresh.userId}:${verifiedUrlKey}`, now + VERIFIED_FOR_MS);
    return { ok: true, subscription, created: !existing };
  }

  /**
   * Read-only: would upsert accept this subscription now? Asked before
   * events/subscribe does any network work (DNS, the verification POST), so
   * a caller at a limit gets -32025 without the server contacting anything.
   */
  canUpsert(orgId: string, userId: string, id: string, now = Date.now()): { ok: true } | { ok: false; reason: "user_limit" | "company_limit" } | WrongCompany {
    if (!this.isFor(orgId)) return WRONG_COMPANY;
    const live = this.subscriptions().filter((s) => s.expiresAt > now);
    if (live.some((s) => s.id === id)) return { ok: true }; // a refresh is always allowed
    if (live.filter((s) => s.userId === userId).length >= MAX_SUBSCRIPTIONS_PER_USER) return { ok: false, reason: "user_limit" };
    if (live.length >= MAX_SUBSCRIPTIONS_PER_COMPANY) return { ok: false, reason: "company_limit" };
    return { ok: true };
  }

  /** events/unsubscribe: remove the caller's own subscription with this id. */
  remove(orgId: string, userId: string, id: string): boolean {
    if (!this.isFor(orgId)) return false;
    const kv = this.ctx.storage.kv;
    const sub = kv.get<Subscription>(SUB + id);
    // The id is derived from the user, so another user's id can't match; checked anyway.
    if (!sub || sub.userId !== userId) return false;
    kv.delete(SUB + id);
    return true;
  }

  /** A live subscription for the queue consumer, only if it belongs to this user in this company. */
  find(orgId: string, userId: string, id: string, now = Date.now()): Subscription | null {
    if (!this.isFor(orgId)) return null;
    const sub = this.ctx.storage.kv.get<Subscription>(SUB + id);
    if (!sub || sub.userId !== userId || sub.expiresAt <= now) return null;
    return sub;
  }

  /** End a subscription (its user lost access). Returns it, so the caller can tell the endpoint. */
  terminate(orgId: string, id: string): Subscription | null {
    if (!this.isFor(orgId)) return null;
    const kv = this.ctx.storage.kv;
    const sub = kv.get<Subscription>(SUB + id) ?? null;
    if (sub) kv.delete(SUB + id);
    return sub;
  }

  /**
   * Every subscription of one user (a removed member's, to end them all at
   * once), or with `names`, only those to these event types (a demoted
   * member's, to the events their new role may no longer receive).
   */
  terminateUser(orgId: string, userId: string, names?: readonly EventName[]): Subscription[] {
    if (!this.isFor(orgId)) return [];
    const ended = this.subscriptions().filter((s) => s.userId === userId && (!names || names.includes(s.name)));
    for (const sub of ended) this.ctx.storage.kv.delete(SUB + sub.id);
    return ended;
  }

  recordDelivery(orgId: string, id: string, outcome: { ok: true } | { ok: false; category: WebhookErrorCategory }, now = Date.now()): void {
    if (!this.isFor(orgId)) return;
    const kv = this.ctx.storage.kv;
    const sub = kv.get<Subscription>(SUB + id);
    if (!sub) return;
    if (outcome.ok) kv.put(SUB + id, { ...sub, lastDeliveryAt: now, lastError: null, failedSince: undefined });
    else kv.put(SUB + id, { ...sub, lastError: outcome.category, failedSince: sub.failedSince ?? now });
  }

  /** Called after an order commits with events: relay now, if anyone is listening. */
  async nudge(orgId: string): Promise<void> {
    if (!this.isFor(orgId)) return;
    if (this.subscriptions().length === 0) return;
    // A relay is running: it may already have read the outbox before this
    // event committed, and it reschedules the alarm when it ends, which would
    // replace one set now. So leave a note; it runs again at once.
    if (this.relaying) {
      this.nudgePending = true;
      return;
    }
    const now = Date.now();
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || scheduled > now) await this.ctx.storage.setAlarm(now);
  }

  /** Start the safety-net alarm when the first subscription arrives. */
  async ensureRelay(orgId: string): Promise<void> {
    if (!this.isFor(orgId)) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + RELAY_EVERY_MS);
  }

  protected dropExpired(now: number): void {
    for (const sub of this.subscriptions()) if (sub.expiresAt <= now) this.ctx.storage.kv.delete(SUB + sub.id);
  }

  async alarm(): Promise<void> {
    this.relaying = true;
    this.nudgePending = false;
    let fullBatch = false;
    try {
      fullBatch = await this.relay();
    } catch (error) {
      // Neon or the queue is down. Positions only move after a send, so
      // nothing is lost: the next run (below) picks up where this one stopped.
      const orgId = this.ctx.storage.kv.get<string>(ORG);
      log.error({ event: "event_hub_relay_error", actor: SERVICE.eventRelay, org: orgId, error: loggableError(error) });
    } finally {
      this.relaying = false;
      // Always set the next run while anyone is subscribed, even after an
      // error: an alarm that throws is retried only a few times, and then the
      // safety net would be gone for good.
      if (this.subscriptions().length > 0) {
        const now = Date.now();
        await this.ctx.storage.setAlarm(this.nudgePending ? now : now + (fullBatch ? 1_000 : RELAY_EVERY_MS));
      }
      this.nudgePending = false;
    }
  }

  /** One relay run. Returns true if it read a full batch (more may be waiting). */
  protected async relay(): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const orgId = kv.get<string>(ORG);
    this.dropExpired(Date.now());
    let subs = this.subscriptions();
    if (!orgId || subs.length === 0) return false; // nothing to relay; the next subscribe starts it again

    // The relay works for the company, with no person behind it: its route is
    // looked up again (a company that was deleted gets nothing), and every
    // delivery re-checks its subscriber before it is sent.
    const route = await companyRoute(orgId);
    if (!route) {
      await this.ctx.storage.deleteAll();
      return false;
    }
    const from = subs.reduce((min, s) => (BigInt(s.relayedSeq) < BigInt(min) ? s.relayedSeq : min), subs[0]!.relayedSeq);
    const { head, events } = await forTenant({ ...route, requestId: `relay:${crypto.randomUUID()}` }, (query) => readForRelay(query, from, RELAY_BATCH));

    // A position ahead of this database's head can't be reached (the company
    // moved database, and seq started again): restart it from the head.
    const ahead = subs.filter((s) => BigInt(s.relayedSeq) > BigInt(head));
    for (const sub of ahead) {
      const current = kv.get<Subscription>(SUB + sub.id);
      if (current) kv.put(SUB + sub.id, { ...current, relayedSeq: head });
      log.warn({ event: "event_hub_cursor_reset", actor: SERVICE.eventRelay, org: orgId, subscription: sub.id, from: sub.relayedSeq, to: head });
    }
    if (ahead.length > 0) subs = this.subscriptions();

    if (events.length > 0) {
      const last = events[events.length - 1]!.seq;
      const requestId = `relay:${crypto.randomUUID()}`;
      for (const sub of subs) {
        for (const event of events) {
          if (BigInt(event.seq) <= BigInt(sub.relayedSeq) || event.name !== sub.name) continue;
          // Step 17: the send is a span, and the message carries its trace
          // context, so the delivery's span links back to this relay.
          await inSpan(
            `queue.send ${eventsQueue()}`,
            { "messaging.system": "cloudflare_queues", "messaging.operation.type": "send", "messaging.destination.name": eventsQueue(), "stockroom.org_id": orgId, "stockroom.user_id": sub.userId, "stockroom.request_id": requestId, "stockroom.event": event.name },
            async () => {
              const trace = currentTraceContext();
              const message: DeliverMessage = {
                v: 1,
                envelope: { orgId, userId: sub.userId, requestId, ...(trace && { trace }) },
                subscriptionId: sub.id,
                seq: event.seq,
                webhookId: newWebhookId(),
              };
              await env.EVENTS.send(message);
            },
          );
        }
        // Saved per subscription, so a failure part-way doesn't resend what already went.
        const current = kv.get<Subscription>(SUB + sub.id);
        if (current && BigInt(current.relayedSeq) < BigInt(last)) kv.put(SUB + sub.id, { ...current, relayedSeq: last });
      }
    }
    return events.length === RELAY_BATCH;
  }

  /** deliveryStatus for a subscribe or refresh reply. */
  static statusOf(sub: Subscription): DeliveryStatus {
    return {
      active: true,
      lastDeliveryAt: sub.lastDeliveryAt ? new Date(sub.lastDeliveryAt).toISOString() : null,
      lastError: sub.lastError ?? null,
      ...(sub.failedSince ? { failedSince: new Date(sub.failedSince).toISOString() } : {}),
    };
  }
}
