# Step 15 Code Review (Second-AI Audit)

**Scope:** Read-only audit of `step-15-events/` (`db/migrations/0015_events.sql`, `src/events/*`, `src/tools/list-recent-events.ts`, `src/tools/create-order.ts`, `src/tools/manage-members.ts`, `src/state/user-state-client.ts`, `src/index.ts`, `src/server.ts`, `cloudflare.config.ts`, `samples/event-flow.md`, and architecture tests). No source files or tests were modified and no tests were run.

## Scorecard

| Area | Score | Summary |
|---|---:|---|
| 1. Security | **8.0 / 10** | Strong auth/signing/payload hygiene; gaps in un-rate-limited `events/subscribe` verification, 10 s verify TOCTOU window, and lazy member-removal cleanup. |
| 2. Tenant Isolation | **8.5 / 10** | Solid RLS + `forTenant` + `EventHub` `org:<orgId>` + derived `subscriptionId`; minor gaps in role-demotion over-termination, post-`LIMIT` role filtering, and unexported SQL. |
| 3. Webhook Safety (SSRF / Redirects / Signing) | **7.5 / 10** | Strong IANA IPv4/IPv6 + DoH + manual redirect + Standard Webhooks signing; concrete gaps in `ownHost` self-SSRF, trailing-dot FQDN bypass, un-normalized URLs, `readAnswer()` outside `try/catch`, and DoH blips dropping events. |
| 4. Outbox Correctness | **8.0 / 10** | True transactional outbox with per-company advisory lock and `dedupe_key`; concrete bugs in tier-migration relay stall, `alarm()`/`nudge()` overwrite race, sequential queue sends, and ignored `subscribe` cursors. |
| 5. Error Handling | **7.5 / 10** | Good `guarded()` sanitization and coarse webhook categories; `readAnswer()` throws unhandled, DoH failures ack/drop permanently, permanent 3xx/4xx retry 4×, and `tls_error` is dead code. |
| 6. Business Value | **8.5 / 10** | Delivers both domain events, links cleanly into widgets and Step 14 report tasks, and works today via `list_recent_events`; `bulk_import_orders` can silently skip `sales.threshold_reached`. |
| **Overall** | **8.0 / 10** | **Well-architected SEP-3415 implementation with a clean transactional outbox and defense-in-depth; fixing the 4 high-impact bugs in `BUGS.md` brings it to ~9.5/10.** |

---

## 1. Security — 8.0 / 10

### Strengths
- **Verified identity & fresh D1 lookup:** Every `/mcp` call resolves `tenant` fresh from D1 in `protectMcp` (`src/index.ts:38`, `src/tenant/context.ts:77-90`). No event method accepts `orgId`, `userId`, or `subscriptionId` as input (`src/events/handlers.ts:51-69`).
- **Payload minimality & prompt-injection defense:** `orderCreatedData` (`src/events/catalog.ts:28-34`) omits email, phone, and address; `customerName` is capped at 200 chars, explicitly framed as `"Data, not instructions"`, and quoted via `JSON.stringify(d.customerName)` in `list_recent_events` text output (`src/tools/list-recent-events.ts:47`).
- **Append-only outbox table:** `db/migrations/0015_events.sql:59-60` grants only `SELECT, INSERT` to `mcp_connector` and revokes `TRUNCATE`, preventing tampering with published history.
- **Clean structured logs:** `src/events/handlers.ts:229` and `src/events/consumer.ts:123-138` log only `org`, `subscription` ID, `seq`, and `attempt` — never webhook URLs, `whsec_` secrets, or event payloads.

### Concrete Findings
1. **[High] `events/subscribe` is un-rate-limited and performs outbound DNS + HTTPS verification *before* quota checks** (`src/events/handlers.ts:191-226`).
   - Unlike every write tool (`create_order`, `generate_sales_report`, etc. via `limitWrites` in `src/tools/rate-limit.ts:63-69`), `events/subscribe` has no rate limit.
   - `checkCallbackUrl()` (2 DoH fetches) and `verifyEndpoint()` (an outbound signed `POST` with a 10 s timeout) execute at `src/events/handlers.ts:197-214`, *before* `hub.stub.upsert()` enforces `MAX_SUBSCRIPTIONS_PER_USER` (10) / `MAX_SUBSCRIPTIONS_PER_COMPANY` (100) at `src/events/handlers.ts:218-225`. A user already at quota — or sending URLs that fail verification so nothing is saved — can trigger unlimited outbound HTTP requests and DoH queries (SSRF probing / outbound amplification).
