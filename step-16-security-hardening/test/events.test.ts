import { createExecutionContext, createMessageBatch, getQueueResult, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { auth } from "../src/auth/auth";
import { type TenantRoute, forTenant } from "../src/db/client";
import { EVENTS_EXTENSION_ID, NEXT_STEP, ORDER_CREATED, RECEIVERS, THRESHOLD_REACHED, decodeCursor, encodeCursor } from "../src/events/catalog";
import { deliver } from "../src/events/consumer";
import type { EventHub, Subscription } from "../src/events/hub";
import { type DeliverMessage, EVENTS_DLQ, EVENTS_QUEUE } from "../src/events/messages";
import { emitOrderEvents } from "../src/events/outbox";
import type { Resolver } from "../src/events/webhook";
import { eventHub, userState } from "../src/state/user-state-client";
import type { Role } from "../src/tenant/context";
import { createOrder } from "../src/tools/create-order";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { type RpcReply, callTool, rpc } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { type TestDatabase, ownerClient } from "./owner-db";
import { enterpriseTenant, sharedTenant } from "./tenants";

// Step 15: the Events extension (io.modelcontextprotocol/events) through
// /mcp, the company's EventHub Durable Object and the events queue consumer,
// against the two Neon test databases. What it proves:
//
//   - the protocol: the capability, events/list, poll cursors, -32023/-32026,
//     arguments refused, and list_recent_events paging with `before`;
//   - the outbox: a rolled-back order writes no event, a payload carries no
//     contact details, a threshold fires once per month and target;
//   - tenant isolation: one company never sees another's events (shared and
//     enterprise tiers), not through poll, list_recent_events, a borrowed
//     cursor, the relay or a forged queue message; one user can't touch
//     another's subscription;
//   - webhooks: subscribe-time checks (secret, URL, verification, limits),
//     the relay -> queue -> consumer -> signed POST chain end to end, and a
//     duplicate delivery being ignored by a receiver that dedupes on eventId;
//   - authority at run time: a removed, or demoted, subscriber gets nothing
//     but the signed "terminated" envelope, and all their subscriptions end.
//
// The network is a stub (FakeNet below): DNS-over-HTTPS answers and webhook
// endpoints are simulated, and every POST is recorded. env.EVENTS.send is
// spied on, so the relay's messages are captured and handed to the consumer
// by the test, at a moment the test chooses, never by Miniflare's own queue.

// ---------------------------------------------------------------- fake network

type Post = { url: string; host: string; headers: Headers; body: string; json: Record<string, unknown> };

/** A public address for every *.example.com host unless a test says otherwise. */
const PUBLIC_IP = "93.184.216.34";

class FakeNet {
  posts: Post[] = [];
  /** Host → its addresses (default: one public IPv4 address). */
  dns = new Map<string, string[]>();
  /** Hosts whose endpoint answers the verification with a wrong echo. */
  wrongEcho = new Set<string>();
  /** Host → the status its endpoint answers deliveries with (default 200). */
  status = new Map<string, number>();
  /** Every host name looked up through DNS-over-HTTPS. */
  lookups: string[] = [];
  /** Hosts whose DNS-over-HTTPS lookup fails (the resolver answers 503). */
  dnsDown = new Set<string>();
  /** Host → work done while its endpoint is answering a verification (to change things mid-subscribe). */
  onVerify = new Map<string, () => Promise<void>>();

  addressesOf = (host: string): string[] => this.dns.get(host) ?? [PUBLIC_IP];
  /** The resolver the consumer is given in tests (the same answers DoH gives). */
  resolve: Resolver = async (host) => this.addressesOf(host);

  postsTo(url: string): Post[] {
    return this.posts.filter((p) => p.url === url);
  }

  install(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init = {}) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.host === "cloudflare-dns.com") {
          const host = url.searchParams.get("name")!;
          const type = url.searchParams.get("type");
          this.lookups.push(host);
          if (this.dnsDown.has(host)) return new Response("resolver unavailable", { status: 503 });
          const answer = this.addressesOf(host)
            .filter((ip) => (type === "A" ? ip.includes(".") && !ip.includes(":") : ip.includes(":")))
            .map((data) => ({ type: type === "A" ? 1 : 28, data }));
          return Response.json({ Answer: answer });
        }
        const body = typeof init.body === "string" ? init.body : "";
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(body) as Record<string, unknown>;
        } catch {
          // not JSON
        }
        this.posts.push({ url: url.href, host: url.host, headers: new Headers(init.headers), body, json });
        const status = this.status.get(url.host) ?? 200;
        if (status !== 200) return new Response("endpoint is down", { status });
        if (json.type === "verification") {
          await this.onVerify.get(url.host)?.();
          return Response.json({ challenge: this.wrongEcho.has(url.host) ? "not-the-challenge" : json.challenge });
        }
        return new Response("ok");
      }),
    );
  }
}

/** The receiving side of Standard Webhooks: verify the signature, then process each eventId once per subscription. */
class Receiver {
  processed: string[] = [];
  private seen = new Set<string>();
  private readonly secret: string;
  constructor(secret: string) {
    this.secret = secret;
  }

  async receive(post: Post): Promise<"processed" | "duplicate" | "bad_signature"> {
    if (!(await verifySignature(this.secret, post))) return "bad_signature";
    const key = `${post.headers.get("x-mcp-subscription-id")}:${String(post.json.eventId)}`;
    if (this.seen.has(key)) return "duplicate";
    this.seen.add(key);
    this.processed.push(String(post.json.eventId));
    return "processed";
  }
}

async function verifySignature(secret: string, post: Post): Promise<boolean> {
  const raw = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = `${post.headers.get("webhook-id")}.${post.headers.get("webhook-timestamp")}.${post.body}`;
  for (const part of (post.headers.get("webhook-signature") ?? "").split(" ")) {
    const mac = part.startsWith("v1,") ? part.slice(3) : "";
    if (!mac) continue;
    const bytes = Uint8Array.from(atob(mac), (c) => c.charCodeAt(0));
    if (await crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(signed))) return true;
  }
  return false;
}

const newSecret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
const unique = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const hookUrl = (label = "hook") => `https://${label}-${unique()}.example.com/mcp/events`;

// ---------------------------------------------------------------- companies and users

type User = TestCompany & { userId: string; email: string };
type Catalog = { customerEmail: string; customerName: string; customerCity: string; product: string; price: number };

const databaseOf = (c: TenantRoute): TestDatabase => (c.tier === "enterprise" ? "enterprise" : "shared");
const routeOf = (c: TenantRoute): TenantRoute => (c.tier === "enterprise" ? enterpriseTenant(c.orgId) : sharedTenant(c.orgId));

async function owner<T>(c: TenantRoute, work: (q: <R>(sql: string, params?: unknown[]) => Promise<R[]>) => Promise<T>): Promise<T> {
  const client = await ownerClient(databaseOf(c));
  try {
    return await work(async <R,>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as R[]);
  } finally {
    await client.end();
  }
}

/** The signed-up owner (admin) of a new company with demo data. */
async function adminOf(enterprise = false): Promise<User> {
  const company = enterprise ? await userWithEnterpriseCompany(true) : await userWithCompany(true);
  const claims = claimsOf(company.token);
  return { ...company, userId: String(claims.sub), email: String(claims.email ?? "") };
}

/** A new person added to `company` with `role`, signed in to that company. */
async function joined(company: TestCompany, role: Role = "member"): Promise<User> {
  const email = `events-${role}-${crypto.randomUUID()}@example.com`;
  const first = await connect({ name: `Events ${role}`, email });
  await auth.api.addMember({ body: { userId: first.userId, role, organizationId: company.orgId } });
  const connection = await connect({ email, existing: true, chooseCompany: company.orgId });
  expect(String(claimsOf(connection.accessToken).org_id)).toBe(company.orgId);
  return { token: connection.accessToken, ...routeOf(company), userId: connection.userId, email };
}

/** One customer and one product with a whole-rupee price, from the company's own catalog. */
async function catalogOf(c: TenantRoute): Promise<Catalog> {
  return owner(c, async (q) => {
    const [customer] = await q<{ email: string; name: string; city: string }>(
      "SELECT cu.email, cu.name, cu.city FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 1",
      [c.orgId],
    );
    const [product] = await q<{ name: string; list_price: number }>(
      `SELECT p.name, p.list_price::float8 AS list_price FROM products AS p
        WHERE p.org_id = $1 AND p.list_price = trunc(p.list_price) AND p.list_price > 0
        ORDER BY p.product_id LIMIT 1`,
      [c.orgId],
    );
    return { customerEmail: customer!.email, customerName: customer!.name, customerCity: customer!.city, product: product!.name, price: product!.list_price };
  });
}

