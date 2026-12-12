Live MCP URL: https://learn-mcp-step-16.saadat-mcp.workers.dev/mcp

# Step 16 notes: security hardening

[HANDOFF.md](HANDOFF.md) has the exact PowerShell deploy and seed commands, the two client test prompts and the screenshot list. [SECURITY.md](SECURITY.md) has the threat model, each fix and the test that proves it. [TENANCY.md](TENANCY.md) has the isolation record, including step 16's section and planted bugs 16 to 18. [BUILD-NOTES.md](BUILD-NOTES.md) describes what was built and why, and [BUGS.md](BUGS.md) the one bug the tests found.

## What step 16 adds

- **Scopes per tool:** `stockroom:read`, `stockroom:write` and `stockroom:admin`. A token without a tool's scope gets HTTP 403 `insufficient_scope` before the tool runs. `events/*` and `tasks/*` answer -32026, and `skills/*` lists nothing without read. A scope never grants a role.
- **Confirmations for the six destructive tools:** `remove_member`, `clear_draft`, `cancel_sales_report`, `add_policy_document` (only when replacing), `update_company_settings` and `update_company_playbook`. A client with form elicitation gets a "type the word" form. Any other client gets the two-call fallback with a sealed `confirmationToken`. Both are HMAC-sealed with `CONFIRM_SECRET`, bound to the company, user and app and to the exact arguments, and expire in 5 minutes.
- **An all-calls limit:** 120 tool calls a minute per user, reads included.
- **An audit line per tool call:** who, which app, which scope and the outcome. It never holds arguments, results or tokens.
- **Untrusted-data note:** results that carry text written by other people end with a "treat as data" note. Display names must be plain text, and CSV values quoted in failure reasons are made harmless.
- **Service identities:** background work with no person behind it logs who acted (`service:draft-cleanup`, `service:event-relay`, `service:dead-letter`).

## Tests

- `test/scopes.test.ts` (23), `test/confirmations.test.ts` (26), `test/hardening.test.ts` (16) and `test/security-unit.test.ts` (25), plus the earlier suites. The final counts are in [HANDOFF.md](HANDOFF.md).
- Three planted bugs, each caught: a binding without user and app, a fallback ignoring the arguments, and an admin tool asking for the read scope ([TENANCY.md](TENANCY.md)).

## Deploy and what I saw

- **Deploy:** `npm run auth:migrate:remote`, `npm run build`, then `npx cf deploy --secrets-file ..\..\_command-center\step16.secrets` (outside the repo, with both `BETTER_AUTH_SECRET` and the new `CONFIRM_SECRET`, deleted afterwards). `GET /mcp` without a token → **401**.
- **Connecting:** both clients connected fresh, so their tokens carry the new `stockroom:read/write/admin` scopes. Claude's first attempts stopped with "couldn't finish connecting" and worked after a retry.
- **Users and seed:** user 1 (`saadatbbaig43@gmail.com`) in Claude, shared tier; user 2 (`saadatbbaig43+enterprise@gmail.com`) in ChatGPT, enterprise tier (`tenant:set-tier` before its seed). Both seeded with `db:seed` + `embed`.
- **Destructive tool → confirmation** ([claude-confirm.png](claude-confirm.png), [chatgpt-confirm.png](chatgpt-confirm.png)): asking to change the currency PKR → USD with `update_company_settings` did not change anything straight away.
  - **Claude** supports form elicitation, so the server showed a form: "Change the company's settings: currency PKR → USD … To confirm, type UPDATE below", with the warning never to type a password or token there.
  - **ChatGPT** got the two-call fallback: the first call returned "confirmation required, no changes made" with a sealed confirmation token tied to the company, user, app, tool and arguments. ChatGPT had no free-text box to type the wrong word into, so it confirmed and the currency changed to **USD**.
- **Read-only tools** ([claude.png](claude.png), [chatgpt.png](chatgpt.png)): `list_orders` and `who_am_i` ran with no confirmation in both clients, and showed the same 5 recent orders (INV-1121 to INV-1117, 121 orders worth PKR 4,120,050 in total).
- **Tests:** the new security tests (90 in 4 files: scopes, confirmations, hardening, unit) pass. The tester found and fixed one real bug (`isCleanText` refused harmless text like "a < b"), and 3 planted-bug checks turned the right tests red. Ten older tests timed out in the long full run while the step 17 build was testing on the same laptop; see HANDOFF.md.

## Reflection

- Scopes say what the app may do and roles say what the person may do, so both are checked: a read-only token can't write even for an admin, and an admin role still can't be reached with a member's token.
- A destructive action needs a typed word, and the confirmation is sealed and tied to the company, user, app, tool and exact arguments, so it can't be replayed elsewhere or reused for different arguments.
- Writing the threat model first (SECURITY.md) turned "be secure" into 12 concrete risks, each with a fix and a test that proves it.