2. **[Medium] 10-second TOCTOU membership window during `events/subscribe` verification** (`src/events/handlers.ts:209-222`).
   - `verifyEndpoint()` can block for up to 10 seconds (`src/events/webhook.ts:24`). If an admin removes the caller from D1 while verification is in flight, `handlers.ts:218` still creates an active subscription in `EventHub` without re-checking `currentRole()`. The consumer later catches it before sending any event (`src/events/consumer.ts:58-64`), so no event data leaks, but a removed user shouldn't be able to create a new subscription.
3. **[Low-Medium] `remove_member` does not proactively terminate `EventHub` subscriptions** (`src/tools/manage-members.ts:108-126`, `src/events/hub.ts:168-173`).
   - Subscriptions of a removed member stay in `EventHub` (holding secrets, consuming company quota, and keeping the 60 s alarm alive) until the next event triggers `consumer.ts:58-64`. Also, `EventHub.terminateUser()` (`src/events/hub.ts:168-173`) deletes `sub:*` entries but leaves `verified:<userId>:*` cached for up to 24 h.
4. **[Low] Rotated `previousSecret` is never cleared after `previousUntil` expires** (`src/events/hub.ts:120-127`).
   - On subsequent refreshes without rotation, an expired `previousSecret` stays stored in DO SQLite indefinitely (unused by `secretsOf()` at `src/events/consumer.ts:89-91`, but unnecessary secret retention).

---

## 2. Tenant Isolation — 8.5 / 10

### Strengths
- **Double-scoped Postgres outbox:** `db/migrations/0015_events.sql:51-55` enables and forces RLS (`tenant_isolation`), and every SQL query in `src/events/outbox.ts` runs through `forTenant()` with `org_id = $1`.
- **Single DO naming choke point + in-object guard:** `eventHub()` lives exclusively in `src/state/user-state-client.ts:34-38` using `tenantObjectName(..., { companyWide: true })` (`org:<orgId>`). Every `EventHub` method independently enforces `this.isFor(orgId)` (`src/events/hub.ts:84-92`).
- **Derived subscription IDs:** `subscriptionId()` hashes `[tenant.orgId, tenant.userId, url, name, args]` (`src/events/handlers.ts:110-112`), so two users or two companies subscribing to the same URL get distinct IDs, and `events/unsubscribe` (`src/events/handlers.ts:246-251`) can only ever remove the caller's own subscription.
- **Run-time re-check in consumer:** `deliver()` (`src/events/consumer.ts:54-67`) re-verifies subscription ownership in `EventHub`, re-reads membership/role from D1 via `tenantFromEnvelope()`, and reads the event payload directly from Neon through `forTenant()` rather than trusting queue message contents.
- **Cross-company cursors are safe:** Because `seq` is filtered by `org_id = $1` + RLS (`src/events/outbox.ts:140-154`), replaying Company A's cursor as Company B only reads Company B's events after that sequence number.

### Concrete Findings
1. **[Medium] Role demotion over-terminates unrelated subscriptions** (`src/events/consumer.ts:58-64`, `src/events/hub.ts:159-173`).
   - When `tenant !== null` (user is still a member) but `!RECEIVERS[subscription.name].includes(tenant.role)` (demoted from admin to member for a future admin-only event), `consumer.ts:60` calls `hub.stub.terminateUser(orgId, userId)` instead of `hub.stub.terminate(orgId, subscription.id)`, wiping **all** of that user's subscriptions — including events their new role is still allowed to receive. Notably, `EventHub.terminate()` (`src/events/hub.ts:159-165`) was written for this exact case and is currently dead code.
2. **[Medium] `list_recent_events` filters `allowed` roles *after* SQL `LIMIT`** (`src/tools/list-recent-events.ts:58-63`, `src/events/outbox.ts:193-206`).
   - `readRecent()` fetches `take + 1` rows across all event names when `name` is omitted, and `list-recent-events.ts:61` filters `allowed.includes(row.name)` in JS afterward. Currently harmless because both events allow `["admin", "member"]`, but the moment an admin-only event is added (as anticipated by `src/events/catalog.ts:93-94`), a page of disallowed events yields `page.length === 0` and sets `nextBefore = null`, silently truncating all older allowed events.
