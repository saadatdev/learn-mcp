Live /mcp URL: https://learn-mcp-step-04.saadat-mcp.workers.dev/mcp

# Step 04: Auth with Better Auth + D1, companies and roles

**Done when:** a user signs in from Claude through OAuth, lands in a company with a role, sees and changes only their own notes, a member is refused the admin tool, and a second account can't see the first account's notes.

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| OAuth server | `src/auth/auth.ts`, `src/auth/options.ts` | Better Auth with `mcp()` (the OAuth server), `cimd()` (Client ID Metadata Documents), `jwt()` and the `organization` plugin. Dynamic Client Registration stays only as the spec's fallback. |
| Sign-in database | D1 `learn-mcp-step-04-auth`, `migrations/0001_better_auth.sql` | Users, sessions, OAuth clients, signing keys, companies and memberships. Generated with Better Auth's CLI (`npx auth generate`), applied locally and with `--remote`. |
| Protected `/mcp` | `src/auth/identity.ts` | No token → `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`, which is how Claude finds the sign-in. |
| Sign-in and consent pages | `src/auth/pages.ts`, `src/auth/routes.ts` | Email sign-up/sign-in, choosing a company, and the consent screen. |
| Per-user notes | `src/notes/store.ts`, `src/server.ts` | Every KV key is `org:<orgId>:user:<userId>:note:<noteId>`. |
| New tools | `who_am_i`, `list_company_members` (admin only) | `who_am_i` shows the signed-in user, company and role. Members get a 403-style error from `list_company_members`. |

## How one request is checked (the path I'd walk through in a defence)

1. Claude sends `Authorization: Bearer <token>` to `/mcp`.
2. `protectMcp` → Better Auth's `requireMcpAuth` checks the token's **signature** (keys in D1), **issuer**, **audience** (must be exactly this server's `/mcp` URL) and **expiry**.
3. The user (`sub`) and the company chosen at sign-in (`org_id`) are read **from the verified token only**.
4. The role is looked up in D1's `member` table **on every request**. If the person is no longer a member, the request gets a 403 straight away, even with a token that hasn't expired.
5. The identity travels to the MCP server factory as `authInfo`. The factory builds a notes store **already bound to** `org:<orgId>:user:<userId>`, and only that store is handed to the tools and the resources.
6. If the identity is missing or malformed, `identityFrom()` throws: the server fails closed.

## Choices I made (and why)

- **No tool takes a user or company ID as an argument.** If a tool accepted one, a model (or an attacker) could just ask for someone else's. The ID comes from the token.
- **The store is bound to the caller before any tool sees it**, instead of each tool adding the prefix. One place to get right, not six. A pattern check also refuses a scope with extra colons, so an ID can't climb out of its prefix.
- **The role is read from the database every time**, not from the token, so removing a member or demoting an admin works on their next call, not when their token expires.
- **`list_company_members` is still listed for members.** A stateless server builds the same tool list for everyone, and hiding a tool isn't a control. The check inside the tool is.
- **The Worker refuses to start with a weak secret** (`src/auth/secret.ts`): missing, shorter than 32 characters, or a known placeholder. Better Auth only warns about a short one, and its default-secret check relies on `NODE_ENV`, which Workers don't set.
- **`zod/v4` is aliased to `zod`** in `wrangler.jsonc`, so the bundle has one copy of Zod (the `ZodLazy is not a constructor` problem the step warns about).

## Security review (prompt 8): what was fixed

1. **Consent-page spoofing.** With Dynamic Client Registration any app can call itself "Claude". The consent page now shows where the code will be sent, and marks a self-registered name as "a name the app gave itself, not verified". CIMD apps show their verified host.
2. **Weak secrets** now stop the Worker at startup (above).
3. **The CIMD fetcher could fetch from our own host**, which would make the consent page show our trusted name for someone else's app. It now refuses its own host, private addresses and cloud metadata hosts, refuses redirects (301, 302, 303, 307, 308) and lets 304 Not Modified through, each with a test.

Also covered by tests: expired token, the ID token used as an access token, an unsigned token, a token in the URL instead of the header, a token for another server, `http`/`javascript:`/fragment redirect URIs, cross-site requests to the cookie endpoints (403), and no credentials allowed across origins.

## Known risks I left

- **Access tokens stay valid for up to an hour** after consent is withdrawn (Better Auth's default). The per-request membership check still cuts off removed members.
- **Email addresses aren't verified** (no email service yet), so someone could sign up with another person's address. It matters once invitations or SSO link accounts by email.

## Tests

`npm test` → 122 tests passing at the end of prompt 8, including `isolation.test.ts` (one user can't read, list or delete another user's note; a member can't call the admin tool) and `protect-mcp.test.ts` (missing, bad, edited, foreign and expired tokens; removed and demoted members).

## Run locally

```bash
cd step-04-auth
npm install
cp .dev.vars.example .dev.vars   # set BETTER_AUTH_SECRET from `npx auth secret`
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npm run dev                      # http://localhost:8787/mcp
```

## Deploying (a gotcha)

The wrangler config marks `BETTER_AUTH_SECRET` as required, so the **first** `wrangler deploy` fails, and `wrangler secret put` can't run on a Worker that doesn't exist yet. I generated a random 96-character secret into a temporary file outside the repo, deployed with `npx wrangler deploy --secrets-file <file>`, and deleted the file. Later deploys are a plain `npm run deploy`. I also ran `npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote` so the tables exist on Cloudflare, not just locally.

## What I saw in the clients

- **Claude:** adding the connector opened my own sign-in page. I signed up, Claude connected, and `who_am_i` showed me as **admin** of "saadat baig (personal)", the company created on first sign-in. I saved "Acme order: 40 units by 15 Dec" and listed it (`claude.png`).
- **KV listing lag, again.** Right after saving, `list_notes` said "no notes yet" while `get_note` found the note by its id. A minute later the list showed it. Reading a key is immediate; KV's list is eventually consistent (up to about 60 seconds). Not a scoping bug: create, get and list all use the same bound prefix.
- **Isolation, by hand.** A second account signed in from a different Claude account and asked to list notes: "There are no notes yet." (`isolation.png`). Account A's note was there the whole time.
- **ChatGPT:** connected the deployed server (`https://learn-mcp-step-04.saadat-mcp.workers.dev/mcp`) over OAuth (CIMD works on the deployed Worker). Signed in as a separate account (`lehraib` / `lehraib (personal)`, role `admin`) and asked *"Who am I signed in as on Stockroom notes, and what notes do I have right now?"* — `who_am_i` returned the signed-in account, personal company, and `Admin` role, and `list_notes` confirmed none of Account A's notes were visible (`chatgpt.png`).

## Defence video #1

Project defence (milestone 1, step 04): https://www.loom.com/share/2ed7664df7814ced9d4ded8538272638

## Reflection

<!-- Three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own. -->

- What I learned: who the caller is must come only from a verified token, and what they may do must be checked against the database on every request, because a token can outlive a membership.
- What was hard, and how I got past it: the first deploy failed because the secret was required before the Worker existed, so `wrangler secret put` couldn't run; I deployed once with a temporary secrets file outside the repo and then deleted it.
- What I will learn next on my own: how a relational database (Neon Postgres) and normal forms replace these KV notes in step 05.