/** Record one order as `user` (directly, not through the rate-limited tool), and return its number. */
async function order(user: User, catalog: Catalog, { orderDate, quantity = 1 }: { orderDate?: string; quantity?: number } = {}): Promise<string> {
  const outcome = await createOrder(
    { ...routeOf(user), userId: user.userId, requestId: `test-${unique()}` },
    { customerEmail: catalog.customerEmail, orderDate, lines: [{ product: catalog.product, quantity }] },
  );
  if (!outcome.ok) throw new Error(outcome.message);
  return outcome.order.order_no;
}

type StoredRow = { seq: string; event_id: string; name: string; data: Record<string, unknown>; user_id: string | null; request_id: string | null };

/** The company's outbox as the owner sees it (row-level security bypassed), oldest first. */
const storedEvents = (c: TenantRoute) =>
  owner(c, (q) =>
    q<StoredRow>(
      "SELECT e.seq::text AS seq, e.event_id::text AS event_id, e.name, e.data, e.user_id, e.request_id FROM events AS e WHERE e.org_id = $1 ORDER BY e.seq",
      [c.orgId],
    ),
  );

// ---------------------------------------------------------------- protocol helpers

type Occurrence = { eventId: string; name: string; timestamp: string; data: Record<string, unknown> };
type PollResult = { resultType: string; events: Occurrence[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number };
type SubscribeResult = { resultType: string; id: string; refreshBefore: string; cursor: null; truncated: boolean; deliveryStatus: Record<string, unknown> };
type RecentEvents = { events: Array<Occurrence & { nextStep: string }>; count: number; nextBefore: string | null; nextStep: string };

const poll = (user: TestCompany, params: Record<string, unknown>) => rpc<PollResult>("events/poll", { name: ORDER_CREATED, ...params }, { token: user.token });

/** Poll from `cursor` until there is nothing more, and return every event read. */
async function pollAll(user: TestCompany, cursor: string, name: string = ORDER_CREATED): Promise<Occurrence[]> {
  const events: Occurrence[] = [];
  for (let i = 0; i < 50; i++) {
    const reply = await poll(user, { name, cursor, maxEvents: 100 });
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    events.push(...reply.result!.events);
    cursor = reply.result!.cursor;
    if (!reply.result!.hasMore) return events;
  }
  throw new Error("pollAll never finished");
}

const headCursor = async (user: TestCompany) => (await poll(user, { cursor: null })).result!.cursor;

const subscribe = (user: TestCompany, params: { url: string; secret: string; name?: string; ttlMs?: number | null; arguments?: Record<string, unknown> }) =>
  rpc<SubscribeResult>(
    "events/subscribe",
    {
      name: params.name ?? ORDER_CREATED,
      delivery: { mode: "webhook", url: params.url, secret: params.secret },
      ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
      ...(params.arguments !== undefined ? { arguments: params.arguments } : {}),
    },
    { token: user.token },
  );

/** Subscribe, which must succeed, and return the subscription id. */
async function subscribed(user: TestCompany, url: string, secret: string, name: string = ORDER_CREATED): Promise<string> {
  const reply = await subscribe(user, { url, secret, name });
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result!.id;
}

const unsubscribe = (user: TestCompany, url: string, name: string = ORDER_CREATED) =>
  rpc("events/unsubscribe", { name, delivery: { url } }, { token: user.token });

const recent = (user: TestCompany, args: Record<string, unknown> = {}) => callOk<RecentEvents>("list_recent_events", args, user);

function expectError(reply: RpcReply<unknown>, code: number, data?: unknown): void {
  expect(reply.result, JSON.stringify(reply)).toBeUndefined();
  expect(reply.error?.code, JSON.stringify(reply.error)).toBe(code);
  if (data !== undefined) expect(reply.error?.data).toEqual(data);
}

// ---------------------------------------------------------------- the hub and the queue

const hubsUsed = new Set<string>();
function hubOf(orgId: string) {
  hubsUsed.add(orgId);
  return eventHub({ orgId });
}

/** Everything a company's hub holds: its subscriptions (and its alarm). */
const hubState = (orgId: string) =>
  runInDurableObject(hubOf(orgId).stub, async (_: EventHub, state) => ({
    subscriptions: [...state.storage.kv.list<Subscription>({ prefix: "sub:" })].map(([, sub]) => sub),
    alarm: await state.storage.getAlarm(),
  }));

/**
 * Run the hub's relay once more, now. An order's nudge makes Miniflare run the
 * alarm by itself; wait for that run to finish first (it reschedules the
 * safety net a minute ahead), so the test never runs two relays at once,
 * which the runtime itself never does.
 */
async function relay(orgId: string): Promise<void> {
  const stub = hubOf(orgId).stub;
  await vi.waitFor(
    async () => {
      const { subscriptions, alarm } = await hubState(orgId);
      if (subscriptions.length > 0 && (alarm === null || alarm < Date.now() + 5_000)) throw new Error("the hub's relay is still due or running");
    },
    { timeout: 20_000, interval: 50 },
  );
  await runDurableObjectAlarm(stub);
}

let net: FakeNet;
let sent: ReturnType<typeof vi.fn>;

/** The delivery messages the relay sent since the last call, and forget them. */
function sentMessages(): DeliverMessage[] {
  const messages = sent.mock.calls.map((call) => call[0] as DeliverMessage);
  sent.mockClear();
  return messages;
}

beforeEach(() => {
  net = new FakeNet();
  net.install();
  // The relay's sends are captured, so Miniflare's own consumer never runs a delivery behind a test's back.
  sent = vi.fn(async () => undefined);
  vi.spyOn(env.EVENTS, "send").mockImplementation(sent as unknown as Queue["send"]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // Leave no subscription or alarm behind for the next test, in any test company.
  for (const user of [alice, bAdmin, eAdmin, tAdmin, fAdmin, pAdmin]) if (user) hubsUsed.add(user.orgId);
  for (const orgId of hubsUsed) {
    await runInDurableObject(eventHub({ orgId }).stub, async (_: EventHub, state) => {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
  hubsUsed.clear();
  // ...and give the long-lived test users a fresh subscribe/unsubscribe allowance (30 a minute).
  for (const user of [alice, bob, bAdmin, eAdmin, tAdmin, fAdmin, pAdmin]) {
    if (user) await runInDurableObject(userState(user).stub, async (_, state) => void state.storage.kv.delete("event-subscriptions"));
  }
});

/** Hand messages to the Worker's queue() handler as one batch, as Miniflare would, and report its acks and retries. */
async function queueBatch(bodies: unknown[], { queue = EVENTS_QUEUE, attempts = 1 } = {}) {
  const ids = bodies.map(() => `evt-${unique()}`);
  const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: ids[i]!, timestamp: new Date(), attempts, body })));
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<unknown>);
  return { ids, result: await getQueueResult(batch, ctx) };
}

// ---------------------------------------------------------------- the companies under test

let alice: User; // admin of company A (shared tier)
let bob: User; // member of A
let bAdmin: User; // admin of company B (shared tier)
let eAdmin: User; // admin of company E (enterprise tier)
let tAdmin: User; // admin of company T (thresholds)
let fAdmin: User; // admin of company F (list_recent_events paging)
let pAdmin: User; // admin of company P (poll cursors)
let catalogA: Catalog;
let catalogB: Catalog;
let catalogE: Catalog;
let catalogT: Catalog;
let catalogF: Catalog;
let catalogP: Catalog;

beforeAll(async () => {
  [alice, bAdmin, eAdmin, tAdmin, fAdmin, pAdmin] = await Promise.all([adminOf(), adminOf(), adminOf(true), adminOf(), adminOf(), adminOf()]);
  bob = await joined(alice, "member");
  [catalogA, catalogB, catalogE, catalogT, catalogF, catalogP] = await Promise.all([
    catalogOf(alice),
    catalogOf(bAdmin),
    catalogOf(eAdmin),
    catalogOf(tAdmin),
    catalogOf(fAdmin),
    catalogOf(pAdmin),
  ]);
}, 180_000);

// ================================================================ the protocol