3. **[Low-Medium] Step 15 SQL and bindings are not yet wired into static isolation guards** (`src/events/outbox.ts:23-222`, `test/sales-sql.test.ts:65`, `test/for-tenant-only.test.ts:24-49`).
   - All SQL constants in `src/events/outbox.ts` are unexported, so `test/sales-sql.test.ts` and `test/query-check.test.ts` cannot statically or dynamically verify them. Also, `MONTH_SALES_SQL` (`src/events/outbox.ts:36`) writes `ON oi.org_id = o.org_id` without an explicit `oi.org_id = $1` (which `sales-sql.test.ts:70` checks for).
   - `test/for-tenant-only.test.ts:41-48` does not yet explicitly restrict `exports.EventHub` to `src/state/user-state-client.ts` or `env.EVENTS` to `src/events/hub.ts`.

---

## 3. Webhook Safety (SSRF / Redirects / Signing) — 7.5 / 10

### Strengths
- **Comprehensive IANA IPv4/IPv6 special-purpose filtering:** `V4_BLOCKED` (`src/events/webhook.ts:56-72`) covers RFC 1918, loopback, link-local/metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), multicast, and reserved ranges; `v6Blocked()` (`src/events/webhook.ts:106-120`) allows only global unicast `2000::/3` minus special-purpose sub-ranges and inspects IPv4-mapped `::ffff:a.b.c.d` via `v4Blocked()`.
- **Fail-closed DoH check of *every* A and AAAA address:** `checkCallbackUrl()` (`src/events/webhook.ts:158-168`) rejects empty answers and requires `addresses.every(isPublicAddress)`, run both at subscribe time (`src/events/handlers.ts:197`) and immediately before each delivery (`src/events/consumer.ts:69`).
- **No redirects, bounded reads, Standard Webhooks signing:** `post()` (`src/events/webhook.ts:212-245`) sets `redirect: "manual"`, 10 s timeout, 4 KB answer cap, fresh timestamp + `v1,` HMAC-SHA256 signatures over `id.timestamp.body` on every attempt, dual-secret signing during rotation (`src/events/consumer.ts:89-91`), and constant-time challenge verification (`src/events/webhook.ts:270-302`).

### Concrete Findings
1. **[High] Missing self-SSRF (`ownHost`) block in `checkCallbackUrl()`** (`src/events/webhook.ts:140-169`).
   - Unlike `src/auth/cimd-fetch.ts:29-31`, `checkCallbackUrl()` never blocks the Worker's own hostname (`new URL(env.BETTER_AUTH_URL).hostname`). Because `*.workers.dev` resolves to public Cloudflare IPs, a subscriber can point `delivery.url` at this Worker's own `/api/auth/*` or `/mcp` endpoints.
2. **[High] Un-normalized `url` allows duplicate-subscription fanout and breaks `events/unsubscribe`** (`src/events/handlers.ts:195-221, 246`).
   - `events/subscribe` hashes and stores the raw `params.delivery.url` string instead of `check.url.href`. Variations of the exact same endpoint (`https://Hook.Example.com/cb`, `https://hook.example.com/cb`, `https://hook.example.com:443/cb`) produce distinct `subscriptionId`s and `urlKey`s, allowing up to 10× duplicate fanout per user (100× per company) to one target URL and causing `events/unsubscribe` with a normalized URL to fail with `-32023 No such subscription`.
3. **[High] `readAnswer(response)` is outside `try/catch` in `post()`** (`src/events/webhook.ts:235-241`).
   - If a webhook endpoint returns `200 OK` headers quickly and then stalls or drops the connection mid-body (triggering `AbortSignal.timeout(10_000)`), `await readAnswer(response)` on line 240 throws an unhandled exception instead of returning `{ ok: false, category: "timeout", retry: true }`. This turns `verifyEndpoint()` failures into `-32603 InternalError` instead of `-32027 CallbackEndpointError`, and skips `hub.stub.recordDelivery()` in `consumer.ts:75-83`.
4. **[High] Transient DNS-over-HTTPS failures permanently drop webhook deliveries** (`src/events/webhook.ts:158-163`, `src/events/consumer.ts:69-73, 131-134`).
   - When `resolveWithDoh()` times out (5 s) or `cloudflare-dns.com` returns a transient 5xx, `checkCallbackUrl()` returns `{ ok: false, reason: "its host name could not be looked up" }`. `deliver()` treats this identically to an SSRF block, returning `"url_refused"`, which causes `handleEventsQueue()` to call `message.ack()` — **permanently dropping the event with zero retries**.
5. **[Medium] Trailing-dot FQDN bypasses `LOCAL_NAME` and single-label check** (`src/events/webhook.ts:132, 152-156`).
   - For `https://localhost./hook` or `https://api.internal./hook`, `url.hostname` is `"localhost."` / `"api.internal."`: `host.includes(".")` is `true` and `LOCAL_NAME` (`$`) does not match before the trailing dot, letting local names fall through to DoH lookup.
