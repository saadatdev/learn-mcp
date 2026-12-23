Live MCP URL: https://learn-mcp-step-15.saadat-mcp.workers.dev/mcp

# Step 15 notes: events

[HANDOFF.md](HANDOFF.md) has the exact PowerShell deploy and seed commands, the two client test prompts and the screenshot list. [TENANCY.md](TENANCY.md) has the isolation record, including step 15's events section and planted bugs 13 to 15. [BUILD-NOTES.md](BUILD-NOTES.md) describes what was built and why.

## Databases and resources

| What | Name / ID | Notes |
|---|---|---|
| Worker | `learn-mcp-step-15` | built with Vite, configured in `cloudflare.config.ts`, deployed with `cf deploy` |
| Events queues (new) | `learn-mcp-step-15-events` → `EVENTS`; `learn-mcp-step-15-events-dlq` | one message per (event, webhook subscription); 4 retries, then the DLQ records the failure on the subscription |
| Durable Object (new) | `exports.EventHub` (SQLite storage), one per company, named `org:<orgId>` | the company's webhook subscriptions, and the relay from the outbox to the queue |
| Durable Object (step 11) | `exports.UserState` | drafts and write rate limits, unchanged |
| Workflow (step 13) | `learn-mcp-step-15-sales-report` → `SALES_REPORTS` | also the engine behind step 14's Tasks |
| Import queues (step 12) | `learn-mcp-step-15-order-imports` → `ORDER_IMPORTS`; `…-order-imports-dlq` | |
| D1 (sign-in, tenant registry) | `learn-mcp-step-15-auth` (`7c160c7b-e27e-4248-bfb0-81b41825da78`) → `AUTH_DB` | |
| Shared business database | Neon `stockroom-shared-2`, branches `step-15` and `step-15-dev` | `0015_events.sql` applied: the `events` outbox |
| Dedicated (enterprise) database | Neon `stockroom-enterprise-2`, branches `step-15` and `step-15-dev` | `0015_events.sql` applied |
| Hyperdrive | `learn-mcp-step-15` (`e49e3c0c…`) → `HYPERDRIVE`; `learn-mcp-step-15-enterprise` (`7e8b2be7…`) → `HYPERDRIVE_ENTERPRISE` | `mcp_connector`, verify-full, caching off |
| KV (settings cache) | `f94229b27cfd4288989644e620f2b498` → `CACHE` | |

## The Events extension and client support

This server implements `io.modelcontextprotocol/events` (Beta, SEP-3415): `events/list`, `events/poll`, `events/subscribe` and `events/unsubscribe` (webhooks), and `events/stream`, which answers -32026 because a stateless Worker doesn't hold a request open for push. Two events: `order.created` and `sales.threshold_reached` (a month's sales crossing the company's monthly revenue target from `update_company_playbook`).

**Client support**, from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked on 2026-12-12 (the page shows no "last updated" date):

- **Claude (claude.ai, Claude Desktop, Claude Code): no Events support.** The Events cell is empty for all three. So in Claude the events are seen through the fallback tool, `list_recent_events`, which reads the same outbox and returns the same `eventId`s.
- **ChatGPT: webhook delivery only.** ChatGPT is listed for webhook, not poll or push. This server offers webhook, so ChatGPT may subscribe on its own; if it doesn't, `list_recent_events` works there too.
- The matrix also lists no Claude or ChatGPT support for Tasks (step 14) yet.

## Where subscriptions live: the trade-off

I keep webhook subscriptions in **one Durable Object per company** (`EventHub`, named `org:<orgId>` from the verified company), not in each user's step 11 `UserState`.

- **Why per company:** `sales.threshold_reached` is about the whole company. To publish it, the server has to find every subscriber in that company. With one object per company that is one read of one object, and the same object runs the relay from the outbox. With per-user objects I would need a separate list of who subscribed, and keep it in step with every subscribe, refresh, expiry and removal. That list would be one more thing that can drift.
- **What it costs:** that one object holds every member's subscriptions, including their URLs and signing secrets. So it has to be careful about people as well as companies:
  - every subscription records its `userId`;
  - every call states its company, and the object refuses another one (`isFor`);
  - `find`, `remove` and `terminateUser` also check the user;
  - the subscription id is derived from (company, user, URL, event, arguments) and never accepted as input, so you can only unsubscribe your own.
- **Threshold state** ("this month's target was already announced") is **not** in a Durable Object. It is the outbox's unique `dedupe_key`, written in the order's own transaction. It can't disagree with the orders, and a rolled-back order can't use it up.
- **Limits:** 10 subscriptions per user and 100 per company, so one user can't fill the company's object.

## Testing

- **Step 14's `tasks/update` fix** was ported into this step: `src/tasks/protocol.ts` and `src/tasks/report-tasks.ts`, copied from step 14 (the only `src/` changes in the test phase). Step 14's tester tests came with it: `test/report-tasks.test.ts`, `test/task-mapping.test.ts`, and the helper and SQL-list updates in `test/mcp.ts`, `test/oauth.ts`, `test/query-check.test.ts` and `test/sales-sql.test.ts`.
- **New tests:**
  - `test/events-unit.test.ts` (127 tests): the catalog, webhook address checks, signing, posting, verification and the queue message.
  - `test/events.test.ts` (45 tests): the protocol, the outbox, isolation, subscribe rules, the full relay → queue → consumer → signed POST chain, duplicates, and authority at run time.
