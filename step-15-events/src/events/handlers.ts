import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { eventHub } from "../state/user-state-client";
import type { TenantContext } from "../tenant/context";
import { loggableError } from "../tools/errors";
import {
  DEFAULT_BATCH,
  DELIVERY,
  DESCRIPTIONS,
  EVENTS_EXTENSION_ID,
  EVENT_NAMES,
  type EventName,
  MAX_BATCH,
  NEXT_POLL_MS,
  PAYLOADS,
  RECEIVERS,
  decodeCursor,
  encodeCursor,
  isEventName,
  noArguments,
} from "./catalog";
import { EventHub } from "./hub";
import { headPosition, occurrence, readAfter } from "./outbox";
import { checkCallbackUrl, secretBytes, verifyEndpoint } from "./webhook";

// Step 15: the Events extension (io.modelcontextprotocol/events, Beta) on
// this server. Methods, all for THIS request's caller only (company and user
// from the verified token, role re-read from D1 for this request):
//
//   events/list         the two event types, their schemas and delivery modes
//   events/poll         read events after a cursor, from the company's outbox
//   events/subscribe    create or refresh a webhook subscription (verified URL)
//   events/unsubscribe  end one of the caller's own webhook subscriptions
//   events/stream       refused: push isn't offered (see below)
//
// Poll suits a stateless Worker perfectly: the outbox IS the history, and the
// cursor is a position in it. Webhook is held by the company's EventHub
// Durable Object. Push would need a request held open for each subscriber;
// this Worker answers each request and ends, so no event type lists "push",
// and events/stream says Unsupported. Clients pick poll or webhook instead.

/** The extension's error codes (its spec allocates -32023 to -32027). */
export const EVENT_ERRORS = { NOT_FOUND: -32023, FORBIDDEN: -32024, RESOURCE_EXHAUSTED: -32025, UNSUPPORTED: -32026, CALLBACK_ENDPOINT: -32027 } as const;

/** Webhook subscription lifetimes: the server's grant is authoritative. */
const DEFAULT_TTL_MS = 3_600_000; // 1 hour if the client doesn't suggest one
const MIN_TTL_MS = 5 * 60_000; // a shorter suggestion is clamped up (the spec allows a floor)
const MAX_TTL_MS = 24 * 3_600_000; // and a longer one, or "no expiry", down to a day

const subscriptionFields = {
  name: z.string().min(1).max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().max(100).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
};
const pollParams = z.object({ ...subscriptionFields, maxEvents: z.number().int().min(1).optional() });
const streamParams = z.object({ ...subscriptionFields, heartbeatMs: z.number().int().min(1).optional() });
const subscribeParams = z.object({
  ...subscriptionFields,
  delivery: z.object({ mode: z.literal("webhook"), url: z.string().min(1).max(2_000), secret: z.string().min(1).max(200) }),
  ttlMs: z.number().int().min(1).nullable().optional(),
});
const unsubscribeParams = z.object({
  name: z.string().min(1).max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({ url: z.string().min(1).max(2_000) }),
});
const listParams = z.object({ cursor: z.string().optional() });

const notFound = (name: string) => new ProtocolError(EVENT_ERRORS.NOT_FOUND, `Event not found: ${name.slice(0, 100)}`, { kind: "event" });
const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

/** The event type, if it exists and this caller may receive it. */
function eventFor(tenant: TenantContext, name: string): EventName {
  if (!isEventName(name)) throw notFound(name);
  if (!RECEIVERS[name].includes(tenant.role)) throw new ProtocolError(EVENT_ERRORS.FORBIDDEN, "Forbidden", { reason: "Your role can't receive this event." });
  return name;
}

/** Subscription arguments, checked against the event's inputSchema, as canonical JSON. */
function argumentsOf(args: Record<string, unknown> | undefined): string {
  const parsed = noArguments.safeParse(args ?? {});
  if (!parsed.success) throw invalid("These events take no subscription arguments yet: send arguments as {} or leave it out.");
  return canonicalJson(parsed.data);
}

