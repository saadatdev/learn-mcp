# Step 11 handoff

Built by Claude from the README's prompts 1 to 7, one after another. Nothing is
committed, pushed or deployed. The "For Saadi" list is everything only you can do.

## For Saadi

Things only you can do. Run each command in PowerShell from
`C:\Users\Admin\Desktop\hackathon\learn-mcp\step-11-durable-objects`, unless it says otherwise.

1. **Review, then commit in GitHub Desktop.** Nothing was committed, pushed or deployed.
   - **One file is outside the step folder:** `.github/workflows/step-11-tests.yml`, the CI. It is in the same concurrency group, `neon-test-branches`, as the step 08, 09 and 10 workflows, and reuses the `STEP08_*` secrets, so there's nothing to add on github.com.
   - **Already done for you:**
     - migration `0011_order_draft_id.sql` is applied to `step-11-dev` and `step-11` in both Neon projects;
     - the remote D1 `learn-mcp-step-11-auth` has both auth migrations;
     - `mcp_connector` has its passwords on all four branches.

2. **Free a Hyperdrive slot and create the enterprise config. The deploy fails until you do.**
   - The account has Cloudflare's maximum of 10 Hyperdrive configs, so `learn-mcp-step-11-enterprise` couldn't be created. `wrangler.jsonc` has a placeholder ID (all zeros) for `HYPERDRIVE_ENTERPRISE`.
   - **Which one to delete is your call,** because a deployed Worker whose Hyperdrive is deleted can no longer reach that database:
     - deleting a step's `-enterprise` config breaks only its enterprise companies;
     - deleting a shared one (for example `learn-mcp-step-06`) breaks that whole step.

     Pick a step that has already been graded; `learn-mcp-step-07-enterprise` does the least damage. The other option is a paid plan with a higher limit ([Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/)).
   ```powershell
   npx wrangler hyperdrive list
   npx wrangler hyperdrive delete <ID of the config you chose>
   npm run hyperdrive:create -- --database enterprise --ca-certificate-id 3a148502-4ff2-47d1-a4e6-5d6df2cfe610
   npx wrangler hyperdrive list
   ```
   - Copy the new `learn-mcp-step-11-enterprise` ID into `wrangler.jsonc` in place of `00000000000000000000000000000000`, and delete the `TODO(Saadi)` comment. Or ask Claude to do it with the ID.
   - Then check it with `npx wrangler hyperdrive get <new ID>`: `mcp_connector` on `ep-silent-haze`, `sslmode` `verify-full`, caching disabled.
   - The create script masks the password and passes it to Wrangler itself, so the password never appears in your terminal.

3. **Create the secrets file** with your one-liner: 48 random bytes as hex, `BETTER_AUTH_SECRET` only.
   ```powershell
   $b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "BETTER_AUTH_SECRET=" + (($b | ForEach-Object { $_.ToString("x2") }) -join "") | Set-Content -Encoding ascii -NoNewline ..\..\_command-center\step11.secrets
   ```
   - **The path is `..\..\_command-center`, not `..\_command-center`.** From this folder, `..\_command-center` means `learn-mcp\_command-center`. That folder doesn't exist, is **inside the repo** and is **not git-ignored**, so GitHub Desktop would offer to commit the secret.
   - `..\..\_command-center` is `C:\Users\Admin\Desktop\hackathon\_command-center`, the folder step 10's file was in (outside the repo).
   - If you really meant the other folder, add `_command-center/` to `.gitignore` first.