describe("events/list, events/stream and the capability", () => {
  it("declares the extension in server/discover with no settings", async () => {
    const discover = await rpc<{ capabilities: { extensions?: Record<string, unknown> } }>("server/discover", {}, { token: alice.token });
    expect(discover.error).toBeUndefined();
    expect(discover.result?.capabilities.extensions?.[EVENTS_EXTENSION_ID]).toEqual({});
  });

  it("lists both events, with poll and webhook delivery, closed arguments and payload schemas without contact details", async () => {
    for (const user of [alice, bob]) {
      const reply = await rpc<{ events: Array<Record<string, unknown>> }>("events/list", {}, { token: user.token });
      expect(reply.error).toBeUndefined();
      const events = reply.result!.events;
      expect(events.map((e) => e.name)).toEqual([ORDER_CREATED, THRESHOLD_REACHED]);
      for (const event of events) {
        expect(event.delivery).toEqual(["poll", "webhook"]);
        expect(event.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
        expect(event.payloadSchema).toMatchObject({ type: "object", additionalProperties: false });
        expect(typeof event.title).toBe("string");
        expect(String(event.description)).toContain(NEXT_STEP[event.name as keyof typeof NEXT_STEP]);
      }
      const props = (e: Record<string, unknown>) => Object.keys((e.payloadSchema as { properties: object }).properties).sort();
      expect(props(events[0]!)).toEqual(["customerName", "lines", "orderDate", "orderNo", "total"]);
      expect(props(events[1]!)).toEqual(["month", "orderNo", "threshold", "total"]);
    }
  });

  it("refuses push: events/stream answers -32026 Unsupported, and -32023 for an unknown event", async () => {
    expectError(await rpc("events/stream", { name: ORDER_CREATED }, { token: alice.token }), -32026, { feature: "delivery", value: "push" });
    expectError(await rpc("events/stream", { name: "order.deleted" }, { token: alice.token }), -32023, { kind: "event" });
  });
});

describe("events/poll: cursors", () => {
  it("with no cursor starts from now: no events, the company's head position", async () => {
    await order(pAdmin, catalogP);
    const [last] = (await storedEvents(pAdmin)).slice(-1);
    for (const cursor of [null, undefined]) {
      const reply = await poll(pAdmin, cursor === null ? { cursor } : {});
      expect(reply.error).toBeUndefined();
      expect(reply.result).toMatchObject({ resultType: "complete", events: [], cursor: encodeCursor(last!.seq), truncated: false, hasMore: false, nextPollMs: 30_000 });
    }
  });

  it("returns a new order once, as a minimal occurrence, and moves the cursor past it", async () => {
    const start = await headCursor(pAdmin);
    const orderNo = await order(pAdmin, catalogP, { quantity: 3 });
    const first = await poll(pAdmin, { cursor: start });
    expect(first.result!.events).toHaveLength(1);
    const [event] = first.result!.events as [Occurrence];
    expect(Object.keys(event).sort()).toEqual(["data", "eventId", "name", "timestamp"]); // no seq, no cursor
    expect(event.name).toBe(ORDER_CREATED);
    expect(event.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(event.data).toEqual({ orderNo, orderDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), customerName: catalogP.customerName, total: catalogP.price * 3, lines: 1 });
    // No contact details anywhere in what was sent.
    expect(JSON.stringify(event)).not.toContain(catalogP.customerEmail);
    expect(JSON.stringify(event)).not.toContain(catalogP.customerCity);
    const [stored] = (await storedEvents(pAdmin)).slice(-1);
    expect(event.eventId).toBe(stored!.event_id);
    expect(first.result!.cursor).toBe(encodeCursor(stored!.seq));
    expect(first.result!.hasMore).toBe(false);

    const again = await poll(pAdmin, { cursor: first.result!.cursor });
    expect(again.result!.events).toEqual([]);
    expect(again.result!.cursor).toBe(first.result!.cursor);
  });

  it("moves the cursor to the head in quiet periods (events of another type don't hold it back)", async () => {
    const start = await headCursor(pAdmin);
    await order(pAdmin, catalogP);
    const reply = await poll(pAdmin, { name: THRESHOLD_REACHED, cursor: start });
    expect(reply.result!.events).toEqual([]);
    expect(decodeCursor(reply.result!.cursor)!).toBeGreaterThan(decodeCursor(start)!);
    expect(reply.result!.cursor).toBe(await headCursor(pAdmin));
  });

  it("pages with maxEvents: hasMore with nextPollMs 0, each event exactly once, in order", async () => {
    const start = await headCursor(pAdmin);
    const orders = [await order(pAdmin, catalogP), await order(pAdmin, catalogP), await order(pAdmin, catalogP)];
    const seen: string[] = [];
    let cursor = start;
    for (const expectMore of [true, true, false]) {
      const reply = await poll(pAdmin, { cursor, maxEvents: 1 });
      expect(reply.result!.events).toHaveLength(1);
      expect(reply.result!.hasMore).toBe(expectMore);
      expect(reply.result!.nextPollMs).toBe(expectMore ? 0 : 30_000);
      seen.push(String(reply.result!.events[0]!.data.orderNo));
      cursor = reply.result!.cursor;
    }
    expect(seen).toEqual(orders);
    // A batch larger than the server's maximum is capped, not refused.
    expect((await poll(pAdmin, { cursor: start, maxEvents: 10_000 })).result!.events).toHaveLength(3);
  });

  it("answers a cursor ahead of the outbox with truncated: true and the head", async () => {
    const head = await headCursor(pAdmin);
    const reply = await poll(pAdmin, { cursor: "c1.999999999999999" });
    expect(reply.result).toMatchObject({ events: [], cursor: head, truncated: true, hasMore: false });
  });

  it("skips events older than maxAgeMs or the 30-day retention, and says truncated", async () => {
    const start = await headCursor(pAdmin);
    const old = (days: number) =>
      `INSERT INTO events (org_id, event_id, name, data, occurred_at)
       VALUES ($1, gen_random_uuid(), 'order.created', '{"orderNo":"INV-OLD","orderDate":"2026-01-01","customerName":"Old","total":1,"lines":1}', now() - interval '${days} days')
       RETURNING event_id::text AS event_id`;
    let twoDays = "";
    let monthOld = "";
    await inOwnerTransaction(async (client) => {
      monthOld = (await client.query<{ event_id: string }>(old(31), [pAdmin.orgId])).rows[0]!.event_id;
      twoDays = (await client.query<{ event_id: string }>(old(2), [pAdmin.orgId])).rows[0]!.event_id;
    });
    const fresh = await order(pAdmin, catalogP);

    const withinADay = await poll(pAdmin, { cursor: start, maxAgeMs: 86_400_000 });
    expect(withinADay.result!.truncated).toBe(true);
    expect(withinADay.result!.events.map((e) => e.data.orderNo)).toEqual([fresh]);

    const all = await poll(pAdmin, { cursor: start });
    expect(all.result!.truncated).toBe(true); // the 31-day-old one is past retention
    expect(all.result!.events.map((e) => e.eventId)).toContain(twoDays);
    expect(all.result!.events.map((e) => e.eventId)).not.toContain(monthOld);

    // list_recent_events keeps to the same 30 days.
    const listed = (await recent(pAdmin, { limit: 50 })).data.events.map((e) => e.eventId);
    expect(listed).toContain(twoDays);
    expect(listed).not.toContain(monthOld);
  });

  it("refuses an unknown event, arguments, a cursor it didn't issue and a bad maxEvents", async () => {
    expectError(await poll(pAdmin, { name: "order.deleted", cursor: null }), -32023, { kind: "event" });
    expectError(await poll(pAdmin, { cursor: null, arguments: { customer: "x" } }), -32602);
    expect((await poll(pAdmin, { cursor: null, arguments: {} })).error).toBeUndefined();
    for (const cursor of ["abc", "c1.-1", "c2.5", "42"]) expectError(await poll(pAdmin, { cursor }), -32602);
    expectError(await poll(pAdmin, { cursor: null, maxEvents: 0 }), -32602);
  });
});

describe("list_recent_events: the fallback tool", () => {
  it("pages by the events the caller may see: types they can't see never cut a page short (BUGS.md 11)", async () => {
    // An older event Bob may see, then newer ones he may not (order.created made admin-only for this test).
    const eventId = crypto.randomUUID();
    await owner(alice, (q) =>
      q("INSERT INTO events (org_id, event_id, name, data) VALUES ($1, $2, $3, $4::jsonb)", [
        alice.orgId,
        eventId,
        THRESHOLD_REACHED,
        JSON.stringify({ month: "2024-01", total: 25_000, threshold: 20_000, orderNo: "SO-TEST" }),
      ]),
    );
    for (let n = 0; n < 3; n++) await order(alice, catalogA);
    const receivers = RECEIVERS as Record<string, readonly Role[]>;
    const original = receivers[ORDER_CREATED]!;
    receivers[ORDER_CREATED] = ["admin"];
    try {
      const { data: page } = await recent(bob, { limit: 2 });
      expect(page.events.length).toBeGreaterThan(0);
      expect(page.events.every((e) => e.name === THRESHOLD_REACHED)).toBe(true);
      expect(page.events[0]!.eventId).toBe(eventId);
      // Alice, an admin, still sees the newest orders first.
      expect((await recent(alice, { limit: 2 })).data.events.map((e) => e.name)).toEqual([ORDER_CREATED, ORDER_CREATED]);
    } finally {
      receivers[ORDER_CREATED] = original;
    }
  });

  it("lists the newest first, pages back with before, and filters by name", async () => {
    const orders = [await order(fAdmin, catalogF), await order(fAdmin, catalogF), await order(fAdmin, catalogF)];
    const stored = await storedEvents(fAdmin);
    const { data, text } = await recent(fAdmin);
    expect(data.events.map((e) => e.data.orderNo)).toEqual([...orders].reverse());
    expect(data.count).toBe(3);
    expect(data.nextBefore).toBeNull();
    expect(data.events.map((e) => e.eventId)).toEqual(stored.map((s) => s.event_id).reverse());
    expect(data.events.every((e) => e.nextStep === NEXT_STEP[ORDER_CREATED])).toBe(true);
    expect(text).toContain("3 recent events");
    expect(text).toContain(orders[0]);

    const page1 = (await recent(fAdmin, { limit: 2 })).data;
    expect(page1.events.map((e) => e.data.orderNo)).toEqual([orders[2], orders[1]]);
    expect(page1.nextBefore).toMatch(/^c1\.\d+$/);
    const page2 = (await recent(fAdmin, { limit: 2, before: page1.nextBefore })).data;
    expect(page2.events.map((e) => e.data.orderNo)).toEqual([orders[0]]);
    expect(page2.nextBefore).toBeNull();

    const none = await recent(fAdmin, { name: THRESHOLD_REACHED });
    expect(none.data).toMatchObject({ events: [], count: 0, nextBefore: null });
    expect(none.text).toContain("No sales.threshold_reached events");
  });

  it("says so, without changing anything, when before isn't one it returned or a limit is out of range", async () => {
    expect(await callError("list_recent_events", { before: "not-a-cursor" }, fAdmin)).toContain("isn't one this tool returned");
    expect((await callTool("list_recent_events", { limit: 51 }, { token: fAdmin.token })).result?.isError).toBe(true);
    expect((await callTool("list_recent_events", { name: "order.deleted" }, { token: fAdmin.token })).result?.isError).toBe(true);
  });
});

// ================================================================ the outbox

describe("the outbox: written with the order, or not at all", () => {
  it("a rolled-back order leaves no event behind", async () => {
    const before = await storedEvents(alice);
    const valid = { orderNo: "INV-ROLLBACK", orderDate: "2026-12-01", customerName: "Rolled Back", total: 10, lines: 1 };
    // The events are written, then the transaction fails (a line insert, say): both roll back.
    await expect(
      forTenant(
        routeOf(alice),
        async (query) => {
          expect(await emitOrderEvents(query, valid, { userId: alice.userId })).toBe(1);
          throw new Error("line insert failed");
        },
        { write: true },
      ),
    ).rejects.toThrow("line insert failed");
    // A payload that breaks its schema throws inside the transaction, and writes nothing either.
    await expect(
      forTenant(routeOf(alice), (query) => emitOrderEvents(query, { ...valid, orderNo: "X".repeat(41) }, {}), { write: true }),
    ).rejects.toThrow();
    // An order the tool refuses (an unknown product) writes no event.
    const refused = await createOrder(routeOf(alice), { customerEmail: catalogA.customerEmail, lines: [{ product: "No such widget", quantity: 1 }] });
    expect(refused.ok).toBe(false);
    expect(await storedEvents(alice)).toEqual(before);
  });

  it("records who caused the event (the tenant envelope), and create_order through /mcp emits it", async () => {
    const { data } = await callOk<{ order_no: string }>(
      "create_order",
      { customerEmail: catalogA.customerEmail, lines: [{ product: catalogA.product, quantity: 1 }] },
      bob,
    );
    const [row] = (await storedEvents(alice)).slice(-1);
    expect(row).toMatchObject({ name: ORDER_CREATED, user_id: bob.userId, request_id: expect.any(String) });
    expect(row!.data.orderNo).toBe(data.order_no);
  });

  it("sales.threshold_reached fires once, on the crossing order, per month and target", async () => {
    const p = catalogT.price;
    const setTarget = (monthlyRevenueTarget: number | null) => callOk("update_company_playbook", { monthlyRevenueTarget }, tAdmin);
    const thresholds = async () => (await storedEvents(tAdmin)).filter((e) => e.name === THRESHOLD_REACHED).map((e) => e.data);
    const march = { orderDate: "2001-03-10" }; // a month with no demo orders

    await setTarget(2 * p);
    await order(tAdmin, catalogT, march); // p: below the target
    expect(await thresholds()).toEqual([]);
    const crossing = await order(tAdmin, catalogT, march); // 2p: exactly at the target counts as reached
    expect(await thresholds()).toEqual([{ month: "2001-03", total: 2 * p, threshold: 2 * p, orderNo: crossing }]);
    await order(tAdmin, catalogT, march); // 3p: already above, no second event
    expect(await thresholds()).toHaveLength(1);

    await setTarget(4 * p); // a new target can fire too
    const second = await order(tAdmin, catalogT, march); // 4p
    expect((await thresholds())[1]).toEqual({ month: "2001-03", total: 4 * p, threshold: 4 * p, orderNo: second });

    await setTarget(2 * p); // back to a target the month passed long ago: nothing
    await order(tAdmin, catalogT, march);
    expect(await thresholds()).toHaveLength(2);

    await setTarget(null); // no target: no threshold events at all
    await order(tAdmin, catalogT, { orderDate: "2001-04-10", quantity: 50 });
    expect(await thresholds()).toHaveLength(2);

    // The fallback shows them with the next step that leads to a chart or a report task.
    const listed = (await recent(tAdmin, { name: THRESHOLD_REACHED })).data.events;
    expect(listed.map((e) => e.data.orderNo)).toEqual([second, crossing]);
    expect(listed[0]!.nextStep).toContain("generate_sales_report");
  }, 180_000);
});

// ================================================================ tenant isolation

describe("tenant isolation: events never cross companies", () => {
  it("poll and list_recent_events show each company only its own events (shared and enterprise)", async () => {
    await Promise.all([order(alice, catalogA), order(bAdmin, catalogB), order(eAdmin, catalogE)]);
    const ids = async (c: TenantRoute) => new Set((await storedEvents(c)).map((e) => e.event_id));
    const [own, ofB, ofE] = await Promise.all([ids(alice), ids(bAdmin), ids(eAdmin)]);
    expect(ofB.size).toBeGreaterThan(0);
    expect(ofE.size).toBeGreaterThan(0);

    for (const [user, mine] of [[alice, own], [bAdmin, ofB], [eAdmin, ofE]] as const) {
      const polled = (await pollAll(user, "c1.0")).map((e) => e.eventId);
      const listed = (await recent(user, { limit: 50 })).data.events.map((e) => e.eventId);
      for (const id of [...polled, ...listed]) expect(mine.has(id), `${user.orgId} was shown ${id}`).toBe(true);
      expect(polled.length).toBeGreaterThan(0);
    }
  });

  it("a cursor taken in company A, used in company B, shows only B's events", async () => {
    const aCursor = await headCursor(alice);
    const bOrder = await order(bAdmin, catalogB);
    const aOrder = await order(alice, catalogA);
    const eOrder = await order(eAdmin, catalogE);

    // In the shared database B's new event comes after A's position, so B gets it, and never A's.
    const inB = await pollAll(bAdmin, aCursor);
    expect(inB.map((e) => e.data.orderNo)).toContain(bOrder);
    expect(inB.map((e) => e.data.orderNo)).not.toContain(aOrder);
    // E's outbox is another database with its own positions: still only E's events.
    const eIds = new Set((await storedEvents(eAdmin)).map((e) => e.event_id));
    const inE = await pollAll(eAdmin, aCursor);
    for (const event of inE) expect(eIds.has(event.eventId)).toBe(true);
    expect(inE.map((e) => e.data.orderNo)).not.toContain(aOrder);
    void eOrder;
  });

  it("an enterprise company's events are only in its own database", async () => {
    await order(eAdmin, catalogE);
    const [row] = (await storedEvents(eAdmin)).slice(-1);
    const count = (database: TestDatabase) =>
      owner({ ...eAdmin, tier: database === "enterprise" ? "enterprise" : "shared" }, async (q) =>
        Number((await q<{ n: string }>("SELECT count(*) AS n FROM events AS e WHERE e.event_id = $1::uuid", [row!.event_id]))[0]!.n),
      );
    expect(await count("enterprise")).toBe(1);
    expect(await count("shared")).toBe(0);
  });
});

describe("the company's EventHub", () => {
  const sub = (userId: string, n: number, extra: Partial<Subscription> = {}) => ({
    id: `sub_${n.toString(16).padStart(32, "0")}`,
    userId,
    name: ORDER_CREATED as typeof ORDER_CREATED,
    args: "{}",
    url: `https://h${n}.example.com/`,
    secret: newSecret(),
    expiresAt: Date.now() + 3_600_000,
    relayedSeq: "0",
    ...extra,
  });

  it("is named from the company only, and refuses every call made for another company", async () => {
    const [orgA, orgB] = [`orgHubA${unique()}`, `orgHubB${unique()}`];
    const hub = hubOf(orgA);
    expect(hub.name).toBe(`org:${orgA}`);
    expect(hubOf(orgB).name).not.toBe(hub.name);
    const saved = await hub.stub.upsert(orgA, sub("u1", 1));
    expect(saved.ok).toBe(true);
    const id = sub("u1", 1).id;

    expect(await hub.stub.find(orgB, "u1", id)).toBeNull();
    expect(await hub.stub.upsert(orgB, sub("u1", 2))).toEqual({ ok: false, reason: "wrong_company" });
    expect(await hub.stub.remove(orgB, "u1", id)).toBe(false);
    expect(await hub.stub.terminate(orgB, id)).toBeNull();
    expect(await hub.stub.terminateUser(orgB, "u1")).toEqual([]);
    expect(await hub.stub.isVerified(orgB, "u1", "anything")).toBe(false);
    // ...and within the right company, one user can't reach another's subscription.
    expect(await hub.stub.find(orgA, "u2", id)).toBeNull();
    expect(await hub.stub.remove(orgA, "u2", id)).toBe(false);
    expect(await hub.stub.find(orgA, "u1", id)).toMatchObject({ id, userId: "u1", orgId: orgA });
  });

  it("allows 10 subscriptions per user and 100 per company; a refresh at the limit still works", async () => {
    const orgId = `orgHubL${unique()}`;
    const hub = hubOf(orgId);
    for (let n = 0; n < 10; n++) expect((await hub.stub.upsert(orgId, sub("u0", n))).ok).toBe(true);
    expect(await hub.stub.upsert(orgId, sub("u0", 10))).toEqual({ ok: false, reason: "user_limit" });
    expect(await hub.stub.upsert(orgId, sub("u0", 3))).toMatchObject({ ok: true, created: false });
    for (let u = 1; u < 10; u++) for (let n = 0; n < 10; n++) await hub.stub.upsert(orgId, sub(`u${u}`, u * 100 + n));
    expect((await hubState(orgId)).subscriptions).toHaveLength(100);
    expect(await hub.stub.upsert(orgId, sub("u99", 9_999))).toEqual({ ok: false, reason: "company_limit" });
  });

  it("drops an expired subscription and keeps a refreshed one's position, signing with the old secret for an hour", async () => {
    const orgId = `orgHubE${unique()}`;
    const hub = hubOf(orgId);
    await hub.stub.upsert(orgId, sub("u1", 1, { expiresAt: Date.now() - 1 }));
    expect(await hub.stub.find(orgId, "u1", sub("u1", 1).id)).toBeNull();

    const first = sub("u1", 2, { relayedSeq: "7" });
    await hub.stub.upsert(orgId, first);
    const refreshed = sub("u1", 2, { relayedSeq: "99" });
    const result = await hub.stub.upsert(orgId, refreshed);
    expect(result).toMatchObject({ ok: true, created: false });
    const stored = (await hub.stub.find(orgId, "u1", first.id))!;
    expect(stored.relayedSeq).toBe("7"); // the position stays on a refresh
    expect(stored.secret).toBe(refreshed.secret);
    expect(stored.previousSecret).toBe(first.secret);
    expect(stored.previousUntil! - Date.now()).toBeGreaterThan(3_500_000);
  });
});

// ================================================================ webhooks: subscribe

describe("events/subscribe and events/unsubscribe", () => {
  it("verifies the endpoint once per user and URL, then subscribes from now", async () => {
    const url = hookUrl();
    const secret = newSecret();
    const before = Date.now();
    const reply = await subscribe(alice, { url, secret });
    expect(reply.error).toBeUndefined();
    const result = reply.result!;
    expect(result).toMatchObject({ resultType: "complete", cursor: null, truncated: false, deliveryStatus: { active: true, lastDeliveryAt: null, lastError: null } });
    expect(result.id).toMatch(/^sub_[0-9a-f]{32}$/);
    const ttl = Date.parse(result.refreshBefore) - before;
    expect(ttl).toBeGreaterThan(3_590_000);
    expect(ttl).toBeLessThan(3_700_000);

    const verification = net.postsTo(url);
    expect(verification).toHaveLength(1);
    expect(verification[0]!.json.type).toBe("verification");
    expect(verification[0]!.headers.get("x-mcp-subscription-id")).toBe(result.id);
    expect(await verifySignature(secret, verification[0]!)).toBe(true);

    const stored = (await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, result.id))!;
    expect(stored).toMatchObject({ orgId: alice.orgId, userId: alice.userId, name: ORDER_CREATED, url });
    expect(stored.relayedSeq).toBe(String(decodeCursor(await headCursor(alice))));

    // A refresh (the same key, `arguments: {}` or left out) keeps the id and isn't verified again.
    const again = await subscribe(alice, { url, secret, arguments: {} });
    expect(again.result!.id).toBe(result.id);
    expect(net.postsTo(url)).toHaveLength(1);
  });

  it("grants a lifetime between 5 minutes and 24 hours, whatever the client suggests", async () => {
    const day = 86_400_000;
    for (const [ttlMs, expected] of [[1_000, 300_000], [null, day], [7 * day, day], [600_000, 600_000]] as const) {
      const reply = await subscribe(alice, { url: hookUrl("ttl"), secret: newSecret(), ttlMs });
      const granted = Date.parse(reply.result!.refreshBefore) - Date.now();
      expect(Math.abs(granted - expected), `ttlMs ${ttlMs}`).toBeLessThan(10_000);
    }
  });

  it("the same URL for two users is two subscriptions, and unsubscribe only ever removes your own", async () => {
    const url = hookUrl("shared");
    const aliceId = await subscribed(alice, url, newSecret());
    const bobId = await subscribed(bob, url, newSecret());
    expect(bobId).not.toBe(aliceId);
    expect(net.postsTo(url).filter((p) => p.json.type === "verification")).toHaveLength(2); // verified for each user

    expect((await unsubscribe(bob, url)).error).toBeUndefined();
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, bob.userId, bobId)).toBeNull();
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, aliceId)).not.toBeNull();
    // Bob can't reach Alice's: the key includes the caller.
    expectError(await unsubscribe(bob, url), -32023, { kind: "subscription" });
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, aliceId)).not.toBeNull();
    // Another company can't either, with the very same URL.
    expectError(await unsubscribe(bAdmin, url), -32023, { kind: "subscription" });
    expect((await unsubscribe(alice, url)).error).toBeUndefined();
    expectError(await unsubscribe(alice, url, "order.deleted"), -32023, { kind: "event" });
  });

  it("refuses a bad secret, URL, event or arguments before contacting the URL", async () => {
    const privateHost = `internal-${unique()}.example.com`;
    net.dns.set(privateHost, [PUBLIC_IP, "10.0.0.7"]);
    const cases: Array<[Record<string, unknown>, number, string?]> = [
      [{ url: hookUrl(), secret: "whsec_tooshort" }, -32602, "secret"],
      [{ url: hookUrl(), secret: "not-a-secret-at-all-but-long-enough-0123456789" }, -32602, "secret"],
      [{ url: hookUrl().replace("https:", "http:"), secret: newSecret() }, -32602, "https"],
      [{ url: `https://${privateHost}/hook`, secret: newSecret() }, -32602, "private"],
      [{ url: "https://localhost/hook", secret: newSecret() }, -32602, "local"],
      [{ url: "https://169.254.169.254/latest/meta-data", secret: newSecret() }, -32602, "private"],
      [{ url: "https://[::ffff:127.0.0.1]/hook", secret: newSecret() }, -32602, "private"],
      [{ url: "https://hooks.example.com:8443/hook", secret: newSecret() }, -32602, "443"],
      [{ url: hookUrl(), secret: newSecret(), arguments: { minTotal: 5 } }, -32602],
      [{ url: hookUrl(), secret: newSecret(), name: "order.deleted" }, -32023],
      [{ url: hookUrl(), secret: newSecret(), ttlMs: 0 }, -32602],
    ];
    for (const [params, code, words] of cases) {
      const reply = await subscribe(alice, params as Parameters<typeof subscribe>[1]);
      expectError(reply, code);
      if (words) expect(reply.error!.message).toContain(words);
    }
    expect(net.posts).toEqual([]);
    expect((await hubState(alice.orgId)).subscriptions).toEqual([]);
  });

  it("refuses an endpoint that doesn't pass verification (-32027), and stores nothing", async () => {
    const wrong = hookUrl("wrong");
    net.wrongEcho.add(new URL(wrong).host);
    expectError(await subscribe(alice, { url: wrong, secret: newSecret() }), -32027, { reason: "challenge_failed" });
    const down = hookUrl("down");
    net.status.set(new URL(down).host, 503);
    // A 503 answer to the challenge isn't an echo either.
    const reply = await subscribe(alice, { url: down, secret: newSecret() });
    expectError(reply, -32027, { reason: "http_5xx" });
    expect((await hubState(alice.orgId)).subscriptions).toEqual([]);
    expect(net.posts.every((p) => p.json.type === "verification")).toBe(true);
  });

  it("refuses an 11th subscription for one user with -32025", async () => {
    const carol = await joined(alice, "member");
    for (let n = 0; n < 10; n++) await subscribed(carol, hookUrl(`c${n}`), newSecret());
    const eleventh = hookUrl("c10");
    net.lookups = [];
    expectError(await subscribe(carol, { url: eleventh, secret: newSecret() }), -32025, { limit: "subscriptions_per_user", max: 10 });
    // BUGS.md 4: refused before any network work: no DNS lookup, no verification POST.
    expect(net.lookups).toEqual([]);
    expect(net.postsTo(eleventh)).toEqual([]);
    // Another member of the same company is unaffected.
    await subscribed(bob, hookUrl("bob"), newSecret());
  });

  it("limits subscribe and unsubscribe calls to 30 a minute per user, before any network work (BUGS.md 4)", async () => {
    const heidi = await joined(alice, "member");
    const { stub, owner } = userState(heidi);
    for (let n = 0; n < 30; n++) await stub.hitWriteLimit(owner, 30, 60_000, Date.now(), "event-subscriptions");
    const url = hookUrl("limited");
    net.lookups = [];
    const reply = await subscribe(heidi, { url, secret: newSecret() });
    expectError(reply, -32025);
    expect(reply.error!.data).toMatchObject({ limit: "subscription_requests_per_minute", max: 30, retryAfterMs: expect.any(Number) });
    expectError(await unsubscribe(heidi, url), -32025);
    expect(net.lookups).toEqual([]);
    expect(net.posts).toEqual([]);
    // Its own window: the write tools' allowance is untouched...
    expect(await stub.hitWriteLimit(owner, 20, 60_000)).toMatchObject({ ok: true, allowed: true, used: 1 });
    // ...and another user's subscribe still works.
    await subscribed(bob, hookUrl("not-limited"), newSecret());
  });

  it("re-checks the caller after verification: someone removed meanwhile isn't subscribed (BUGS.md 4)", async () => {
    const frank = await joined(alice, "member");
    const url = hookUrl("frank");
    // Frank is removed while his endpoint is answering the verification POST.
    net.onVerify.set(new URL(url).host, async () => {
      await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(alice.orgId, frank.userId).run();
    });
    expectError(await subscribe(frank, { url, secret: newSecret() }), -32024);
    expect(net.postsTo(url).map((p) => p.json.type)).toEqual(["verification"]);
    expect((await hubState(alice.orgId)).subscriptions.filter((s) => s.userId === frank.userId)).toEqual([]);
  });

  it("one endpoint written several ways is one subscription, and unsubscribe finds it by any spelling (BUGS.md 5)", async () => {
    const host = `canon-${unique()}.example.com`;
    const secret = newSecret();
    const id = await subscribed(alice, `https://${host.toUpperCase()}:443/cb`, secret);
    for (const spelling of [`https://${host}/cb`, `https://${host}./cb`, `https://${host}/cb#top`]) {
      const again = await subscribe(alice, { url: spelling, secret });
      expect(again.error, spelling).toBeUndefined();
      expect(again.result!.id, spelling).toBe(id);
    }
    const mine = (await hubState(alice.orgId)).subscriptions.filter((s) => s.url.includes(host));
    expect(mine.map((s) => s.url)).toEqual([`https://${host}/cb`]);
    // Verified once: the later spellings found the same (user, URL) verification.
    expect(net.posts.filter((p) => p.host === host && p.json.type === "verification")).toHaveLength(1);
    expect((await unsubscribe(alice, `https://${host.toUpperCase()}./cb`)).error).toBeUndefined();
    expect((await hubState(alice.orgId)).subscriptions.filter((s) => s.url.includes(host))).toEqual([]);
    expectError(await unsubscribe(alice, "not a url"), -32602);
  });
});

