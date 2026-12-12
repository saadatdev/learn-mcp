# Step 15 Recommended `src/` Fixes

Actionable `src/` fixes identified during the second-AI review ([REVIEW.md](REVIEW.md)), ordered by severity. No `src/` or `test/` files were edited during this review. Items 1 to 7 and 10 to 12 were fixed afterwards (each marked below with the test that fails without it); 8, 9 and 13 to 15 are known limitations.

---

## High Priority

### 1. `post()` leaves `readAnswer(response)` outside `try/catch` (slow-body timeouts throw unhandled)
- **Fixed:** `src/events/webhook.ts` (`post()` reads and cancels the body inside its `try`; a stalled or broken body is `timeout` / `connection_refused`, retried). Test: `test/events-unit.test.ts` "an answer that stalls or breaks mid-body…".
- **File:** `src/events/webhook.ts:235-245`
- **Problem:** `fetch()` is wrapped in `try/catch`, but `await readAnswer(response)` (line 240) and `await response.body?.cancel()` (line 241) are outside it. If an endpoint sends `200 OK` headers immediately and stalls mid-body until `AbortSignal.timeout(TIMEOUT_MS)` fires (or drops the socket), `post()` throws instead of returning `{ ok: false, category: "timeout", retry: true }`. This causes `events/subscribe` to return `-32603 InternalError` instead of `-32027 CallbackEndpointError` and skips `hub.stub.recordDelivery()` in `src/events/consumer.ts:83`.
- **Recommended fix:** Extend the `try/catch` block in `post()` to enclose both `readAnswer(response)` and `response.body?.cancel()`.

### 2. Transient DoH DNS errors permanently drop webhook deliveries
- **Fixed:** `src/events/webhook.ts` (`UrlCheck` failures carry `retryable`, true only when the resolver itself failed), `src/events/consumer.ts` (a retryable check is `failed_will_retry`). Tests: `test/events.test.ts` "retries when DNS itself fails…", `test/events-unit.test.ts` "refuses a name that can't be looked up…".
- **Files:** `src/events/webhook.ts:134, 158-163`, `src/events/consumer.ts:69-73, 131-134`
- **Problem:** When `resolveWithDoh()` fails due to a transient `cloudflare-dns.com` 5xx or 5 s timeout, `checkCallbackUrl()` returns `{ ok: false, reason: "its host name could not be looked up" }`. `deliver()` converts every `!check.ok` into `"url_refused"`, which `handleEventsQueue()` acknowledges (`message.ack()`), permanently losing the event without retrying.
- **Recommended fix:** Add `retryable?: boolean` to `UrlCheck`'s failure branch (`retryable: true` only in the `resolve(host)` `catch` block; `retryable: false` for invalid URL, local host, empty answer, or private IP). In `deliver()`, return `"failed_will_retry"` (recording `{ ok: false, category: "timeout" | "connection_refused" }`) when `check.retryable` is true, and `"url_refused"` only when `check.retryable` is false.

### 3. `checkCallbackUrl()` does not block the server's own host (`ownHost` self-SSRF) and misses trailing-dot FQDNs
- **Fixed:** `src/events/webhook.ts` (`canonicalUrl()` strips trailing dots; `checkCallbackUrl()` refuses `ownHost`, by default the host of `BETTER_AUTH_URL`, so every caller gets it). Tests: `test/events-unit.test.ts` trailing-dot cases, "refuses this server's own host…", "by default, takes the server's own host from BETTER_AUTH_URL".
- **Files:** `src/events/webhook.ts:132, 140-169`, `src/events/handlers.ts:197`, `src/events/consumer.ts:69, 96`
- **Problem:**
  1. Unlike `src/auth/cimd-fetch.ts:29-31`, `checkCallbackUrl()` allows subscribing to `env.BETTER_AUTH_URL`'s own hostname (which resolves to public Cloudflare IPs).
  2. Trailing dots (`https://localhost./hook`, `https://svc.internal./hook`) satisfy `host.includes(".")` and evade `LOCAL_NAME`'s `$` anchor (`webhook.ts:132, 156`).