4. **Deploy.** I checked the build with `wrangler deploy --dry-run`: 1,543 KiB gzipped, bindings `USER_STATE` (Durable Object `UserState`), `CACHE`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`, and the vars `WRITE_LIMIT` and `WRITE_WINDOW_SECONDS`.
   ```powershell
   cd C:\Users\Admin\Desktop\hackathon\learn-mcp\step-11-durable-objects
   npm run typecheck; if ($?) { npm test }
   npm run build; if ($?) { npx wrangler deploy --secrets-file ..\..\_command-center\step11.secrets }
   curl.exe -s -o NUL -w "%{http_code}`n" https://learn-mcp-step-11.saadat-mcp.workers.dev/mcp
   ```
   - **What to expect:**
     - the first deploy applies the Durable Object migration `v1`, which creates the `UserState` class, and Wrangler says so;
     - the `curl` line should print `401` (no token).
   - Keep the secrets file until the screenshots are done (step 8 may redeploy), then delete it: `Remove-Item ..\..\_command-center\step11.secrets`.
   - Don't run `npm test` while a step 08 to 11 CI run is going: they share the test branches.

5. **Connect two users.** Add `https://learn-mcp-step-11.saadat-mcp.workers.dev/mcp` as a custom connector:
   - **user 1 in Claude** (will be shared tier);
   - **user 2 in ChatGPT** (will be enterprise tier).

   The D1 is new, so both sign up again. If ChatGPT jumps straight to "Allow access?" for the wrong account, delete the server's cookie first, as in step 07.

6. **Seed both companies, but only after both clients have connected.** The scripts find each company by the user's email, and `set-tier` must run before user 2's seed.
   ```powershell
   npm run db:seed -- step --email <user1 email>
   npm run embed -- step --email <user1 email> --policies company-a
   npm run tenant:set-tier -- step --email <user2 email> --tier enterprise
   npm run db:seed -- step --email <user2 email>
   npm run embed -- step --email <user2 email> --policies company-b
   ```

7. **A draft built over several messages, then submitted.** Do it in both clients. Send each line as a **separate message**, and wait for the answer before the next:
   1. `Start a draft order for bilal@bilalhardware.example: 10 boxes of Hex nut M8 (box of 100).`
   2. `Add 5 coils of Copper wire 2.5mm (90m coil) to my draft.`
   3. `Make the hex nuts 12 instead, and add 3 packs of Wall plugs 8mm (pack of 100).`
   4. `Show me my draft.`
   5. `That's right. Submit it.`

   **What to see:**
   - `add_to_draft` once per product (message 3 makes two calls);
   - `view_draft` showing 12 + 5 + 3 with prices and an estimated total;
   - `submit_draft` returning a new `INV-…` number and "The draft is now empty".

   **Optional, but a good screenshot:** after message 2, open a **new chat** and ask `What's in my draft order?`. The draft is still there, because it lives in your Durable Object and not in the chat.

8. **The rate-limit error.** The limit is **20 write-tool calls per user in any 60 seconds** (sliding). **The 21st write call within 60 seconds of the first is refused.** A slot comes back 60 seconds after the call that used it. Every write tool counts, including calls that fail validation. Read-only tools never count.
   - Start a **new chat** after step 7, so the draft is empty, and send:

     `Stress test my rate limit: call add_to_draft 30 times, all at once in parallel if you can, each with product "Wood screws 4x40 (box of 200)" and quantity 1. Don't stop at the first error: make all 30 calls, then tell me how many succeeded and quote the first error message word for word.`

   - **Expected:** 20 succeed, then this error:

     > Rate limit reached: you can make at most 20 changes (write-tool calls such as add_to_draft) every 60 seconds, and you have made 20 in the last 60 seconds. Nothing was done by this call. Try again in N seconds (after HH:MM:SS UTC); …

   - **If it doesn't trip:** some clients run "parallel" calls one after another, with a pause between them. At about 3 seconds or more per call, no 60 seconds ever holds 21 calls, because the oldest slots refill as fast as new ones are used. Try these in order:
     1. ask for **60 calls** ("make 60 calls, as fast as you can, don't stop");
     2. if it still doesn't trip, lower the limit for the screenshot only, **your choice**. The README asks for 20, so say in NOTES.md that you did this:
        ```powershell
        npm run build; if ($?) { npx wrangler deploy --var WRITE_LIMIT:5 }
        ```
        Then the 6th write call within 60 seconds is refused (ask for 10 calls). Afterwards, redeploy without `--var` to go back to 20 (`npm run build; if ($?) { npx wrangler deploy }`).
        - The secret is already set, so these redeploys shouldn't need it. If Wrangler says `BETTER_AUTH_SECRET` is missing, add `--secrets-file ..\..\_command-center\step11.secrets`.
   - **Then clean up:** wait for the time in the error, and ask `Clear my draft.` (`clear_draft` is a write too, so it is refused until then).

