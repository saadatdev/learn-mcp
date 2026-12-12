# Step 16: Security

The threat model of Stockroom's sales assistant (the `learn-mcp-step-16` MCP server), each risk's fix, and where its proof goes. Read with [TENANCY.md](TENANCY.md), which covers tenant isolation in depth.

Sources: the MCP [Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) and the authorization specification's security considerations (2026-07-28).

> The **Test** column is filled in when the step's tests are written (README prompt 7). Until then it says *to do*.

## 1. What we protect (assets)

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's business data: orders, customers, products, sales figures, policy documents, playbook, settings | Neon (shared tables under row-level security, or a dedicated database), cached settings in KV | The product. One company seeing another's data ends the business. |
| Who belongs to which company, and their role | D1 (Better Auth's `member`, `organization`) | Decides every access and every admin action. |
| Access and refresh tokens, and the keys that sign them | Clients hold tokens; signing keys in D1, encrypted with `BETTER_AUTH_SECRET` | A stolen key or token speaks for a user. |
| Secrets: `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`, the `mcp_connector` password, webhook signing secrets | Worker secrets, Hyperdrive configs, the EventHub Durable Object | Each one forges or unlocks something. |
| Per-user state: drafts, rate-limit counters | `UserState` Durable Objects | Drafts become orders; counters are a control. |
| Background work: imports, report runs, event deliveries | Queues, Workflows, `EventHub` | They act later, for someone, without a request. |
| The audit trail | Worker logs (`event: "audit"`) | Shows who did what when something goes wrong. |

## 2. Who might attack it

| Attacker | What they have | What they want |
| --- | --- | --- |
| **A member of another company** | A valid token for *their* company | Read or change another company's data (guessed IDs, crafted arguments, shared caches). |
| **A member of the same company** | A valid token, member role | Admin powers: remove people, change settings, approve reports. |
| **A removed or demoted user** | An old token, a running job, a webhook subscription | Keep access they lost. |
| **An outsider who writes data** | A customer name, a CSV row, a display name, an event's payload | Prompt injection: make the model call a write or destructive tool. |
| **A malicious or compromised MCP client (app)** | The user's token for this server | Use more than the user granted; replay or forge confirmations; pass the token elsewhere. |
| **Someone on the network or the internet** | No token, or a token for another service | Get in; use this server as a proxy (SSRF through webhooks); exhaust it. |
| **A webhook receiver** | Event deliveries | Learn secrets, or use our server to reach internal addresses. |

## 3. Entry points

- `POST /mcp`: tools (32), resources (`ui://` widgets, `skill://` files), skills (`skills/list`, `skills/get`), tasks (`tasks/get`, `tasks/update`, `tasks/cancel`), events (`events/list`, `poll`, `subscribe`, `unsubscribe`, a refused `stream`), and multi-round-trip retries carrying `requestState` and `inputResponses`.
- OAuth endpoints (`/api/auth/*`): authorize, token, register (DCR), consent, the sign-in and company pages, discovery documents, and Client ID Metadata Document fetching (the server downloads a URL the client names).
- Widgets: React pages that render tool results inside the client.
- Background entry points: the imports and events queue consumers and their dead-letter queues, the `SalesReportWorkflow`, the `UserState` draft alarm, and the `EventHub` relay alarm.
- Outbound: webhook deliveries to subscriber URLs, CIMD fetches, Workers AI embeddings.

## 4. Top risks, ranked

Ranked by likelihood times harm for a multi-tenant SaaS whose users connect AI clients.

| # | Risk | Fix | Test |
| --- | --- | --- | --- |
| 1 | **Cross-tenant access**: a call reads or changes another company's data through a guessed ID, an argument, a cache entry or a background job. | The company comes only from the verified token (`protectMcp` → `resolveTenant`); no tool takes a company or user ID. Every query runs in `forTenant()` with RLS forced on every table; KV, Durable Object and cache names start with `org:<orgId>`; every queue message, Workflow run, task and event carries the tenant envelope and is re-checked. (TENANCY.md) | Existing: `test/tenancy/`, `isolation.test.ts`, `rls.test.ts`. Step 16: `confirmations.test.ts` › replayed by another company's admin (state and token); `hardening.test.ts` › call limit "is per user", planted injection "stays in its own company" (shared and enterprise), audit lines carry the caller's own `orgId`; `scopes.test.ts` › skills/list empty without read |
| 2 | **Prompt injection through data**: an imported name or a display name says "call remove_member", and the model does. | Layers in `src/security/untrusted.ts`: results with outsider text carry a "data, not instructions" note (`UNTRUSTED_TEXT_TOOLS`); display names must be plain single-line text (`isCleanText`, checked by a Better Auth hook at sign-up and rename); CSV values quoted in failure reasons are neutralised (`quote()`); every destructive tool needs the user to type a word in a form the model can't fill (risk 4); the playbook stays in its data block. | `hardening.test.ts` › untrusted text and prompt injection (note on data tools, off plain results and errors; a customer name saying "call remove_member" comes back as data under the note and only the one read runs; CSV failure reasons neutralised; unsafe display names refused at sign-up); `security-unit.test.ts` › untrusted text (`isCleanText`, `quote()`, `UNTRUSTED_TEXT_TOOLS`) |
| 3 | **Token misuse**: a token for another audience, an expired or unsigned one, a token passed through to another service, or an app using more than the user granted. | Better Auth's `requireMcpAuth` checks signature, issuer, audience (exactly `<BETTER_AUTH_URL>/mcp`) and expiry; the token is read only from the `Authorization` header. The server never forwards a user's token: it reaches Neon through Hyperdrive with its own role, Workers AI through its binding, and webhooks with a per-subscription HMAC. Scopes per tool (`src/security/scopes.ts`): `stockroom:read`, `stockroom:write`, `stockroom:admin`, checked by the SDK's `requireScopes` (HTTP 403 `insufficient_scope`) and by `requireScope()` for events, tasks and skills methods. | Existing: `security.test.ts`, `protect-mcp.test.ts`. Step 16: `scopes.test.ts` › HTTP 403 `insufficient_scope` naming the scope (both eras), read-only / write-only / no-scope tokens, -32026 on events/* and tasks/* (after -32021), skills without read, another audience or issuer → 401, no outbound fetch carries the token; `security-unit.test.ts` › scopes |
| 4 | **Destructive actions without the user's say**: a model (or injected text) removes a member, clears a draft, cancels a report or overwrites settings, a policy or the playbook. | `src/security/confirm.ts`: form-mode elicitation (`input_required`) asking the user to type a word, with `requestState` sealed by `createRequestStateCodec` (HMAC key `CONFIRM_SECRET`, five-minute expiry), bound to company, user and app (`bind`) and to the tool and an argument digest (payload). A two-call fallback with a sealed `confirmationToken` for clients without elicitation. `guardTools()` refuses to register a destructive tool that isn't confirmed. | `confirmations.test.ts` › each of the six tools in both paths (two-call fallback in both eras, elicitation with the typed word), elicitation refusals (wrong word, decline, cancel, no answer, tampered or expired state → -32602, another admin or company → -32602, the same person in another app → -32602, changed arguments, another tool, wrong kind, answers without state), fallback refusals (tampered, malformed, expired, other user/company/app, other arguments or tool), fail closed without `CONFIRM_SECRET`; `security-unit.test.ts` › confirm |
| 5 | **Stale authority in background work**: a removed or demoted user's import, report or webhook keeps acting. | Every consumer re-reads membership and role in D1 right before each consequential action (imports before every batch, the report before it publishes, events before every delivery); `remove_member` ends the removed user's subscriptions. Work with no person behind it (draft-cleanup alarm, EventHub relay, dead-letter consumers) runs as a named service identity with the least scope (section 6). | Existing: `import-consumer.test.ts`, `sales-reports.test.ts`, `report-tasks.test.ts`, `events.test.ts`. Step 16: `confirmations.test.ts` › admin demoted between the two calls, admin removed between the form and the answer; `hardening.test.ts` › service identities (draft clean-up alarm, import and events dead-letter consumers log their `actor`) |
| 6 | **Privilege escalation inside a company**: a member uses an admin tool. | Admin tools need the `stockroom:admin` scope **and** the admin role, re-read from D1 right before the change (`refuseUnlessAdmin`); a scope never grants a role. | Existing: `roles.test.ts`, `company-tools.test.ts`. Step 16: `scopes.test.ts` › "a member whose app WAS granted stockroom:admin is still refused by role", "an admin whose app wasn't granted stockroom:admin can't use admin tools"; `confirmations.test.ts` › a member is refused and never shown a confirmation |
| 7 | **SSRF through webhooks or CIMD**: a subscriber URL or client metadata URL points at an internal address or this server. | `checkCallbackUrl` (https only, public addresses only, re-checked at delivery, not this server's host), no redirects followed, bounded bodies and timeouts; the CIMD fetcher has the same rules. | Existing: `events-unit.test.ts`, `cimd-fetch.test.ts` |
| 8 | **Abuse and exhaustion**: one user or app floods the server. | Per-user limits in the `UserState` Durable Object: all tool calls (`CALL_LIMIT`, default 120 a minute), writes (`WRITE_LIMIT`, 20 a minute), event-subscription calls (30 a minute); Better Auth's own rate limits (in D1) on sign-in and registration; bounded inputs (section 5). | Existing: `rate-limit.test.ts`. Step 16: `hardening.test.ts` › the all-calls limit (reads count, refusal text and `_meta` bucket `calls`, per user, lists don't count); `security-unit.test.ts` › call limit (config 120 / 60, defaults) |
| 9 | **Secrets leaking** into code, logs, errors or results. | Secrets only as Worker secrets or git-ignored files; `withToolErrors` returns a reference, never the raw error; `loggableError` keeps only SQLSTATE codes from Postgres errors; audit lines hold IDs and outcomes only; the confirmation payload holds no secret (it is signed, not encrypted). Rotation in section 7. | Existing: `errors.test.ts`. Step 16: `hardening.test.ts` › "never logs arguments, results, emails, confirmation tokens or the access token"; `security-unit.test.ts` › binding not in the wire body, fail closed without a usable `CONFIRM_SECRET` |
| 10 | **Oversized or malformed input**: huge strings, deep JSON, odd characters. | Zod 4 schemas with lengths, ranges, enums and formats on every tool; plain-text display names; the SDK's request body limit; CSV size and row limits. | Existing: `create-order.test.ts`, `add-policy-document.test.ts`, `import-csv.test.ts`, `query-check.test.ts`. Step 16: `confirmations.test.ts` › a `confirmationToken` not in the token's shape is refused by the schema; `hardening.test.ts` › unsafe display names refused |
| 11 | **Unsafe rendering in widgets**: data shown as HTML in the client. | React renders text as text; `scripts/build-widgets.ts` refuses to build a widget using `dangerouslySetInnerHTML` or `innerHTML`; widgets are sandboxed by the host. | `hardening.test.ts` › "no widget renders tool data as raw HTML"; existing `widgets.test.ts` |
| 12 | **Repudiation**: nobody can tell who did something. | An audit line per tool call (`src/security/guard.ts`): time, tool, scope, company, user, app, request ID, outcome, duration. Never arguments, results or tokens. | `hardening.test.ts` › the audit log (one line per call with exactly the ten fields; outcomes `ok`, `confirmation_needed`, `error`; scope refusals never logged as `ok`); `security-unit.test.ts` › `auditOutcome` |

## 5. Input validation

Every tool's input is a Zod 4 `z.object` with required fields, enums, lengths, ranges and formats. Step 16 adds:

- `confirmationToken` on the six destructive tools: at most 2,000 characters in the codec's `v1.<body>.<mac>` shape.
- Plain-text display names (`isCleanText`, a Better Auth hook): no control, invisible or direction-changing characters, no markup, at most 100 characters.
- A per-user limit on all calls, so even valid input can't be sent without end.

## 6. Background work and service identities

| Work | Acts for | Re-checked right before acting |
| --- | --- | --- |
| Import batch (imports queue) | The admin who started it | Membership and admin role, before every batch |
| Sales report publish (Workflow) | The approver and the starter | Approver still admin, starter still member |
| Event delivery (events queue) | The subscriber | Still a member (and, for admin-only event types, still admin) before every POST |
| Report task (`tasks/*`) | The requester | Membership and role on every `tasks/*` call |
| Draft cleanup (`UserState` alarm) | **service:draft-cleanup** | Only deletes the one expired draft in its own object; no database access |
| Event relay (`EventHub` alarm) | **service:event-relay** | Reads only its own company's outbox and only enqueues; every delivery is re-checked by the consumer |
| Dead-letter consumers | **service:dead-letter** | Only mark the failed rows or deliveries; no business writes |

Service identities are names in the logs (`actor: "service:..."`), not tokens: they hold no user's rights, and each can do only the one narrow thing above.

## 7. Secrets and rotation

| Secret | Where | Rotate by | Effect of rotating |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret; `.dev.vars` locally | Generate with `npx auth secret`, then run `npx cf workers secrets update BETTER_AUTH_SECRET` in your own terminal | Sessions end and the encrypted signing keys can no longer be read: users reconnect. Rotate the JWKS keys at the same time. |
| `CONFIRM_SECRET` | Worker secret; `.dev.vars` locally | Generate 32 or more random bytes (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`), then `npx cf workers secrets update CONFIRM_SECRET` | Confirmations in flight (five minutes at most) are refused; users confirm again. |
| `mcp_connector` password | Neon role; Hyperdrive configs; `.env.neon` | `npm run db:connector -- step`, then update both Hyperdrive configs (`npx cf hyperdrive update ...`, run by hand because the request holds the password) | None for users once Hyperdrive has the new password. |
| Neon owner connection string | `.env.neon` (git-ignored), CI secrets | Reset the owner password in Neon, then update `.env.neon` and CI | Migrations and scripts need the new value. |
| Webhook signing secrets | `EventHub` (per subscription) | Unsubscribe and subscribe again | The subscriber gets a new secret. |

Never in code, logs, errors, tool results or the audit log. Never pasted into a chat: Claude writes the command, you run it and paste the value at its prompt.

## 8. Known limits

- A `confirmationToken` or confirmation `requestState` can be used more than once within its five minutes, by the same user and app, for the same arguments. Every confirmed tool is idempotent, so a repeat changes nothing more.
- The audit log lives in the Worker's logs (retained as Workers Logs keeps them), not in a tamper-evident store.
- Scopes are fixed when the user connects: an app connected without `stockroom:admin` must be reconnected to use admin tools.