// ================================================================ webhooks: delivery

describe("delivery: outbox -> hub relay -> queue -> consumer -> signed POST", () => {
  it("delivers a new order end to end, once, signed, to the right subscriber only", async () => {
    const [orderUrl, thresholdUrl] = [hookUrl("orders"), hookUrl("targets")];
    const secret = newSecret();
    const aliceId = await subscribed(alice, orderUrl, secret);
    const bobId = await subscribed(bob, thresholdUrl, newSecret(), THRESHOLD_REACHED);
    net.posts = [];
    sentMessages();

    const orderNo = await order(alice, catalogA);
    await relay(alice.orgId);
    const [stored] = (await storedEvents(alice)).slice(-1);
    const messages = sentMessages();
    expect(messages).toHaveLength(1); // bob subscribed to the other event: nothing for him
    const [message] = messages as [DeliverMessage];
    expect(message).toEqual({
      v: 1,
      envelope: { orgId: alice.orgId, userId: alice.userId, requestId: expect.stringMatching(/^relay:/) },
      subscriptionId: aliceId,
      seq: stored!.seq,
      webhookId: expect.stringMatching(/^msg_[0-9a-f]{32}$/),
    });
    void bobId;

    expect(await deliver(message, { resolve: net.resolve })).toBe("delivered");
    const [post] = net.postsTo(orderUrl) as [Post];
    expect(post.headers.get("webhook-id")).toBe(message.webhookId);
    expect(post.headers.get("x-mcp-subscription-id")).toBe(aliceId);
    expect(await verifySignature(secret, post)).toBe(true);
    // The body is the stored event, exactly what poll returns for it.
    expect(post.json).toEqual({ eventId: stored!.event_id, name: ORDER_CREATED, timestamp: expect.any(String), data: stored!.data });
    expect(post.json.data).toMatchObject({ orderNo });
    expect(post.body).not.toContain(catalogA.customerEmail);
    expect(net.postsTo(thresholdUrl)).toEqual([]);
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, aliceId)).toMatchObject({ lastError: null, lastDeliveryAt: expect.any(Number) });

    // The relay is idempotent: run again, it sends nothing it already sent.
    await relay(alice.orgId);
    expect(sentMessages()).toEqual([]);
  });

  it("a duplicate delivery is ignored: a redelivered message keeps its webhook-id, and the receiver processes each eventId once", async () => {
    const url = hookUrl("dupes");
    const secret = newSecret();
    const id = await subscribed(alice, url, secret);
    net.posts = [];
    sentMessages();
    await order(alice, catalogA);
    await relay(alice.orgId);
    const [message] = sentMessages() as [DeliverMessage];
    const receiver = new Receiver(secret);

    // The queue delivers the same message twice (at least once delivery), through the Worker's queue() handler.
    const first = await queueBatch([message], { attempts: 1 });
    const second = await queueBatch([message], { attempts: 2 });
    expect(first.result.explicitAcks).toEqual(first.ids);
    expect(second.result.explicitAcks).toEqual(second.ids);
    // A relay retried after a partial send queues the same event again with a NEW webhook-id.
    const requeued: DeliverMessage = { ...message, webhookId: `msg_${unique()}${unique()}` };
    expect(await deliver(requeued, { resolve: net.resolve })).toBe("delivered");

    const posts = net.postsTo(url);
    expect(posts).toHaveLength(3);
    expect(posts[0]!.headers.get("webhook-id")).toBe(message.webhookId);
    expect(posts[1]!.headers.get("webhook-id")).toBe(message.webhookId);
    expect(posts[2]!.headers.get("webhook-id")).toBe(requeued.webhookId);
    expect(new Set(posts.map((p) => p.json.eventId)).size).toBe(1);
    expect(posts.every((p) => p.headers.get("x-mcp-subscription-id") === id)).toBe(true);

    const outcomes = [];
    for (const post of posts) outcomes.push(await receiver.receive(post));
    expect(outcomes).toEqual(["processed", "duplicate", "duplicate"]);
    expect(receiver.processed).toHaveLength(1);
    // A forged POST (wrong secret) is refused by the receiver before dedupe.
    expect(await new Receiver(newSecret()).receive(posts[0]!)).toBe("bad_signature");
  });

  it("a company's relay sends only its own events to its own subscribers (shared and enterprise)", async () => {
    const [urlA, urlB, urlE] = [hookUrl("a"), hookUrl("b"), hookUrl("e")];
    const [idA, idB, idE] = [await subscribed(alice, urlA, newSecret()), await subscribed(bAdmin, urlB, newSecret()), await subscribed(eAdmin, urlE, newSecret())];
    sentMessages();

    const aOrder = await order(alice, catalogA);
    await Promise.all([relay(alice.orgId), relay(bAdmin.orgId), relay(eAdmin.orgId)]);
    const afterA = sentMessages();
    expect(afterA.map((m) => [m.envelope.orgId, m.subscriptionId])).toEqual([[alice.orgId, idA]]);

    const eOrder = await order(eAdmin, catalogE);
    await Promise.all([relay(alice.orgId), relay(bAdmin.orgId), relay(eAdmin.orgId)]);
    const afterE = sentMessages();
    expect(afterE.map((m) => [m.envelope.orgId, m.subscriptionId])).toEqual([[eAdmin.orgId, idE]]);
    expect(await deliver(afterE[0]!, { resolve: net.resolve })).toBe("delivered");
    expect((net.postsTo(urlE).at(-1)!.json.data as { orderNo: string }).orderNo).toBe(eOrder);
    expect(net.postsTo(urlB).filter((p) => p.json.type !== "verification")).toEqual([]);
    expect(net.postsTo(urlA).filter((p) => p.json.type !== "verification")).toEqual([]);
    void [aOrder, idB];
  });

  it("a forged message can't send another company's event, or use another user's subscription", async () => {
    const url = hookUrl("forged");
    const id = await subscribed(alice, url, newSecret());
    const thresholdId = await subscribed(alice, hookUrl("forged-t"), newSecret(), THRESHOLD_REACHED);
    await order(alice, catalogA);
    await order(bAdmin, catalogB);
    const [aEvent] = (await storedEvents(alice)).slice(-1);
    const [bEvent] = (await storedEvents(bAdmin)).slice(-1);
    net.posts = [];
    const base: DeliverMessage = { v: 1, envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "forged" }, subscriptionId: id, seq: aEvent!.seq, webhookId: "msg_forged0001" };

    expect(await deliver({ ...base, envelope: { ...base.envelope, userId: bob.userId } }, { resolve: net.resolve })).toBe("no_subscription");
    expect(await deliver({ ...base, envelope: { ...base.envelope, orgId: bAdmin.orgId } }, { resolve: net.resolve })).toBe("no_subscription");
    // B's event, named in a message for A's subscription: A's transaction can't see it.
    expect(await deliver({ ...base, seq: bEvent!.seq }, { resolve: net.resolve })).toBe("event_missing");
    // An order.created position for a threshold subscription: the names must match.
    expect(await deliver({ ...base, subscriptionId: thresholdId }, { resolve: net.resolve })).toBe("event_missing");
    // A message carrying its own payload is refused before anything is read.
    expect(await deliver({ ...base, data: { orderNo: "INV-FAKE" } }, { resolve: net.resolve })).toBe("invalid_message");
    expect(net.posts).toEqual([]);
  });

  it("an expired subscription receives nothing", async () => {
    const url = hookUrl("expired");
    const id = await subscribed(alice, url, newSecret());
    await order(alice, catalogA);
    const [event] = (await storedEvents(alice)).slice(-1);
    await runInDurableObject(hubOf(alice.orgId).stub, async (_: EventHub, state) => {
      const stored = state.storage.kv.get<Subscription>(`sub:${id}`)!;
      state.storage.kv.put(`sub:${id}`, { ...stored, expiresAt: Date.now() - 1 });
    });
    net.posts = [];
    const message: DeliverMessage = { v: 1, envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "r" }, subscriptionId: id, seq: event!.seq, webhookId: "msg_expired01" };
    expect(await deliver(message, { resolve: net.resolve })).toBe("no_subscription");
    expect(net.posts).toEqual([]);
  });

  it("re-checks the URL before every POST: a name that now points inside a network gets nothing", async () => {
    const url = hookUrl("rebind");
    const id = await subscribed(alice, url, newSecret());
    await order(alice, catalogA);
    const [event] = (await storedEvents(alice)).slice(-1);
    net.posts = [];
    net.dns.set(new URL(url).host, ["169.254.169.254"]); // DNS changed since subscribe time
    const message: DeliverMessage = { v: 1, envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "r" }, subscriptionId: id, seq: event!.seq, webhookId: "msg_rebind01" };
    expect(await deliver(message, { resolve: net.resolve })).toBe("url_refused");
    expect(net.posts).toEqual([]);
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, id)).toMatchObject({ lastError: "connection_refused", failedSince: expect.any(Number) });
  });

  it("retries when DNS itself fails, instead of dropping the event (BUGS.md 2)", async () => {
    const url = hookUrl("dnsdown");
    const id = await subscribed(alice, url, newSecret());
    await order(alice, catalogA);
    const [event] = (await storedEvents(alice)).slice(-1);
    const message: DeliverMessage = { v: 1, envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "r" }, subscriptionId: id, seq: event!.seq, webhookId: "msg_dnsdown01" };
    const host = new URL(url).host;
    net.dnsDown.add(host); // the resolver answers 503
    const failed = await queueBatch([message]);
    expect(failed.result.retryMessages.map((m) => m.msgId)).toEqual(failed.ids);
    expect(failed.result.explicitAcks).toEqual([]);
    expect(net.postsTo(url).filter((p) => p.json.type !== "verification")).toEqual([]);
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, id)).toMatchObject({ lastError: "connection_refused" });
    // DNS is back: the retry delivers.
    net.dnsDown.delete(host);
    const retried = await queueBatch([message], { attempts: 2 });
    expect(retried.result.explicitAcks).toEqual(retried.ids);
    expect(net.postsTo(url).filter((p) => p.json.eventId === event!.event_id)).toHaveLength(1);
  });

  it("retries a failing endpoint with growing delays, never retries a 413, and the dead-letter queue records the failure", async () => {
    const [flaky, tooBig] = [hookUrl("flaky"), hookUrl("toobig")];
    const flakyId = await subscribed(alice, flaky, newSecret());
    const bigId = await subscribed(alice, tooBig, newSecret());
    net.status.set(new URL(flaky).host, 500);
    net.status.set(new URL(tooBig).host, 413);
    await order(alice, catalogA);
    const [event] = (await storedEvents(alice)).slice(-1);
    const message = (subscriptionId: string): DeliverMessage => ({
      v: 1,
      envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "r" },
      subscriptionId,
      seq: event!.seq,
      webhookId: `msg_${subscriptionId.slice(4, 20)}`,
    });

    // A 5xx is retried (the consumer asks for 10 s, 30 s, 90 s, ... between attempts).
    const firstTry = await queueBatch([message(flakyId)], { attempts: 1 });
    expect(firstTry.result.retryMessages.map((m) => m.msgId)).toEqual(firstTry.ids);
    expect(firstTry.result.explicitAcks).toEqual([]);
    const thirdTry = await queueBatch([message(flakyId)], { attempts: 3 });
    expect(thirdTry.result.retryMessages.map((m) => m.msgId)).toEqual(thirdTry.ids);
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, flakyId)).toMatchObject({ lastError: "http_5xx" });

    const big = await queueBatch([message(bigId)]);
    expect(big.result.explicitAcks).toEqual(big.ids); // a 413 is final
    expect(big.result.retryMessages).toEqual([]);
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, bigId)).toMatchObject({ lastError: "http_4xx" });

    const before = net.posts.length;
    const dead = await queueBatch([message(flakyId)], { queue: EVENTS_DLQ });
    expect(dead.result.explicitAcks).toEqual(dead.ids);
    expect(net.posts.length).toBe(before); // the DLQ never POSTs
    expect(await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, flakyId)).toMatchObject({ lastError: "http_5xx", failedSince: expect.any(Number) });
  });
});