/** JSON with object keys sorted, so equal arguments always compare equal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The subscription's id, derived from its key (principal, url, name,
 * arguments), as the extension asks. The principal is the company AND the
 * user, so the same URL subscribed by two people, or by one person in two
 * companies, is two subscriptions. The id is a routing handle, never accepted
 * as input, so knowing someone's id gives nothing.
 */
async function subscriptionId(tenant: TenantContext, url: string, name: EventName, args: string): Promise<string> {
  return `sub_${(await sha256Hex([tenant.orgId, tenant.userId, url, name, args].join("\n"))).slice(0, 32)}`;
}

/** Run a method's work; an unexpected failure becomes InternalError with a reference, never the raw error. */
async function guarded<T>(method: string, tenant: TenantContext, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    const reference = crypto.randomUUID().slice(0, 8);
    console.error(JSON.stringify({ event: "events_method_error", method, org: tenant.orgId, requestId: tenant.requestId, reference, error: loggableError(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, `The ${method} request failed on the server (error reference ${reference}). Try again in a moment.`);
  }
}

/** events/list's description of one event type. */
function describeEvent(name: EventName) {
  return {
    name,
    ...DESCRIPTIONS[name],
    delivery: [...DELIVERY],
    inputSchema: z.toJSONSchema(noArguments),
    payloadSchema: z.toJSONSchema(PAYLOADS[name]),
  };
}

export function registerEvents(mcp: McpServer, tenant: TenantContext): void {
  const server = mcp.server;

  server.setRequestHandler("events/list", { params: listParams }, async () => ({
    resultType: "complete",
    events: EVENT_NAMES.filter((name) => RECEIVERS[name].includes(tenant.role)).map(describeEvent),
  }));

  server.setRequestHandler("events/poll", { params: pollParams }, (params) =>
    guarded("events/poll", tenant, async () => {
      const name = eventFor(tenant, params.name);
      argumentsOf(params.arguments);
      const limit = Math.min(params.maxEvents ?? DEFAULT_BATCH, MAX_BATCH);
      const done = { resultType: "complete" as const, hasMore: false, nextPollMs: NEXT_POLL_MS };

      // No cursor: start from now. Nothing is replayed; the reply is the position to poll from.
      if (params.cursor === undefined || params.cursor === null) {
        const head = await forTenant(tenant, (query) => headPosition(query));
        return { ...done, events: [], cursor: encodeCursor(head), truncated: false };
      }
      const after = decodeCursor(params.cursor);
      if (after === undefined) throw invalid("That cursor isn't one this server issued. Poll with cursor: null to start from now.");

      const read = await forTenant(tenant, (query) => readAfter(query, name, after, limit, { maxAgeMs: params.maxAgeMs }));
      const head = BigInt(read.head);
      // A cursor ahead of the company's outbox (its data moved to another
      // database, say) can't be served: restart from now and say so.
      if (after > head) return { ...done, events: [], cursor: encodeCursor(head), truncated: true };

      const last = read.events.at(-1);
      // With more to read, the cursor is the last event returned. Without, it
      // can move to the head, so it advances even when nothing happens.
      const cursor = read.hasMore ? BigInt(last!.seq) : head > after ? head : after;
      return {
        resultType: "complete" as const,
        events: read.events.map(occurrence),
        cursor: encodeCursor(cursor),
        truncated: read.skipped,
        hasMore: read.hasMore,
        nextPollMs: read.hasMore ? 0 : NEXT_POLL_MS,
      };
    }),
  );

  server.setRequestHandler("events/stream", { params: streamParams }, (params) =>
    guarded("events/stream", tenant, async () => {
      eventFor(tenant, params.name);
      throw new ProtocolError(EVENT_ERRORS.UNSUPPORTED, "Push delivery isn't offered by this server. Use events/poll or events/subscribe (webhook).", {
        feature: "delivery",
        value: "push",
      });
    }),
  );

  server.setRequestHandler("events/subscribe", { params: subscribeParams }, (params) =>
    guarded("events/subscribe", tenant, async () => {
      const name = eventFor(tenant, params.name);
      const args = argumentsOf(params.arguments);
      const { url, secret } = params.delivery;
      if (!secretBytes(secret)) throw invalid("delivery.secret must be a Standard Webhooks secret: whsec_ followed by the base64 of 24 to 64 random bytes.");
      const check = await checkCallbackUrl(url);
      if (!check.ok) throw invalid(`delivery.url can't receive events: ${check.reason}.`);

      const id = await subscriptionId(tenant, url, name, args);
      const now = Date.now();
      const ttl = params.ttlMs === undefined ? DEFAULT_TTL_MS : params.ttlMs === null ? MAX_TTL_MS : Math.min(Math.max(params.ttlMs, MIN_TTL_MS), MAX_TTL_MS);
      const hub = eventHub(tenant);
      const urlKey = await sha256Hex(url);

      // Anti-flooding: nothing is ever sent to a URL until it has echoed a
      // challenge for this user (cached for a day per user and URL).
      const verified = await hub.stub.isVerified(tenant.orgId, tenant.userId, urlKey, now);
      if (!verified) {
        const answer = await verifyEndpoint(check.url, { secret, subscriptionId: id });
        if (!answer.ok) {
          throw new ProtocolError(EVENT_ERRORS.CALLBACK_ENDPOINT, "The callback endpoint didn't pass verification.", { reason: answer.category });
        }
      }

      // A new subscription starts from now: the company's current position.
      const head = await forTenant(tenant, (query) => headPosition(query));
      const saved = await hub.stub.upsert(
        tenant.orgId,
        { id, userId: tenant.userId, name, args, url, secret, expiresAt: now + ttl, relayedSeq: head },
        { verifiedUrlKey: verified ? undefined : urlKey, now },
      );
      if (!saved.ok) {
        if (saved.reason === "user_limit") throw new ProtocolError(EVENT_ERRORS.RESOURCE_EXHAUSTED, "Too many subscriptions.", { limit: "subscriptions_per_user", max: 10 });
        if (saved.reason === "company_limit") throw new ProtocolError(EVENT_ERRORS.RESOURCE_EXHAUSTED, "Too many subscriptions.", { limit: "subscriptions_per_company", max: 100 });
        throw new Error("The company's event hub refused the call (wrong company).");
      }
      await hub.stub.ensureRelay(tenant.orgId);
      console.log(JSON.stringify({ event: saved.created ? "events_subscribed" : "events_refreshed", org: tenant.orgId, requestId: tenant.requestId, subscription: id, name }));
      return {
        resultType: "complete" as const,
        id,
        refreshBefore: new Date(saved.subscription.expiresAt).toISOString(),
        // Webhook delivery here doesn't replay: it always starts from now, so there is no cursor to keep.
        cursor: null,
        truncated: false,
        deliveryStatus: EventHub.statusOf(saved.subscription),
      };
    }),
  );

  server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams }, (params) =>
    guarded("events/unsubscribe", tenant, async () => {
      if (!isEventName(params.name)) throw notFound(params.name);
      const args = argumentsOf(params.arguments);
      const id = await subscriptionId(tenant, params.delivery.url, params.name, args);
      const hub = eventHub(tenant);
      // The key includes this caller, so they can only ever remove their own.
      if (!(await hub.stub.remove(tenant.orgId, tenant.userId, id))) {
        throw new ProtocolError(EVENT_ERRORS.NOT_FOUND, "No such subscription.", { kind: "subscription" });
      }
      return { resultType: "complete" as const };
    }),
  );

  // Declared with no settings: this server never sends notifications/events/list_changed.
  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} } });
}
