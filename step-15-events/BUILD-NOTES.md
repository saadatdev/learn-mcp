# Step 15 build notes (for the tester)

These notes describe what was built in `step-15-events/`: what each new file does, the security rules your tests should prove, the edge cases, and the README prompts left for you. The copied step 14 suite was kept green. This step's **new** tests, the CI workflow and the NOTES/TENANCY/HANDOFF write-ups are yours.

## What the build covers

| README prompt | Status |
| --- | --- |
| 1. Copy step 14 | Done |
| 2. Plan | Done |
| 3. Define the events | Done |
| 4. Emit them: outbox, queue, subscriptions, webhook URL checks | Done |
| 5. Event → task and widget | Done |
| 6. The `list_recent_events` fallback | Built |
| 6. Its tests, the deploy and the trigger-and-confirm plan | **Left for you** |

Prompt 4 also asks for the subscription-storage trade-off in **`NOTES.md`**. It is written below, under [Design decision](#design-decision-where-subscriptions-live), for the learner to copy across in their own words.

### Starting point

- Step 15 was copied from the **committed** step 14 (commit `0260695`).
- The step 14 tester's uncommitted edits were **not** copied: `test/mcp.ts`, `test/query-check.test.ts`, `test/sales-sql.test.ts` and the new `test/task-mapping.test.ts`.

### Resources and data

- **Cloudflare resources**, all named `learn-mcp-step-15-*`:
  - D1 `learn-mcp-step-15-auth`, migrations applied locally and remotely
  - KV `learn-mcp-step-15-cache`
  - queues `…-order-imports` and `…-order-imports-dlq`
  - queues `…-events` and `…-events-dlq` (new)
  - Hyperdrive `learn-mcp-step-15` and `…-enterprise`: verify-full, the uploaded CA, caching disabled
- **Neon:** migration `0015_events.sql` is applied to all four step-15 branches, shared and enterprise, `step-15` and `step-15-dev`. The connector passwords are set on all four, with no BYPASSRLS.
- **Created on deploy:** the Workflow, and the new Durable Object class `EventHub`.

Nothing was committed, pushed or deployed.

## The Events extension in one paragraph

This step implements `io.modelcontextprotocol/events` (Beta, SEP-3415). The spec is in the [ext-events repo](https://github.com/modelcontextprotocol/ext-events), at `specification/beta/events/events.mdx`.

- **Discovery:** the client calls `events/list` to find the event types.
- **Three delivery modes:**
  - **poll**: `events/poll` with a cursor
  - **push**: `events/stream`, held open
  - **webhook**: `events/subscribe` with a URL and a `whsec_` secret. The server POSTs signed deliveries to the URL, and the client refreshes before `refreshBefore`. `events/unsubscribe` ends one.
- **Error codes:**
  - -32023 NotFound (`data.kind` is `event` or `subscription`)
  - -32024 Forbidden
  - -32025 ResourceExhausted
  - -32026 Unsupported
  - -32027 CallbackEndpointError

The [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) lists **no Events support in Claude** and webhook-only support in ChatGPT. Check it again before testing.

## What this server offers

| | |
| --- | --- |
| Event types | `order.created`, `sales.threshold_reached` |
| Delivery | `["poll", "webhook"]`. **No push**: a stateless Worker doesn't hold a request open, so `events/stream` answers -32026 `{ feature: "delivery", value: "push" }`. |
| Subscription arguments | None: `inputSchema` is a closed empty object. Any argument gives InvalidParams. |
| Capability | `extensions["io.modelcontextprotocol/events"] = {}` (no `listChanged`) |
| Fallback tool | `list_recent_events` |

### The two events

**`order.created`** is written by `createOrder`, so `create_order`, the order form and `submit_draft` all emit it. It is not written when a `submit_draft` retry returns the order that was already saved.

| Field | Meaning |
| --- | --- |
| `orderNo` | The order number, such as INV-1042 |
| `orderDate` | YYYY-MM-DD |
| `customerName` | The customer's name, at most 200 characters |
| `total` | The order total |
| `lines` | How many products are on the order |

There is **no** email, city, phone or address.

**`sales.threshold_reached`** is written in the same transaction when an order takes its month's sales from below the company's `monthly_revenue_target` (the step 10 playbook, set with `update_company_playbook`) to at or above it.

| Field | Meaning |
| --- | --- |
| `month` | YYYY-MM |
| `total` | The month's sales right after the crossing order |
| `threshold` | The target |
| `orderNo` | The order that crossed it |

It is sent at most once per (company, month, target value), through a unique `dedupe_key`. Changing the target lets the new one fire too.

## New and changed files

| File | What it does |
| --- | --- |
| `db/migrations/0015_events.sql` | The `events` outbox table, described below. |
| `src/events/catalog.ts` | The event names and Zod payload schemas (`z.toJSONSchema` gives `payloadSchema`), descriptions, `NEXT_STEP` hints (prompt 5), `RECEIVERS` (who may receive each event), `DELIVERY`, the cursor format `c1.<seq>`, `RETENTION_DAYS = 30`, and the batch and poll defaults. |
| `src/events/outbox.ts` | `emitOrderEvents`, which runs inside the order's transaction: it takes the per-company `events:<org>` advisory lock, inserts with `ON CONFLICT (org_id, dedupe_key) DO NOTHING`, and computes the threshold crossing. Also the reads: `readAfter` (poll: one statement returns head, skipped and page), `headPosition`, `readRecent`, `readForRelay` and `readOne`. |
| `src/events/handlers.ts` | `registerEvents`: the `events/list`, `poll`, `stream`, `subscribe` and `unsubscribe` handlers, plus the capability. Also the TTL grant, the derived subscription id and the error codes. |
| `src/events/hub.ts` | The `EventHub` Durable Object, one per company (`org:<orgId>`). It holds the company's webhook subscriptions and runs the relay from the outbox to the `EVENTS` queue on its alarm. |
| `src/events/messages.ts` | The queue names and the strict `deliverMessageSchema`: `{ v, envelope, subscriptionId, seq, webhookId }`. |
| `src/events/consumer.ts` | The events queue consumer: one webhook delivery per message, with every check re-run (below). The dead-letter queue records the failure on the subscription and stops. |
| `src/events/webhook.ts` | The network side, described below. |
| `src/events/publish.ts` | `nudgeEventHub`: after an order with events commits, wake the hub. It never throws into the order. |
| `src/state/user-state-client.ts` | Adds `eventHub(tenant)`. This file stays the only one that names a Durable Object, so the architecture test's rule holds unchanged. |
| `src/tools/create-order.ts` | `createOrder` calls `emitOrderEvents` inside its transaction, then nudges the hub after COMMIT. Its `tenant` parameter now accepts an optional `userId`, recorded in the outbox row. |
| `src/tools/list-recent-events.ts` | The fallback tool, described below. |
| `src/index.ts` | Exports `EventHub`. The `queue()` handler routes the events queues to `handleEventsQueue`. |
| `src/server.ts` | Registers `list_recent_events` and `registerEvents`. |
| `cloudflare.config.ts` | Step 15 names and IDs, the `EVENTS` queue binding, both events queue consumers, and the `EventHub` Durable Object export. |
| `samples/event-flow.md` | Prompt 5's example flow: a threshold event leads to a chart widget, then to a `generate_sales_report` task or the TaskStatus widget. |

### The outbox table (`0015_events.sql`)

| Column | Meaning |
| --- | --- |
| `seq` | Identity position. One sequence is shared by every company in the database. |
| `event_id` | UUID. Clients deduplicate on it. |
| `name` | Limited by a CHECK to the two event names |
| `occurred_at` | When it happened |
| `data` | The payload, an object of at most 2 KB |
| `dedupe_key` | Unique per company; NULL for events that may repeat |
| `user_id`, `request_id` | The tenant envelope of the request that caused it |

- Row-level security is enabled and forced, with the usual `tenant_isolation` policy.
- `mcp_connector` gets only **SELECT and INSERT**: the outbox is append-only, with no UPDATE or DELETE.
- TRUNCATE is revoked.

### `webhook.ts`

- **`checkCallbackUrl`** accepts a URL only if:
  - it is https on port 443, with no user name or password;
  - its host isn't a local-style name (`localhost`, `.local`, `.internal`, a single label, …);
  - a literal IP address is public, judged against the IANA IPv4 and IPv6 special-purpose ranges, including IPv4-mapped IPv6;
  - for a host name, **every** A and AAAA address from DNS-over-HTTPS (`cloudflare-dns.com`) is public.

  The resolver is injectable for tests: `checkCallbackUrl(url, resolve)` and `deliver(body, { resolve })`.
- **Signing:** Standard Webhooks `sign` (`v1,` base64 HMAC-SHA256 over `id.timestamp.body`), plus validation of `whsec_` secrets (24 to 64 bytes).
- **`post`:**
  - never follows a redirect;
  - times out after 10 seconds;
  - reads at most 4 KB of the answer;
  - makes a fresh timestamp and signature on every attempt;
  - adds the headers `webhook-id`, `webhook-timestamp`, `webhook-signature` and `x-mcp-subscription-id`;
  - signs with the old and new secrets during a rotation;
  - reports a failure only as a category (`connection_refused`, `timeout`, `http_4xx`, `http_5xx`), never the endpoint's own text;
  - doesn't retry a 413.
- **`verifyEndpoint`:** the verification handshake. It POSTs a signed `{ type: "verification", challenge }` and compares the 2xx echo in constant time.

### `list_recent_events`

- **Inputs:** `name?` (one of the two events), `limit?` (1 to 50, default 20), `before?` (a `nextBefore` cursor).
- **Output:** newest first, `{ events: [{ eventId, name, timestamp, data, nextStep }], count, nextBefore, nextStep }`.
- **Reads** the same outbox as `events/poll`, for the last 30 days, the caller's company only.
- **Annotations:** read-only, idempotent. It has an output schema.

## Design decision: where subscriptions live

README prompt 4 asks you to choose, and to explain the choice in `NOTES.md`. The build uses **one Durable Object per company** (`EventHub`, named `org:<orgId>`), not each user's `UserState`.

- **Why:** `sales.threshold_reached` is company-wide. Publishing it means finding every subscriber in the company, and with one object per company that is one read of one object. Per-user objects would need a separate index of who subscribed, and that index would have to stay in step with every subscribe, expiry and removal.
- **The cost:** the hub holds every member's subscriptions, URLs and secrets. Every entry therefore carries its `userId`. Every hub method takes the `orgId` and refuses another company (`isFor`). `remove`, `find` and `terminateUser` also check the user.
- **Threshold state** ("the last threshold sent") is **not** kept in a Durable Object. It is the outbox's unique `dedupe_key`, written in the order's own transaction. This is stronger: it can't disagree with the orders, and a rolled-back order can't consume it.

## Security rules to prove

### Tenant and user scoping

- **The outbox:** every read and write goes through `forTenant` (row-level security on `app.tenant_id`), and every SQL statement also filters `org_id = $1`.
  - Poll, `list_recent_events` and the relay read only the caller's company.
  - A cursor from another company only means "after position N" in **your own** company's rows. It can't reveal another company's events.
- **The hub:** it is named from the verified company only, through `eventHub()` in `user-state-client.ts`. No tool or method takes a company, user or subscription id as input.
  - The subscription id is derived as `sha256(orgId, userId, url, name, args)` and is never accepted as input.
  - `events/unsubscribe` therefore recomputes it from the caller, so you can only ever remove your own subscription.
  - The same URL subscribed by two users, or by one user in two companies, makes two subscriptions.
- **Deliveries:** only to subscribers in the same company. Each queue message carries the tenant envelope `{ orgId, userId: the subscriber, requestId }`. The consumer reads the event from the **outbox, through `forTenant` for that company**, never from the message.
- **Who may receive (`RECEIVERS`):** both events, for both roles (admin and member). The check runs at `events/list`, `events/poll` and `events/subscribe` time, again before every webhook delivery, and in `list_recent_events`.

### What is re-checked at run time (the consumer, before each POST)

1. **The message parses** against the strict schema.
2. **The subscription still exists**, unexpired, for this user in this company (`hub.find`).
3. **The subscriber is still a member**, with a role that may receive the event. This is read from D1 now, through `tenantFromEnvelope`.
   - If not, **all** their subscriptions in that company are terminated (`terminateUser`).
   - Each endpoint gets a signed `{ type: "terminated", error: { code: -32024, … } }`, once, best effort.
4. **The event is read from the outbox** by `seq`, and must match the subscription's event name.
5. **The URL passes `checkCallbackUrl` again**, because DNS may have changed since subscribe time.

### Webhook rules (spec MUSTs implemented)

- `delivery.url` must be https, or the call gets InvalidParams.
- `delivery.secret` must be `whsec_` plus 24 to 64 bytes, or the call gets InvalidParams.
- No delivery is made before the endpoint echoes a challenge. Verification is cached for 24 hours per (company, user, URL hash).
- **Lifetimes:** the default grant is 1 hour. A shorter suggestion is clamped up to 5 minutes; a longer one, or `null` (no expiry), is clamped down to 24 hours. `refreshBefore` is always finite.
- **Limits:** at most 10 subscriptions per user and 100 per company. Beyond that, -32025 with `{ limit, max }`.
- The derived `id` goes in `X-MCP-Subscription-Id` on every POST.
- A `webhook-id` is random, reused across retries of one message, and never derived from `eventId`.

## Edge cases and known limits worth a test

- **A rolled-back order writes no event.** For example, a line insert that fails throws, and the transaction rolls back the events with the order.
- **A failed nudge after COMMIT loses nothing.** The hub's alarm runs every 60 seconds while anyone is subscribed, and reads the outbox from each subscription's position.
- **Ordering:** all outbox inserts of one company take `pg_advisory_xact_lock(hashtext('events:' || org))` before their `seq` is drawn. So `seq > cursor` never skips an event that commits late. Any **new** code that inserts into `events` must call the same helper (`insertEvent` in `outbox.ts`).
- **Polls:**
  - `cursor: null` (or absent) returns no events and the current head cursor.
  - An unknown cursor format gives InvalidParams.
  - A cursor ahead of the head (for example after a company moves database) returns `truncated: true` and the head.
  - `maxAgeMs` and the 30-day retention set a floor. Events older than it are skipped with `truncated: true`.
  - `hasMore: true` comes with `nextPollMs: 0`.
  - When there is nothing more, the cursor advances to the head, so it moves in quiet periods.
- **Duplicate deliveries:**
  - A queue redelivery reuses the same `webhook-id`.
  - A hub alarm retried after a partial send can queue an event again **with a new `webhook-id`**. The `eventId` stays the same, so the receiver deduplicates on `eventId` per subscription, as the spec says.
- **Threshold:**
  - It fires only on the crossing order. An order exactly at the target counts as reached.
  - A target of 0 or none means no threshold events.
  - Bulk imports insert orders without events: they can cross the target silently, and a later `create_order` won't fire it for that month.
  - An order dated in a past month can fire that month's threshold.
- **Webhook replay isn't supported.** `events/subscribe` always starts from now and returns `cursor: null`, and deliveries carry no cursor. Poll supports full replay. This is a deviation from a SHOULD (keep cursors consistent per event type), recorded here.
- **The DNS-rebinding window remains:** a Worker's `fetch` resolves the name again itself, so the connection can't be pinned to the checked address. The re-check right before each POST keeps the window to milliseconds.
- **Not implemented:**
  - delivery suspension (`deliveryStatus.active` is always true)
  - `gap` envelopes
  - push (`events/stream` answers -32026)

## Existing tests changed

Only expectations the new code changed were updated:

- `test/data-matrix.test.ts`: `public.events` is added to the table list (every table with an `org_id` must be), with a probe insert for the cross-company write check.
- `test/roles.test.ts`: `public.events` is added with `INSERT` and `SELECT`, the connector's only rights on it.
- `test/tool-list.test.ts`: `list_recent_events` is added to the names list, to `EXPECTED_ANNOTATIONS` (read-only) and to `ARGUMENTS` (`{}`).

After these changes, `npm run typecheck` passes and `npm test` passes: 48 files and 935 tests (930 before, plus the parameterised cases for the new table and tool), in about 6 minutes against test pair A.

## Left for you

1. **Tenant isolation:**
   - one company never receives another company's events through `events/poll`, `list_recent_events` or a webhook delivery;
   - a cursor taken from company A, used by company B, shows only B's events;
   - test the shared tier and the enterprise tier.
2. **Duplicate delivery is ignored:** the same `eventId` arriving twice on one subscription is processed once by a receiver, and a redelivered queue message keeps its `webhook-id`.
3. **The outbox:**
   - a rolled-back order writes no event;
   - a threshold fires exactly once per month and target;
   - the payload has no contact details.
4. **Authority at run time:** remove (or demote) a subscriber, then process a delivery. It must terminate their subscriptions and send nothing but the `terminated` envelope.
5. **Webhook security:**
   - `checkCallbackUrl` cases: http, a private IPv4 or IPv6 address, `::ffff:127.0.0.1`, `localhost`, a host resolving to a mix of public and private addresses, a port other than 443, credentials in the URL;
   - redirects are not followed;
   - verification fails on a wrong echo;
   - the secret format is enforced;
   - the subscription limits;
   - unsubscribe only removes your own subscription.
6. **The protocol:**
   - `events/list` shape;
   - the poll cursor rules;
   - -32023 for an unknown name;
   - -32026 for `events/stream`;
   - InvalidParams for arguments;
   - `list_recent_events` paging with `before`.
7. **Architecture rules (`test/for-tenant-only.test.ts`):** consider adding one so that only `src/events/hub.ts` may send to `env.EVENTS`, and only `src/events/outbox.ts` may write to `events`.
8. **The rest:** the CI workflow, the deploy (the learner does it), a way to trigger each event and confirm it arrived, and the `NOTES.md` (including the trade-off above), `TENANCY.md` and HANDOFF entries.

### Tips for the tests

- Outbound `fetch` (DNS-over-HTTPS and the webhook POSTs): inject `resolve`, and mock `fetch` as `test/cimd-fetch.test.ts` does.
- Queue consumer: call `deliver(body, { resolve })` directly.
- Hub: reach it through `eventHub({ orgId }).stub`.
- `events/*` requests go through the `rpc(...)` helper in `test/mcp.ts`. The extension doesn't require the client to declare it.

## Commands

Run these from `step-15-events/`. `.env.neon` points at test pair A. Don't run them while a GitHub Actions run is in progress on the repo.

```bash
npm run typecheck   # build (skills + widgets), cf workers types, tsc, tsc -p widgets
npm test            # the full suite in the Workers runtime (about 5 to 7 minutes); pretest builds first
npx vitest run test/tool-list.test.ts   # one file
npm run db:migrate:all                  # migrations on the step-15 branches (already applied)
```

The Miniflare lines "Engine was never started" and "instance.not_found" in the output are noise from Workflow instances that tests never start. They are not failures.