6. **[Low-Medium] `tellTerminated()` omits `previousSecret` during rotation** (`src/events/consumer.ts:98-103`).
   - Uses `secrets: [sub.secret]` instead of `secretsOf(sub)`, so a receiver mid-rotation can reject the signed `terminated` notice.
7. **[Low] Sequential DoH queries & DNS-rebinding limit** (`src/events/webhook.ts:34-46`).
   - `resolveWithDoh()` fetches `A` and `AAAA` sequentially instead of `Promise.all`, doubling DNS latency on every subscribe and delivery. (The residual Worker `fetch()` DNS-rebinding window is documented honestly in `src/events/webhook.ts:16-19` and `BUILD-NOTES.md:218`.)

---

## 4. Outbox Correctness — 8.0 / 10

### Strengths
- **True transactional outbox:** `createOrder()` writes both `order.created` and `sales.threshold_reached` inside the same `forTenant(..., { write: true })` transaction as `INSERT_ORDER_SQL` and `INSERT_LINES_SQL` (`src/tools/create-order.ts:189-213`), guaranteeing no phantom events on rollback and no lost events on post-commit failure.
- **No `seq` visibility gaps:** `insertEvent()` acquires `pg_advisory_xact_lock(hashtext('events:' || $1::text))` before drawing the identity `seq` (`src/events/outbox.ts:23, 61-69`), preventing a slower concurrent transaction from committing a lower `seq` after a poller already advanced past a higher `seq`.
- **Idempotent threshold crossing & draft retries:** `ON CONFLICT (org_id, dedupe_key) DO NOTHING` (`src/events/outbox.ts:29, 107`) ensures `sales.threshold_reached` fires at most once per `(org_id, month, threshold)`, and `submit_draft` retries (`src/tools/create-order.ts:164-187, 225`) emit zero duplicate events.
- **Single-snapshot poll read:** `POLL_SQL` (`src/events/outbox.ts:139-154`) computes `head`, `skipped`, and `page` in one SQL statement so cursor advancement and truncation flags are mutually consistent.

### Concrete Findings
1. **[High] Tier migration (shared → enterprise DB) permanently stalls `EventHub` webhook relay** (`src/events/hub.ts:219-240`).
   - `events/poll` explicitly handles a company moving to a new database where `after > head` (`src/events/handlers.ts:162-164`). `EventHub.alarm()` does **not**: if existing subscriptions carry `relayedSeq = "50000"` from the shared DB and the company migrates to an enterprise DB starting at `seq = 1`, `readForRelay(query, "50000", 200)` returns `[]` forever until 50,000 new events accumulate.
2. **[High] `EventHub.alarm()` overwrites concurrent `nudge()` alarms and lacks error-reschedule resilience** (`src/events/hub.ts:185-191, 203-242`).
   - Durable Object RPC calls interleave across `await`s in `alarm()` (line 220 Neon query, line 234 queue send). If a new order commits while `alarm()` is awaiting Neon, `nudge()` sets an immediate alarm (`setAlarm(now)`), and then `alarm()` finishes at line 241 and unconditionally executes `setAlarm(Date.now() + 60_000)`, wiping out the immediate nudge and delaying delivery by a full minute.
   - If Neon or Queues has an outage lasting longer than Cloudflare's built-in alarm retries, `alarm()` throws without rescheduling the 60 s safety net, leaving the relay stopped until the next `nudge()` or `subscribe`.
3. **[Medium-High] Sequential `env.EVENTS.send()` inside nested `subs × events` loop** (`src/events/hub.ts:224-235`).
   - Up to `MAX_SUBSCRIPTIONS_PER_COMPANY (100) × RELAY_BATCH (200) = 20,000` sequential `env.EVENTS.send()` calls in a single `alarm()` invocation — easily hitting Cloudflare's per-invocation subrequest limit (1,000 paid / 50 free) and stalling relay progress. Batching via `env.EVENTS.sendBatch()` (up to 100 messages/call) cuts subrequests by ~100×.
4. **[Medium] `events/subscribe` silently ignores `cursor` and `maxAgeMs` and lies about `truncated: false`** (`src/events/handlers.ts:59-63, 192-238`).
   - A client passing `cursor: "c1.42"` (expecting webhook replay from `seq 42`) or even a malformed cursor receives a 200 reply with `cursor: null, truncated: false` while events after `42` were skipped.