// ================================================================ the relay keeps going

describe("the hub's relay never stalls", () => {
  /** A subscription of Alice's put straight into the hub, at a chosen position. */
  async function placed(relayedSeq: string): Promise<string> {
    const id = `sub_relay${unique()}${unique()}`;
    const saved = await hubOf(alice.orgId).stub.upsert(alice.orgId, {
      id,
      userId: alice.userId,
      name: ORDER_CREATED,
      args: "{}",
      url: hookUrl("relay"),
      secret: newSecret(),
      expiresAt: Date.now() + 3_600_000,
      relayedSeq,
    });
    expect(saved.ok).toBe(true);
    return id;
  }
  const positionOf = async (id: string) => (await hubOf(alice.orgId).stub.find(alice.orgId, alice.userId, id))!.relayedSeq;

  it("a position ahead of the outbox (the company moved database) restarts from the head, and new events flow again (BUGS.md 6)", async () => {
    const id = await placed("900000000000"); // far past anything this database has
    await hubOf(alice.orgId).stub.ensureRelay(alice.orgId);
    await relay(alice.orgId);
    const head = (await storedEvents(alice)).at(-1)?.seq ?? "0";
    expect(await positionOf(id)).toBe(head);

    sentMessages();
    await order(alice, catalogA);
    await relay(alice.orgId);
    const [event] = (await storedEvents(alice)).slice(-1);
    expect(sentMessages().filter((m) => m.subscriptionId === id).map((m) => m.seq)).toEqual([event!.seq]);
    expect(await positionOf(id)).toBe(event!.seq);
  });

  it("a nudge that arrives while the relay runs isn't overwritten: the relay runs again at once (BUGS.md 7)", async () => {
    // The event exists before the subscription, so creating it nudged nobody.
    await order(alice, catalogA);
    const [event] = (await storedEvents(alice)).slice(-1);
    await placed((BigInt(event!.seq) - 1n).toString());
    await runInDurableObject(hubOf(alice.orgId).stub, async (hub: EventHub, state) => {
      await state.storage.deleteAlarm();
      const running = hub.alarm();
      await hub.nudge(alice.orgId); // arrives while the relay is waiting on the database
      await running;
      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeLessThanOrEqual(Date.now()); // due now, not in a minute
    });
  });

  it("a relay that fails (the queue is down) keeps its alarm and loses nothing (BUGS.md 7)", async () => {
    await order(alice, catalogA);
    const [event] = (await storedEvents(alice)).slice(-1);
    const before = (BigInt(event!.seq) - 1n).toString();
    const id = await placed(before);
    sent.mockRejectedValueOnce(new Error("queue unavailable"));
    await runInDurableObject(hubOf(alice.orgId).stub, async (hub: EventHub, state) => {
      await state.storage.deleteAlarm();
      await expect(hub.alarm()).resolves.toBeUndefined();
      expect(await state.storage.getAlarm()).not.toBeNull(); // the safety net is still set
    });
    expect(await positionOf(id)).toBe(before); // nothing was sent, so the position didn't move
    sentMessages();
    await runInDurableObject(hubOf(alice.orgId).stub, (hub: EventHub) => hub.alarm());
    expect(sentMessages().filter((m) => m.subscriptionId === id).map((m) => m.seq)).toEqual([event!.seq]);
  });
});