- **Duplicate delivery:** a redelivered queue message keeps its `webhook-id`. A relay retry may send the same event with a new `webhook-id` but the same `eventId`. A test receiver that verifies the Standard Webhooks signature and dedupes on `eventId` per subscription processes it once.
- **Isolation:** no company ever sees another's events through `events/poll`, `list_recent_events`, a borrowed cursor, the relay or a forged queue message. This holds on both the shared and the enterprise tier. One user can't remove or overwrite another's subscription.
- **Run-time re-check:** `remove_member` ends a removed person's subscriptions at once, and the consumer catches anyone removed another way. A demoted subscriber loses only the subscriptions to events their new role can't receive. Each ended endpoint gets only a signed `terminated` envelope.
- **Second-AI review:** `BUGS.md` items 1 to 7 and 10 to 12 are fixed, each with a test that fails without it. Items 8, 9 and 13 to 15 are known limitations, with the reasons in `BUGS.md`.
- **Architecture rules** (`test/for-tenant-only.test.ts`): only `src/events/hub.ts` sends to `env.EVENTS`, and only `src/events/outbox.ts` writes `INSERT INTO events`.
- **Planted bugs 13 to 15** are recorded in [TENANCY.md](TENANCY.md). Each turned tests red: 2, 1 and 5 tests. Each was reverted, and the suite is green again.
- **CI:** `.github/workflows/step-15-tests.yml` runs on the `neon-test-branches` group with the `STEP08_*` secrets.
- **Final run:** `npm run typecheck` passed, and `npm test` passed 52 files and 1,144 tests (after the review fixes).

## Deploy and what I saw

- **Deploy:** `npm run auth:migrate:remote`, `npm run build`, then `npx cf deploy --secrets-file ..\..\_command-center\step15.secrets` (outside the repo, deleted afterwards). `GET /mcp` without a token → **401**.
- **Users:** user 1 (my main account) in Claude, shared tier; user 2 (my second account) in **ChatGPT**, enterprise tier (`stockroom-enterprise-2`, branch `step-15`, `tenant:set-tier` before its seed). Both seeded with `db:seed` + `embed`.
- **Claude** ([claude.png](claude.png), added 23 Dec 2026): Claude has no Events support yet, so it sees events through the fallback tool. User 1's company had not been seeded for step 15, so I ran `npm run db:seed -- step --email <user1 email>` (seeded orders are copied straight into the database and fire no events), then asked Claude to create a test order: `create_order` saved **INV-1122** for Bilal Hardware Store (1 × Copper wire 2.5mm (90m coil), PKR 11,500). Asked "What happened recently? Show the events.", Claude called `list_recent_events` and listed one event in the last 30 days: **`order.created`** for INV-1122 at 23 Dec 2026, 09:59 (Pakistan time), PKR 11,500. The ChatGPT screenshots below show the same event and the threshold event arriving.
- **`order.created`** ([chatgpt-order-event.png](chatgpt-order-event.png)): `create_order` made **INV-1122** for Dawood & Sons Electricals (1 × Copper wire 2.5mm), and ChatGPT confirmed the matching `order.created` event with `list_recent_events` ("Event verified"). The event carries the customer name only, not the email or city.
- **Threshold run** ([chatgpt-threshold.png](chatgpt-threshold.png), [chatgpt.png](chatgpt.png)): ChatGPT created the January 2024 order (2 × Copper wire, PKR 23,000) first, then read the playbook (no target set) and asked me to confirm the new 20,000 target. After I confirmed, it showed the **SalesChart** widget for January 2024: 1 order, 2 units, PKR 23,000.
  - Because the order was written before the target existed, no `sales.threshold_reached` event fired for it. That's the designed behaviour: the event fires on the order that crosses an existing target, at most once per month and target. The tests cover the crossing case (`test/events.test.ts`).
- **Second-AI review:** Antigravity reviewed the build at 8.0/10 ([REVIEW.md](REVIEW.md)). Claude Code fixed the 7 High items and 3 Medium ones ([BUGS.md](BUGS.md)), each with a test that fails without the fix, and the re-review scored **9.3/10** with no security or isolation check weakened. Full suite: **52 files, 1,144 tests**.

## Project defence

Project defence (milestone 4, step 15): https://www.loom.com/share/367a899002f34b97bf5920186e55f3d4

## Reflection

- **What I learned:** Writing event rows to an outbox table in the same Postgres transaction as the order guarantees a rolled-back order never emits an event and a committed order never loses one. Webhook delivery is the riskiest surface because the server calls a user-chosen URL, so every delivery must re-check subscriber membership and role in D1, block private, local and own-host addresses (trailing dots included), refuse redirects, and sign the payload.
- **What was hard, and how I got past it:** A second-AI review (`REVIEW.md`, `BUGS.md`) uncovered real gaps where transient DNS failures dropped events instead of retrying, `events/subscribe` lacked its own per-user rate limit, and uncanonicalised URLs created duplicate subscriptions. I fixed items 1 to 7 and 10 to 12 in `BUGS.md` with a failing test for each, raising the review score from 8.0 to 9.3 without weakening tenant isolation.
- **What I will learn next on my own:** I will learn how to support cursor-based webhook replay and live `events/stream` push delivery alongside IP-level socket pinning against sub-second DNS rebinding (`BUGS.md` known limitations).