9. **Where to see the Durable Object in the Cloudflare dashboard:**
   - **Storage & databases → Durable Objects:** a namespace for class `UserState` of Worker `learn-mcp-step-11` (usually shown as `learn-mcp-step-11_UserState`). It shows the objects, their requests and storage.
     - **Objects are listed by ID, not by name:** an object's ID is a hash of its name, `org:<orgId>:user:<userId>`. You'll see one object per signed-in user who has used a draft or a write tool (two, after steps 7 and 8).
     - If your dashboard offers a data browser for SQLite-backed objects, the keys inside are `owner`, `draft` and `writes`.
   - **Workers & Pages → `learn-mcp-step-11` → Settings → Bindings** shows `USER_STATE → UserState`.
   - Menu names move around in the dashboard; if these differ, search for "Durable Objects".

10. **Screenshots:** save them in this folder, with anything private cropped out.
    - `claude.png` and `chatgpt.png` must each show **the draft built over several messages and submitted, and the rate-limit error**.
    - If one image can't hold both, save the error as `claude-rate-limit.png` and `chatgpt-rate-limit.png` as well, and mention them in NOTES.md.

11. **Check CI after you push:** **Actions → step-11 tests** should be green.

12. **NOTES.md:**
    - once the URL on the first line works, delete the "Not deployed yet" line;
    - fill in "Deploy and what I saw" (what each client did with parallel calls, how many writes went through before the error, the dashboard);
    - write your Reflection under the last heading (it's empty for you).

13. **Decide on the choices I made**, explained under each prompt. Say if you want any changed:
    - **`orders.draft_id` (migration 0011)** (Prompt 4), so a retried `submit_draft` can never save one draft twice.
    - **The limit stays at the README's 20 per 60 seconds** (Prompt 5), set in `wrangler.jsonc` vars so it can be lowered for a demo. It counts every call to a write tool, including ones that fail validation; calls the limit refuses aren't counted.
    - **`add_to_draft` takes one product per call** (Prompt 4). It reads naturally over several messages, and it makes the limit reachable from a client.
    - **A check inside the object** (Prompt 3), refusing any call that states another owner, in addition to the name.
    - **The idle object deletes all its storage** when the alarm finds nothing left (Prompt 6).

14. **Tag `step-11-done` and push** in GitHub Desktop, then update the form (SUBMITTING.md section 8). Step 11 isn't a milestone, so there's no defence video.

---

## Prompt 1: copy step 10 and set up step 11

- **Copied:** 170 files from `step-10-skills-over-mcp/`, using the same skip list as before: the bootcamp's `README.md`, `NOTES.md`, `HANDOFF.md`, screenshots, `evals/last-run*`, `node_modules/`, `.wrangler/`.
  - The existing `.dev.vars` and `.env.neon` were left alone.
  - `step-10` was replaced with `step-11` everywhere else: the Worker name, `package.json`, the server name, `BETTER_AUTH_URL`, the Hyperdrive names, scripts and tests.
- **`compatibility_date`:** `2026-12-11`, today in UTC.
- **Neon (no branches created):** the hosts in `.env.neon` were checked against the Neon API.
  - **Shared project:** `ep-old-frost` = `step-11`, `ep-red-hat` = `step-11-dev`, `ep-hidden-dawn` = `step-05-test`.
  - **Enterprise project:** `ep-silent-haze` = `step-11`, `ep-lingering-pond` = `step-11-dev`, `ep-delicate-math` = `enterprise-test`.
  - `npm run db:connector -- dev` and `-- step`: `mcp_connector` logs in on all four with `bypassrls=false`.
  - `npm run db:migrate:all`: 0 applied, 10 already applied on all four.
- **Cloudflare:**
  - D1 `learn-mcp-step-11-auth` (`d0d56cff-…`), with auth migrations 0001 and 0002 applied locally and remotely. The account now has 8 of its 10 D1 databases.
  - KV `learn-mcp-step-11-cache` (`846f9678…`).
  - Hyperdrive `learn-mcp-step-11` (`a68dab5c…`): `mcp_connector` on `ep-old-frost`, verify-full with CA `3a148502…`, caching disabled (checked with `wrangler hyperdrive get`).
  - **Hyperdrive `learn-mcp-step-11-enterprise` could NOT be created.** Cloudflare said "This account has reached its limit for how many Hyperdrives it can have (10)".
    - The ten are steps 06, 07 (×2), 08 (×2), 09 (×2), 10 (×2) and step 11's shared one.
    - Deleting an earlier step's config is outside what I may touch, so `wrangler.jsonc` has a placeholder ID (all zeros, with a TODO) for `HYPERDRIVE_ENTERPRISE`. You must create it before deploying ("For Saadi").
    - The tests don't use real Hyperdrive configs (Miniflare connects straight to the test branches), so nothing else is blocked.
- **Result:** `npm run typecheck` clean; `npm test` **39 files, 753 of 753 passed**.

## Prompt 2: Durable Objects in plain words, and the plan

Checked against the Cloudflare docs and the Workers types this step installs (`worker-configuration.d.ts`).

### Durable Objects in plain words

- **What one is:** a small single-threaded server with its own storage. You define a class; Cloudflare creates an instance (an "object") per **name** the first time something asks for it.
- **Naming:** `env.USER_STATE.getByName("org:A:user:7")` always reaches the same object, from any Worker copy anywhere. A different name means a different object with separate storage. Nothing else connects them.
- **Storage:** each object has a private SQLite database. We use the synchronous key-value API on top of it (`ctx.storage.kv.get/put/delete`).
  - It survives restarts and moves. Class fields (memory) don't: an object is evicted after a short idle time and rebuilt from storage on the next request.
  - Storage is private to the object; no other object or Worker can read it.
- **Consistency:** an object runs one request's code at a time.
  - While a method does only synchronous storage calls, nothing else can run in between, so read-check-write is atomic.
  - Output gates hold a reply until its writes are durable, so a client is never told "done" about a write that could be lost.
  - So a counter in an object can't be raced the way a KV counter can (practice question 1).
- **Alarms:** each object can set **one** alarm time for itself (`ctx.storage.setAlarm(t)`). The runtime wakes the object then and calls `alarm()`, even if no request ever arrives again, and retries the alarm if it throws. Setting a new time replaces the old one.

### The plan: `UserState`, one object per signed-in user

- **Name:** `tenantObjectName(tenant)` (step 7) = `org:<orgId>:user:<userId>`, from the verified tenant context.
  - Tools never take a name, a company or a user.
  - The object also stores its owner on first use, and refuses a call for anyone else (a second, independent check).
- **Holds:**
  1. **The draft order:** `draftId` (a UUID), customer email, order date, and lines (product name and quantity), with `createdAt` and `updatedAt`.
  2. **The write log for the rate limit:** the times of the caller's recent write-tool calls (at most `limit` timestamps).
- **Does not hold:** orders, prices, or anything another user must see. Orders stay in Neon under row-level security; prices are read from the catalog when the order is written.
- **Tools** (prompt 4): `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft`.
  - `submit_draft` reuses `createOrder()` (the same transaction, prices and D1 role re-check as `create_order`) and clears the draft only after the order is saved.
  - To make a retry safe (practice question 6), the order row records the draft's `draftId` (new migration `0011`, unique per company). Submitting the same draft twice returns the order already saved.
- **Rate limit** (prompt 5): a sliding window in the object, checked first in every write tool. The README asks for **20 calls per 60 seconds**.
- **Alarm** (prompt 6): each change to the draft sets the alarm for `updatedAt + 24 h`.
  - `alarm()` clears a draft untouched for 24 hours, or sets the alarm again if it was touched since.
  - When nothing is left, it deletes all of the object's storage.

### The /mcp handler stays stateless

`createMcpHandler` still builds a new `McpServer` per request from the request's tenant context, and keeps nothing in memory. A tool that needs the draft or the limit asks the user's `UserState` object, over RPC, during that call.

- **The old `McpAgent` pattern** made a Durable Object **per MCP session**: the session's transport and protocol state lived in it, so every request had to find "its" session object, and state belonged to a connection.
- **Here**, the protocol has no sessions (2026-07-28). The object belongs to a **user in a company**, not a connection. A user's draft is the same from Claude, ChatGPT or a second chat, and a new connection or a different Worker copy finds it by name.

**Result:** no code change in this prompt. Same run as prompt 1: typecheck clean, 753 of 753.

## Prompt 3: the UserState object, its binding and the naming test

- **What changed:**
  - `src/state/user-state.ts`: `class UserState extends DurableObject<Env>`, SQLite-backed, using `ctx.storage.kv`.
    - It records its **owner** (`{ orgId, userId }`) on first use, and every method refuses a call stating another owner with `{ ok: false, reason: "not-yours" }`.
    - The refusal is returned, not thrown: a throw inside an object shows up as an uncaught exception in workerd.
  - `src/state/user-state-client.ts`: `userState(tenant)` returns `env.USER_STATE.getByName(tenantObjectName(tenant))` and the owner to state. It is **the only code that reaches the binding** (a new rule in `test/for-tenant-only.test.ts` fails the build if anything else uses `env.USER_STATE`, `getByName`, `idFromName`, `idFromString` or `newUniqueId`).
  - `wrangler.jsonc`: the `USER_STATE` binding (class `UserState`), and migration `{ tag: "v1", new_sqlite_classes: ["UserState"] }`.
  - `src/index.ts` exports `UserState` (a Durable Object class must be exported from the main module).
- **Why the name must come from the verified IDs:** a name is the only thing that connects a request to an object, and whoever chooses the name chooses whose draft and whose limit they get.
  - If a tool took a name, or a `userId`, from its input, the model, or a prompt injection, could open another user's draft or spend another user's rate limit.
  - `protectMcp` resolves the company and user from the signed token and re-checks them in D1, so a name built from that context can only ever be the caller's.
  - The company is part of the name because a user ID isn't unique across companies: the same person in two companies has two drafts.
- **Tests (`test/user-state.test.ts`, 5):**
  - the name is `org:<orgId>:user:<userId>`;
  - IDs containing `:` or empty are refused;
  - **the same user ID in two companies gets two different object IDs, each object records only its own owner, and an object refuses a call that states the other company's owner;**
  - a fresh stub (as another Worker copy would make) reaches the same object.
- **Result:** `npm run typecheck` clean; `npm test` **40 files, 758 of 758 passed**.

## Prompt 4: the draft-order tools

- **What changed:**
  - `src/tools/draft-order.ts`, four tools. Each reaches only the caller's own `UserState` through `userState(tenant)`:
    - `add_to_draft`: one product per call, `quantity` added (or set with `replace: true`; `0` removes the line), plus an optional `customerEmail` and `orderDate`. The product and customer are checked against the caller's company before the draft changes, with the same "Not found in your company" wording as `create_order`.
    - `view_draft`: the lines with today's catalog prices, an estimated total, and `expiresAt` (24 hours after the last change).
    - `clear_draft`: throws the draft away; it saves nothing.
    - `submit_draft`: runs the same checks as `create_order` (`inputProblems`, then the D1 role re-check `orderWriterRole`), then calls `createOrder(..., { draftId })`. It clears the draft **only after** the order is committed, and only if the draft is still the one submitted (`finishSubmit` compares `draftId`).
  - `src/state/user-state.ts`: the draft methods (`getDraft`, `addToDraft`, `clearDraft`, `finishSubmit`), which use only synchronous `ctx.storage.kv` calls, so two changes arriving at once are applied one after the other.
  - **Migration `db/migrations/0011_order_draft_id.sql`** (new, additive): `orders.draft_id uuid` and a unique index on `(org_id, draft_id)` for rows that have one. Applied with `npm run db:migrate:all` to step-11 and step-11-dev in **both** Neon projects; the tests apply it to the test branches.
  - `src/tools/create-order.ts`:
    - `createOrder` takes an optional `draftId`. After taking the per-company lock, it looks for an order already saved from that draft and returns it with `alreadySaved: true` instead of saving a second order.
    - `create_order` itself is unchanged for callers: no `draftId` means `draft_id` is null.
  - `src/sales/draft.ts` (`DRAFT_PRODUCTS_SQL`) and `ORDER_FOR_DRAFT_SQL` in `src/sales/create-order.ts`; both filter `o.org_id = $1` / `p.org_id = $1`.
  - `src/server.ts`: the tools are registered, and the version is now 0.11.0.
- **Annotations:**

  | Tool | readOnly | destructive | idempotent | openWorld |
  | --- | --- | --- | --- | --- |
  | `add_to_draft` | false | false (only the user's draft) | **false** (adding twice adds twice) | false |
  | `view_draft` | true | false | true | false |
  | `clear_draft` | false | **true** (the draft is gone) | true | false |
  | `submit_draft` | false | false (adds an order) | **true** (the same draft gives the same order) | false |

- **Decision: why `draft_id` in Neon.** The Durable Object and Neon can't commit together. If the order commits and the call to clear the draft is lost, the user (or the model) retries `submit_draft`. Without a record of which draft made which order, that retry would save a second order. The unique index makes that impossible even under a race, and the retry returns the saved order with `alreadySaved: true`.
- **Tests:**
  - **New `test/draft-order.test.ts` (10):**
    - a draft built over six calls (add, add to the same line, set, remove, set the customer) and read back from a fresh request;
    - an unknown product or customer, removing a line that isn't there, and `quantity: 0` without `replace` are each refused, and the draft is unchanged;
    - submit saves an order priced from the catalog and empties the draft;
    - **the draft restored after a submit (a lost clear) returns the same order, with `alreadySaved: true` and no second row;**
    - submit with no lines, and with no customer, explains what is missing;
    - clear, then clear again;
    - two members of one company have separate drafts, and a member can submit;
    - `orgId`/`userId` smuggled into the arguments are ignored;
    - an enterprise company's draft checks its own catalog, and the order lands in its dedicated database;
    - the annotations above.
  - **Updated tests:**
    - `tool-list` (24 tools);
    - `sales-sql` and `query-check` (both new queries);
    - `data-matrix`: A has a draft holding its marker product, and `view_draft` as B or C shows none of it;
    - `tenancy/cross-tenant`: `view_draft`, and `add_to_draft` with B's product or customer.
- **Result:** `npm run typecheck` clean.
  - `npm test`: **41 files, 781 of 783** on the first run. The 2 failures were network errors reaching Neon ("TLS handshake failed", 70-second calls) in `list_orders` and `get_sales_summary`, which this prompt doesn't touch.
  - A re-run of those two files passed **150 of 150**, so **783 of 783**.

## Prompt 5: the write rate limit

- **The limit:** at most **20 write-tool calls per user in any 60 seconds**, as the README asks.
  - It is a sliding window: a slot comes back exactly 60 seconds after the call that used it.
  - It is set by two vars in `wrangler.jsonc`, `WRITE_LIMIT: "20"` and `WRITE_WINDOW_SECONDS: "60"`. A missing or invalid value falls back to 20/60, so a typo can never switch the limit off.
- **Where it is counted:** in the caller's own `UserState` object (`org:<orgId>:user:<userId>`).
  - `hitWriteLimit(owner, limit, windowMs, now)` keeps the times of the allowed calls (never more than 20) under the key `writes`.
  - It is **synchronous, with no `await`**, so a read-check-write can't be interleaved: 25 calls arriving at once are answered one after another.
  - Refused calls aren't recorded, so retrying early doesn't push the wait further away.
- **Where it is checked:** `src/tools/rate-limit.ts` exports `limitWrites(tenant, tool, handler)`, which wraps the handler of **every write tool**, inside `withToolErrors`.
  - The nine write tools are `create_order`, `update_company_settings`, `invite_member`, `remove_member`, `add_policy_document`, `update_company_playbook`, `add_to_draft`, `clear_draft` and `submit_draft`.
  - The check runs **first**, before validation, the role check or any database work. So a refused call does nothing, and a call refused for another reason (a typo in a product name, say) still counts.
  - Read-only tools are never limited.
- **The error** is a recoverable `isError` result, for example:
  > Rate limit reached: you can make at most 20 changes (write-tool calls such as add_to_draft) every 60 seconds, and you have made 20 in the last 60 seconds. Nothing was done by this call. Try again in 37 seconds (after 14:02:37 UTC); calling sooner gets this same answer. Read-only tools such as view_draft and list_orders still work now. Tell the user, and wait before retrying.
- **Tests: new `test/rate-limit.test.ts` (9):**
  - the deployed setting is 20 per 60 s;
  - **25 truly simultaneous calls to the object (`Promise.all`, all sent before any answer): exactly 20 allowed, each seeing a different count, and 5 refused with `retryAfterMs` 60,000;**
  - the window slides to the millisecond (refused at +59,999 ms, allowed at +60,000, and the next slot one second later);
  - the same user ID in another company has its own limit;
  - an object refuses to count for anyone but its owner;
  - the exact error text;
  - **25 simultaneous `add_to_draft` calls through `/mcp`: 20 applied, 5 refused, and the draft holds exactly 20 (no lost update);**
  - **every write tool in `tools/list` (anything with `readOnlyHint: false`) refuses once the limit is reached, and nothing changes.** A new write tool that isn't wrapped fails this test;
  - read-only tools still answer.
- **Existing test changed:** `test/draft-order.test.ts` made 21 write calls as Alice in under a minute. Its later tests now use a second company owner, Dana. The limit stays real in the tests, the same as deployed.
- **Result:** `npm run typecheck` clean.
  - `npm test`: **42 files, 789 of 792** on the full run. The 3 failures were exactly the draft-order case above.
  - After the fix, `draft-order` passed **10 of 10**, so **792 of 792**.

## Prompt 6: an alarm clears an abandoned draft

- **What changed (`src/state/user-state.ts`):**
  - **Setting the alarm:** every change to the draft calls `setAlarm(updatedAt + 24h)`. An object has one alarm, so each change moves it rather than adding another. `clearDraft` and a successful `finishSubmit` remove it (`deleteAlarm`), because there is nothing left to clean.
  - **`alarm()` when it runs:**
    - A draft untouched for 24 hours is deleted (logged as `draft_expired`, with the line count only).
    - A draft changed since the alarm was set gets a new alarm instead.
    - Rate-limit times older than the longest allowed window are dropped.
    - If nothing is left but the owner record, `deleteAll()` empties the object completely.
    - It is safe to run twice (Cloudflare retries an alarm that throws).
  - **Expiry is also checked on every read** (`liveDraft`). If an alarm is late, an expired draft is still never shown, added to or submitted. Adding to it starts a new draft with a new `draftId`.
- **What happens to the object when no requests arrive:**
  - A Durable Object is only **in memory while it is working**. A few seconds after its last request it goes idle and Cloudflare **evicts** it: its memory (class fields, anything not written to storage) is gone.
  - Its **storage stays**: the draft, the owner and the rate-limit times are in the object's own SQLite database. That is why `UserState` keeps nothing in fields.
  - An idle object costs nothing to run (no duration charge while evicted); only its few stored rows count towards storage.
  - The **alarm** is stored with the object. When its time comes, Cloudflare starts the object just to run `alarm()`, even if no user request ever arrives again.
  - So an abandoned draft is cleared after 24 hours, and an idle user's object ends up storing **nothing at all**.
  - The next request for that user recreates the object, empty, under the same name `org:<orgId>:user:<userId>`.
- **Tests: new `test/draft-alarm.test.ts` (6).** They run the alarm on demand with `runDurableObjectAlarm` and age the draft with `runInDurableObject` instead of waiting a day:
  - the alarm is set at `updatedAt + 24h`, and moves on each change;
  - a 25-hour-old draft is deleted, and the object is left with no keys and no alarm;
  - a 23-hour-old draft is kept and re-alarmed;
  - recent rate-limit times survive the cleanup;
  - clear and submit remove the alarm;
  - an expired draft is never shown or extended, even before the alarm runs.
- **Result:** `npm run typecheck` clean; `npm test` **43 files, 798 of 798 passed** (first run, no retries).

## Prompt 7: ready to deploy (everything except the deploy)

- **CI:** `.github/workflows/step-11-tests.yml` is a copy of step 10's, pointed at this folder.
  - It uses the same concurrency group, `neon-test-branches`, so it never overlaps the step 08, 09 and 10 runs on the shared test branches.
  - It uses the same `STEP08_TEST_DATABASE_URL` and `STEP08_TEST_ENTERPRISE_DATABASE_URL` secrets.
  - The Durable Object tests run in the local Workers runtime, so CI needs no Cloudflare login.
- **Dry run:** `npx wrangler deploy --dry-run` builds the Worker without uploading it.
  - **Size:** 7,911 KiB, or 1,543 KiB gzipped.
  - **Bindings:** `USER_STATE` (Durable Object `UserState`), `CACHE`, `AUTH_DB` (`learn-mcp-step-11-auth`), `HYPERDRIVE` (`a68dab5c…`), `HYPERDRIVE_ENTERPRISE` (**placeholder, all zeros**), `AI`, plus the vars `BETTER_AUTH_URL`, `WRITE_LIMIT` "20" and `WRITE_WINDOW_SECONDS` "60".
  - The dry run doesn't check Hyperdrive IDs, so a real deploy still needs "For Saadi" step 2 first. `wrangler hyperdrive list` still shows 10 configs.
- **The secrets file path:** the request said `..\_command-center\step11.secrets`. From this folder that is `learn-mcp\_command-center`, which doesn't exist, is inside the repo and isn't git-ignored. The commands in "For Saadi" use `..\..\_command-center\step11.secrets` (`hackathon\_command-center`, where step 10's file was) and explain why.
- **TENANCY.md:** a new "Step 11: per-user state (Durable Objects)" section, and a fourth planted bug:
  - **The bug:** the object named `user:<userId>`, without the company.
  - **What noticed:** 4 tests went red in 2 files (`user-state` 3, `rate-limit` 1).
  - **No leak even with the bug in place:** the owner check inside the object refused the second company.
  - The file was restored byte for byte from a copy, and those tests passed again (14 of 14).
- **NOTES.md:**
  - it starts with the live URL line and a "Not deployed yet" line to delete;
  - it covers the resources, what step 11 added (including the 20-per-60-seconds limit) and tenant isolation;
  - "Deploy and what I saw" is left for you, and it ends with an empty `## Reflection` heading.
- **Client prompts:** "For Saadi" steps 7 and 8 have the multi-message draft, the rate-limit prompt and what to do if a client runs parallel calls too slowly. Step 9 says where the object shows in the dashboard.
- **The proof with truly simultaneous calls** is in the unit tests (Prompt 5): 25 calls to the object at once let exactly 20 through, and 25 `add_to_draft` calls through `/mcp` at once apply exactly 20 with none lost.
- **Not done (yours):** the deploy, both client runs, screenshots, the Reflection, the tag and the form.
- **Final result:** `npm run typecheck` clean; `npm test` **43 files, 798 of 798 passed** (the full run at the end of prompt 6; prompt 7 changed only docs and the CI file, plus the planted bug, which was undone).