- **Recommended fix:**
  1. Strip trailing dots before hostname checks: `const host = url.hostname.toLowerCase().replace(/\.+$/, "");` (and reject empty host).
  2. Accept an optional `ownHost` option (defaulting from `env.BETTER_AUTH_URL`, or passed by `handlers.ts` and `consumer.ts`) and reject `host === ownHost.toLowerCase()`.

### 4. `events/subscribe` is un-rate-limited and runs outbound DNS + `verifyEndpoint()` before quota checks
- **Fixed:** `src/events/handlers.ts` (30 subscribe/unsubscribe calls a minute per user, then `-32025`; `canUpsert` checked before any DNS or verification POST; membership and role re-checked after verification), `src/events/hub.ts` (`canUpsert`), `src/state/user-state.ts` (a separate `event-subscriptions` window, so the write tools' allowance is untouched). Tests: `test/events.test.ts` "limits subscribe and unsubscribe calls…", "refuses an 11th subscription…" (now also: no lookup, no POST), "re-checks the caller after verification…".
- **Files:** `src/events/handlers.ts:191-228`, `src/events/hub.ts:110-137`
- **Problem:** `events/subscribe` bypasses `limitWrites` / `refuseIfRateLimited`, and runs 2 DoH fetches plus an external signed `POST` (`verifyEndpoint`, up to 10 s) before checking `MAX_SUBSCRIPTIONS_PER_USER` / `MAX_SUBSCRIPTIONS_PER_COMPANY`. An attacker (or user already at 10 subscriptions) can abuse `events/subscribe` for unlimited outbound HTTPS probing/amplification.
- **Recommended fix:**
  1. Enforce a per-user rate limit (reusing `refuseIfRateLimited` and converting a hit to `-32025 RESOURCE_EXHAUSTED`, or a dedicated bucket in `UserState`) at the start of `events/subscribe` (and `events/unsubscribe`).
  2. Add a read-only `hub.stub.canUpsert(orgId, userId, id, now)` check *before* calling `verifyEndpoint()` so callers at the 10-per-user / 100-per-company limit fail fast with `-32025` without making any outbound HTTP call.
  3. Re-check `currentRole(tenant.orgId, tenant.userId)` after `verifyEndpoint()` resolves (closing the 10 s TOCTOU removal window) before calling `hub.stub.upsert()`.

### 5. Un-normalized callback URLs allow duplicate fanout and break `events/unsubscribe`
- **Fixed:** `src/events/webhook.ts` (`canonicalUrl()`: lowercase host, no `:443`, no trailing dot or `#fragment`), `src/events/handlers.ts` (subscribe and unsubscribe derive the id, url key and stored URL from it; a malformed unsubscribe URL is `InvalidParams`). Tests: `test/events.test.ts` "one endpoint written several ways…", `test/events-unit.test.ts` "canonicalUrl gives one spelling per endpoint".
- **File:** `src/events/handlers.ts:195-221, 242-253`
- **Problem:** `subscriptionId()`, `urlKey`, and `hub.stub.upsert()` use raw `params.delivery.url` instead of the canonical `check.url.href`. Subscribing to `https://Hook.Example.com/cb`, `https://hook.example.com/cb`, and `https://hook.example.com:443/cb` creates 3 separate subscriptions to the same endpoint, and `events/unsubscribe` fails with `-32023` if URL casing or default `:443` differs.
- **Recommended fix:** Use `const canonicalUrl = check.url.href` in `events/subscribe` for `subscriptionId`, `urlKey`, and `upsert`, and normalize `params.delivery.url` via `new URL(...)` in `events/unsubscribe` (returning `InvalidParams` if malformed).

### 6. `EventHub.alarm()` permanently stalls after a tier migration (shared → enterprise)
- **Fixed:** `src/events/outbox.ts` (`readForRelay` returns `{ head, events }` from one statement), `src/events/hub.ts` (a position ahead of the head is reset to the head and logged as `event_hub_cursor_reset`, as `events/poll` does). Test: `test/events.test.ts` "a position ahead of the outbox…".
- **Files:** `src/events/hub.ts:219-240`, `src/events/outbox.ts:209-219`
- **Problem:** Unlike `events/poll` (`src/events/handlers.ts:162-164`), `EventHub.alarm()` never compares `relayedSeq` against the current database's `headPosition()`. If a company migrates from the shared DB (`relayedSeq = 50000`) to a dedicated enterprise DB (starting at `seq = 1`), `readForRelay` returns `[]` forever and all webhook subscribers silently stop receiving events.
- **Recommended fix:** Return `{ head, events }` from `readForRelay` (one CTE like `POLL_SQL`, or query `headPosition` when `events.length === 0`). If `BigInt(sub.relayedSeq) > BigInt(head)`, reset `sub.relayedSeq` to `head` (or `"0"` if migrating empty and re-syncing) and log a structured `event_hub_cursor_reset` event.

### 7. `EventHub.alarm()` overwrites concurrent `nudge()` alarms and can stop permanently on extended outages
- **Fixed:** `src/events/hub.ts` (a nudge during a relay sets `nudgePending` instead of an alarm the relay would overwrite; the relay body is in `try/catch`, and `finally` always schedules the next run while subscriptions remain: now, in 1 s for a full batch, or in 60 s). Tests: `test/events.test.ts` "a nudge that arrives while the relay runs…", "a relay that fails (the queue is down)…".
- **File:** `src/events/hub.ts:185-191, 203-242`
- **Problem:**
  1. Because Durable Object RPCs interleave across `await`s in `alarm()`, a `nudge()` that sets `setAlarm(now)` while `alarm()` is awaiting Neon gets overwritten by `setAlarm(Date.now() + RELAY_EVERY_MS)` on line 241, delaying delivery by 60 s.
  2. If Neon/Queues stays down past Cloudflare's alarm retry cap, `alarm()` exits without rescheduling the 60 s safety net.
- **Recommended fix:** Track a `private nudgePending = false;` flag set by `nudge()` while `alarm()` is active, wrap the relay body in `try/catch` (logging via `loggableError`), and in `finally` schedule the next alarm for `now` (if `nudgePending`), `now + 1_000` (if `events.length === RELAY_BATCH`), or `now + RELAY_EVERY_MS` (whenever active subscriptions remain).

---

## Medium Priority

### 8. Batch queue sends in `EventHub.alarm()` with `env.EVENTS.sendBatch()`
- **Known limitation:** the relay's sends are bounded today (one company, at most 100 subscriptions, and only matching events of a 200-event batch); batching changes the queue contract the architecture test pins to `hub.ts`, so it waits for a load test that shows the need.
- **File:** `src/events/hub.ts:224-239`
- **Problem:** Calling `await env.EVENTS.send(message)` per `(subscription, event)` can issue up to `100 × 200 = 20,000` sequential subrequests in one alarm, hitting Worker subrequest limits under load.
- **Recommended fix:** Collect messages per subscription and send in chunks of up to 100 via `await env.EVENTS.sendBatch(chunk.map((body) => ({ body })))`, then advance `relayedSeq` per subscription as today. (Also update `test/for-tenant-only.test.ts:44` if keeping `.sendBatch(` restricted.)

### 9. Handle `cursor` / `maxAgeMs` honestly in `events/subscribe`
- **Known limitation:** webhook replay isn't offered (BUILD-NOTES.md); the reply's `cursor: null` says so, and a client that needs history uses `events/poll`. Validating or rejecting `cursor` is a protocol choice left for the step that adds replay.
- **File:** `src/events/handlers.ts:59-63, 192-238`
- **Problem:** `subscribeParams` accepts `cursor` and `maxAgeMs` but `events/subscribe` ignores both, accepts malformed cursors, and always returns `truncated: false` even when the client asked to replay from an earlier cursor.
- **Recommended fix:** Either reject non-null `params.cursor` with `EVENT_ERRORS.UNSUPPORTED` (`{ feature: "webhook_replay" }`), or validate `decodeCursor(params.cursor)` (throwing `InvalidParams` if malformed) and set `truncated: true` whenever `after < BigInt(head)` (or `after > BigInt(head)`).

### 10. Distinguish role demotion from member removal in `consumer.ts`, and revoke proactively in `remove_member`
- **Fixed:** `src/events/consumer.ts` (a removed member loses every subscription; a demoted one only those to events the new role can't receive; "terminated" is signed with `secretsOf(sub)`; new `endSubscriptionsOf()`), `src/events/hub.ts` (`terminateUser` takes optional event names), `src/tools/manage-members.ts` and `src/auth/members.ts` (`remove_member` ends the person's subscriptions and tells each endpoint at once, best effort). `EventHub.terminate()` is kept: the isolation test still calls it. Tests: `test/events.test.ts` "remove_member ends all…" (with a rotated secret), "a subscriber removed some other way…", "a demoted subscriber loses only…".
- **Files:** `src/events/consumer.ts:58-64, 98-103`, `src/events/hub.ts:159-173`, `src/tools/manage-members.ts:108-126`
- **Problem:**
  1. `consumer.ts:60` calls `hub.stub.terminateUser(orgId, userId)` even when `tenant !== null` (demoted role), terminating subscriptions to events the user's new role is still allowed to receive; `EventHub.terminate()` (`hub.ts:159`) is unused dead code.
  2. `tellTerminated()` (`consumer.ts:99`) signs only with `[sub.secret]` instead of `secretsOf(sub)`.
  3. `remove_member` (`manage-members.ts:108-126`) leaves the removed user's subscriptions in `EventHub` until the next event fires.
- **Recommended fix:**
  1. In `consumer.ts:60`, call `tenant ? [await hub.stub.terminate(orgId, subscription.id)].filter(Boolean) : await hub.stub.terminateUser(orgId, userId)`.
  2. Use `secrets: secretsOf(sub)` in `tellTerminated()`.
  3. In `remove_member` (after `removeFromCompany` succeeds), best-effort call `eventHub(tenant).stub.terminateUser(tenant.orgId, outcome.userId)` (return `userId` from `removeFromCompany`).

### 11. Filter allowed event names in SQL before `LIMIT` in `list_recent_events`
- **Fixed:** `src/events/outbox.ts` (`RECENT_SQL` filters `e.name = ANY($2::text[])` before the `LIMIT`), `src/tools/list-recent-events.ts` (passes the types the caller may see; still filters again after). Test: `test/events.test.ts` "pages by the events the caller may see…".
- **Files:** `src/tools/list-recent-events.ts:58-63`, `src/events/outbox.ts:193-206`
- **Problem:** `list_recent_events` filters `allowed.includes(row.name)` *after* `LIMIT take + 1`. If an admin-only event is added to `RECEIVERS`, a non-admin paging through `list_recent_events` will get short/empty pages and premature `nextBefore: null`.
- **Recommended fix:** Pass `allowed` (or `[name]` when `name` is provided) into `readRecent()` and filter `AND e.name = ANY($2::text[])` in `RECENT_SQL` before `ORDER BY e.seq DESC LIMIT $4`.

### 12. Stop retrying permanent 3xx/4xx webhook responses and classify TLS errors
- **Fixed:** `src/events/webhook.ts` (only 5xx, 408 and 429 are retried; redirects and other 4xx are final; a thrown error whose name, message or cause mentions TLS/SSL/certificate/handshake is `tls_error`, its words never returned). `src/events/consumer.ts` renames the outcome `endpoint_refused_413` to `endpoint_refused`. Tests: `test/events-unit.test.ts` the redirect and 4xx cases, "reports a TLS failure as tls_error…".
- **File:** `src/events/webhook.ts:22, 235-245`
- **Problem:** `post()` retries `301`/`302`/`307`/`400`/`401`/`403`/`404`/`410` 4 times over ~7 minutes, classifies `< 200` as `http_4xx`, and never returns the declared `"tls_error"` category.
- **Recommended fix:** Only set `retry: true` on `status >= 500 || status === 408 || status === 429`; set `retry: false` for other `3xx`/`4xx` responses (including redirects and `413`). Inspect TLS error messages/causes in the `catch` block to emit `"tls_error"` where detectable (still without exposing raw text to callers).

### 13. Check monthly threshold crossings in `bulk_import_orders`
- **Known limitation:** bulk imports deliberately emit no events (one per CSV row would flood subscribers); the threshold check for imported months needs its own design and tests in `src/imports/`, outside this fix round.
- **Files:** `src/imports/consumer.ts:176-205`, `src/events/outbox.ts:95-112`
- **Problem:** Bulk-imported orders bypass `emitOrderEvents()`, so if a CSV import pushes a month past `monthly_revenue_target`, `sales.threshold_reached` is never emitted for that month (not during the import and not on later `create_order` calls).
- **Recommended fix:** Extract a `checkThresholdCrossing(query, month, batchTotal, lastOrderNo, source)` helper in `src/events/outbox.ts` and invoke it per distinct month touched in `importBatch()` inside the same `forTenant(..., { write: true })` transaction (still skipping `order.created` to avoid per-row event floods), followed by `nudgeEventHub(route)` after commit.

---

## Low Priority / Hygiene

### 14. Prune expired `verified:*` entries and stale `previousSecret` in `EventHub`
- **Known limitation:** stale `verified:*` keys and an expired `previousSecret` are bounded per user and harmless (verification is per user and URL, and an expired secret is no longer used to sign); pruning is housekeeping for a later round.
- **File:** `src/events/hub.ts:120-127, 168-173, 199-201`
- **Problem:** `verified:<userId>:<urlKey>` keys are never deleted by `dropExpired()` or `terminateUser()`, causing unbounded DO storage growth and letting removed-then-re-invited users reuse cached URL verification. Expired `previousSecret` fields stay persisted on refresh.
- **Recommended fix:** Delete expired `verified:*` entries in `dropExpired(now)`, delete `verified:${userId}:*` in `terminateUser()`, and clear `previousSecret`/`previousUntil` in `upsert()` when `existing.previousUntil && existing.previousUntil <= now`.

### 15. Export `outbox.ts` SQL constants, tighten `MONTH_SALES_SQL`, parallelize DoH, and guard `events/list`
- **Known limitation:** hygiene with no behaviour change (the outbox SQL already filters `org_id` and runs under row-level security); left for the step 16 hardening pass.
- **Files:** `src/events/outbox.ts:23-222`, `src/events/webhook.ts:34-46`, `src/events/handlers.ts:69, 140-143`
- **Recommended fixes:**
  1. Export SQL constants from `src/events/outbox.ts` and add explicit `AND oi.org_id = $1` to `MONTH_SALES_SQL` (`outbox.ts:36`) so `test/sales-sql.test.ts` and `test/query-check.test.ts` can verify every outbox query.
  2. Fetch `A` and `AAAA` in parallel with `Promise.all` in `resolveWithDoh()` (`webhook.ts:36-44`).
  3. Wrap `events/list` in `guarded("events/list", tenant, ...)` and reject non-empty `params.cursor` with `InvalidParams` (`handlers.ts:140-143`).
  4. Reuse `newWebhookId()` in `src/events/hub.ts:232` instead of duplicating the `msg_...` string format.