// ================================================================ authority at run time

describe("authority at run time: the subscriber is re-checked before every delivery", () => {
  it("remove_member ends all the removed person's subscriptions at once, and tells each endpoint, signed (BUGS.md 10)", async () => {
    const dave = await joined(alice, "member");
    const [url1, url2, aliceUrl] = [hookUrl("dave1"), hookUrl("dave2"), hookUrl("alice")];
    const [oldSecret1, secret1, secret2] = [newSecret(), newSecret(), newSecret()];
    const daveId1 = await subscribed(dave, url1, oldSecret1);
    expect(await subscribed(dave, url1, secret1)).toBe(daveId1); // a refresh that rotates the secret
    const daveId2 = await subscribed(dave, url2, secret2, THRESHOLD_REACHED);
    const aliceId = await subscribed(alice, aliceUrl, newSecret());
    sentMessages();
    await order(alice, catalogA);
    await relay(alice.orgId);
    const messages = sentMessages();
    const forDave = messages.find((m) => m.subscriptionId === daveId1)!;
    const forAlice = messages.find((m) => m.subscriptionId === aliceId)!;
    expect(forDave).toBeDefined();

    // Dave is removed after the relay queued his delivery, before the consumer runs it.
    net.posts = [];
    await callOk("remove_member", { email: dave.email }, alice);

    // remove_member told each of Dave's endpoints once, at once; no event was sent.
    expect(net.posts.map((p) => p.url).sort()).toEqual([url1, url2].sort());
    for (const [url, secret, id] of [[url1, secret1, daveId1], [url2, secret2, daveId2]] as const) {
      const [post] = net.postsTo(url) as [Post];
      expect(post.json).toEqual({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: expect.stringContaining("no longer a member") } } });
      expect(post.headers.get("x-mcp-subscription-id")).toBe(id);
      expect(post.headers.get("webhook-id")).toMatch(/^msg_terminated_/);
      expect(await verifySignature(secret, post)).toBe(true);
      expect(post.body).not.toContain("orderNo");
    }
    // During the rotation's grace hour, the old secret verifies the "terminated" envelope too.
    expect(await verifySignature(oldSecret1, net.postsTo(url1)[0]!)).toBe(true);
    const left = (await hubState(alice.orgId)).subscriptions;
    expect(left.filter((s) => s.userId === dave.userId)).toEqual([]);
    expect(left.map((s) => s.id)).toContain(aliceId);

    // What was still queued for Dave finds no subscription, and Alice's delivery is unaffected.
    net.posts = [];
    expect(await deliver(forDave, { resolve: net.resolve })).toBe("no_subscription");
    expect(net.posts).toEqual([]);
    expect(await deliver(forAlice, { resolve: net.resolve })).toBe("delivered");
    // And Dave's old token can't poll or subscribe any more.
    await expect(poll(dave, { cursor: null })).rejects.toThrow("HTTP 403");
  });

  it("a subscriber removed some other way is caught by the consumer: only signed 'terminated' envelopes, and all their subscriptions end", async () => {
    const gina = await joined(alice, "member");
    const [url1, url2] = [hookUrl("gina1"), hookUrl("gina2")];
    const [secret1, secret2] = [newSecret(), newSecret()];
    const id1 = await subscribed(gina, url1, secret1);
    const id2 = await subscribed(gina, url2, secret2, THRESHOLD_REACHED);
    await order(alice, catalogA);
    const [event] = (await storedEvents(alice)).slice(-1);
    const message: DeliverMessage = { v: 1, envelope: { orgId: alice.orgId, userId: gina.userId, requestId: "r" }, subscriptionId: id1, seq: event!.seq, webhookId: "msg_removed01" };

    // Removed without remove_member (say, in the auth database directly): the hub still holds her subscriptions.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(alice.orgId, gina.userId).run();
    net.posts = [];
    expect(await deliver(message, { resolve: net.resolve })).toBe("subscriber_removed");
    expect(net.posts.map((p) => p.url).sort()).toEqual([url1, url2].sort());
    for (const [url, secret, id] of [[url1, secret1, id1], [url2, secret2, id2]] as const) {
      const [post] = net.postsTo(url) as [Post];
      expect(post.json).toMatchObject({ type: "terminated", error: { code: -32024, data: { reason: expect.stringContaining("no longer a member") } } });
      expect(post.headers.get("x-mcp-subscription-id")).toBe(id);
      expect(await verifySignature(secret, post)).toBe(true);
      expect(post.body).not.toContain("orderNo");
    }
    expect((await hubState(alice.orgId)).subscriptions.filter((s) => s.userId === gina.userId)).toEqual([]);
  });

  it("a demoted subscriber loses only the subscriptions their new role may not receive (BUGS.md 10)", async () => {
    const erin = await joined(alice, "admin");
    const [url, thresholdUrl] = [hookUrl("erin"), hookUrl("erin-t")];
    const secret = newSecret();
    const id = await subscribed(erin, url, secret);
    const thresholdId = await subscribed(erin, thresholdUrl, newSecret(), THRESHOLD_REACHED);
    await order(alice, catalogA);
    const [event] = (await storedEvents(alice)).slice(-1);
    const message: DeliverMessage = { v: 1, envelope: { orgId: alice.orgId, userId: erin.userId, requestId: "r" }, subscriptionId: id, seq: event!.seq, webhookId: "msg_demoted01" };

    // Both roles may receive order.created today. To prove the role check, make it admin-only for this test.
    const receivers = RECEIVERS as Record<string, readonly Role[]>;
    const original = receivers[ORDER_CREATED]!;
    receivers[ORDER_CREATED] = ["admin"];
    try {
      net.posts = [];
      expect(await deliver(message, { resolve: net.resolve })).toBe("delivered"); // still an admin
      await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(alice.orgId, erin.userId).run();
      net.posts = [];
      expect(await deliver({ ...message, webhookId: "msg_demoted02" }, { resolve: net.resolve })).toBe("subscriber_removed");
      const [post] = net.postsTo(url) as [Post];
      expect(post.json).toMatchObject({ type: "terminated", error: { code: -32024, data: { reason: expect.stringContaining("role can no longer receive") } } });
      expect(net.posts).toHaveLength(1); // only the order.created endpoint is told
      expect(await hubOf(alice.orgId).stub.find(alice.orgId, erin.userId, id)).toBeNull();
      // A member may still receive sales.threshold_reached, so that subscription carries on.
      expect(await hubOf(alice.orgId).stub.find(alice.orgId, erin.userId, thresholdId)).toMatchObject({ id: thresholdId, url: thresholdUrl });
    } finally {
      receivers[ORDER_CREATED] = original;
    }
  });
});