5. **[Low-Medium] Unbounded `verified:*` KV key growth in `EventHub` & redundant advisory lock call** (`src/events/hub.ts:135, 199-201`, `src/events/outbox.ts:61, 93, 107`).
   - `dropExpired()` deletes expired `sub:*` entries but never cleans up expired `verified:*` entries.
   - `insertEvent()` runs `LOCK_EVENTS_SQL` twice per threshold-crossing order (harmless re-entrant lock, 1 extra roundtrip over Hyperdrive) and uses 32-bit `hashtext()` rather than 64-bit `hashtextextended()`.

---

## 5. Error Handling — 7.5 / 10

### Strengths
- **Sanitized server errors:** `guarded()` (`src/events/handlers.ts:115-124`) catches unexpected failures, logs `loggableError()` with an 8-char reference ID, and returns a safe `InternalError` without leaking SQL, hosts, or rows.
- **No response-body oracle:** `post()` (`src/events/webhook.ts:235-245`) collapses all failures to coarse `WebhookErrorCategory` strings, never echoing the external endpoint's response body to callers.
- **Order writes isolated from relay errors:** `nudgeEventHub()` (`src/events/publish.ts:11-18`) catches and logs failures so `create_order` / `submit_draft` never fail after commit.

### Concrete Findings
1. **[High] Unhandled `readAnswer()` exception in `post()`** (`src/events/webhook.ts:240`) — see Webhook Safety #3.
2. **[High] Transient DNS lookup failure dropped instead of retried** (`src/events/webhook.ts:161-162`, `src/events/consumer.ts:69-73`) — see Webhook Safety #4.
3. **[Medium] Permanent 3xx redirects and 4xx errors retry unnecessarily; `"tls_error"` is never emitted** (`src/events/webhook.ts:22, 235-245`).
   - Only `413` sets `retry: false`; permanent failures like `301`/`302`/`307`/`400`/`401`/`403`/`404`/`410` retry 4 times over ~7 minutes instead of failing fast (only `408`, `429`, and `5xx` should retry).
   - `status < 200` is misclassified as `http_4xx`, and `WebhookErrorCategory` defines `"tls_error"` (`webhook.ts:22`) which `post()` never returns (all TLS errors become `"connection_refused"`).
4. **[Low] `events/list` is not wrapped in `guarded()` and ignores `cursor`** (`src/events/handlers.ts:69, 140-143`).
   - Inconsistent with the other 4 handlers in `handlers.ts`, and passing an unrecognized `cursor` silently returns the full list instead of `InvalidParams`.

---

## 6. Business Value — 8.5 / 10

### Strengths
- **Directly fulfills Stockroom's brief:** Delivers `order.created` and `sales.threshold_reached` using the existing Step 10 `company_playbooks.monthly_revenue_target` threshold — zero extra configuration model needed.
- **Usable today in Claude & ChatGPT:** `list_recent_events` (`src/tools/list-recent-events.ts`) reads the exact same outbox with identical `eventId`s and payloads, paired with SEP-3415 `poll` and `webhook` delivery for compliant clients.
- **Actionable event → widget → task chain:** `NEXT_STEP` hints (`src/events/catalog.ts:64-70`) and `samples/event-flow.md` cleanly guide the model from an event to `get_order`, `list_orders` (table widget), `get_sales_summary` (chart widget), and `generate_sales_report` (Step 14 Task / `TaskStatus` widget), with every follow-up tool call authorized independently under the caller's token.

### Concrete Findings
1. **[Medium] `bulk_import_orders` can silently cross the monthly target without ever firing `sales.threshold_reached`** (`src/imports/consumer.ts:176-200`, `BUILD-NOTES.md:215`).
   - Skipping `order.created` on bulk imports makes sense (avoiding event floods), but skipping the monthly threshold check means a CSV import that pushes December from 400k to 550k never triggers `sales.threshold_reached` — and subsequent `create_order` calls won't trigger it either because `before >= threshold`. Managers miss the exact milestone Stockroom asked for.
2. **[Low] Event payloads omit company currency** (`src/events/catalog.ts:25-44`, `src/tools/list-recent-events.ts:45-49`).
   - Numeric totals (`total`, `threshold`) carry no currency code (same ambiguity noted in Step 13 for companies with non-PKR `company_settings`).
3. **[Low] No admin visibility into webhook delivery health** (`src/events/hub.ts:47-57`).
   - `EventHub` tracks `lastDeliveryAt`, `lastError`, and `failedSince`, but they are only surfaced in the `events/subscribe` response — there is no read-only tool or status view for an admin to diagnose broken company webhooks from chat.
