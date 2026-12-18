# Architecture: Mission Hours (step 21)

> **Status: proposed.** Every rule below describes what the code does today, and `scripts/check-architecture.sh` checks all ten. Read each rule and decide whether to keep, change or drop it, then change **Decision** from *proposed* to *kept* (or edit the rule). Once a rule is decided, an agent may *propose* a change to it, but a rule and the code it governs never change in the same commit.

Coding agents write most changes to this server, and nobody reads every line. These boundaries are what a reviewer checks instead. They keep the parts that must be right in **one place each**, where the tests aim hardest: tenant isolation in the database module, small-group suppression in the domain modules, redaction in the log module.

## The shape of the server

```
src/index.ts            fetch only: auth routes, auth pages, /mcp (protectMcp). No queue, cron, Durable Object or Workflow.
src/server.ts           one McpServer per request: the client's rules (instructions), the guard, then every tool, resource, prompt and screen
src/auth/               Better Auth on D1 (organizations = nonprofits; owner/admin = director, member = staff), token checks, sign-in pages
src/tenant/             who the request is for (context.ts: company and role re-read from D1 every request), the KV settings cache
src/db/                 the ONLY database access: client.ts (forTenant, search_path missionhours), router.ts (shared database only)
src/domain/             all business SQL and rules: fiscal year, privacy (suppression), programs, grants, budget, brief checks, explore, unanswered
src/contracts/          Zod output schemas, shared by tools and widgets
src/tools/              one file per tool (or a small group): validate input, call a domain module, shape the answer with source and notes
src/resources/ prompts/ skills/   the extras: funder guidelines and definitions, four starter prompts, two skills
src/security/           scopes, confirmations (kept, unused in v1), the audit/tool-call line (guard.ts), untrusted-text notes
src/observability/      log.ts (the only console writer), trace.ts (spans), metrics.ts
src/ui/                 the four screen pages (built from widgets/, generated)
src/environment.ts      which environment this is (STAGE) and the only place resource names are built
```

## Rules

| # | Rule | Why | Decision |
|---|---|---|---|
| 1 | Only `src/db/client.ts` imports the Postgres driver (`pg`). | One module owns connections, so no tool can open one that skips row-level security. | proposed |
| 2 | Only `src/db/client.ts` opens a transaction or sets the tenant (`BEGIN`, `SET LOCAL`, `set_config`). Everything else runs SQL through `forTenant`. | The company is set per transaction in one helper; a second copy is where a leak would start. | proposed |
| 3 | Only `src/db/` and `src/tenant/` reach the Hyperdrive binding. | Where a company's data lives is decided by the tenant router, never by a tool. | proposed |
| 4 | Only `src/tenant/cache.ts` touches the KV namespace, with keys built from the verified company (`org:<orgId>:...`). | A key built anywhere else could forget the company. | proposed |
| 5 | Only `src/observability/log.ts` writes to the console. | All logs pass through one redactor: no secrets, tokens, emails, questions or arguments reach Workers Logs. | proposed |
| 6 | No tool input schema has a company or user ID field (`orgId`, `userId`, `companyId`, `tenantId` and their snake_case forms). | The tenant comes only from the verified token. | proposed |
| 7 | `BETTER_AUTH_SECRET` and `CONFIRM_SECRET` are read only by `src/auth/`, `src/security/confirm.ts` and `src/observability/log.ts` (which reads them only to scrub them). | Fewer readers, fewer places a secret can leak. | proposed |
| 8 | Business SQL lives only in `src/domain/` (plus `src/db/`, `src/auth/` and `src/tenant/` for their own tables). Tools, resources, prompts, skills and widgets hold none. | Every query is in a file a reviewer reads for tenant scoping and suppression, and tools stay thin. | proposed |
| 9 | The three student tables (`class_enrolment`, `program_reach`, `demographic_counts`) are named only in `src/domain/programs.ts`, `demographics.ts`, `brief.ts` and `explore.ts` (which lists them only to refuse them). | Every student count passes through `src/domain/privacy.ts` ("<5", "hidden") on its way out; a new reader elsewhere could skip it. | proposed |
| 10 | The one write: only `src/domain/unanswered.ts` has an `INSERT`, and only `src/tools/note-unanswered.ts` opens a write transaction (`write: true`). | v1 is read-only by the client's decision. The connector role's grants enforce it in Postgres too (SELECT only, plus INSERT on five columns of `unanswered_questions`). | proposed |

## Rules a search can't check

These stay true through review and the tests, not the script:

- Every tool call passes through `guard.ts` (scope, audit line, span, untrusted-text note). *Covered by `test/scopes.test.ts` and `test/security-unit.test.ts`.*
- Every student count shown is suppressed below the company's `min_group_size` (never below 5), and a second cell is hidden when one is. *Covered by the privacy unit tests Antigravity adds; the code is `src/domain/privacy.ts`.*
- No tool says a budget line is over or under without actuals. *Covered by budget tests; the code is `src/domain/budget.ts`.*
- Span attributes and log fields carry IDs and categories only, never arguments, results or personal data. *Covered by the logging tests.*

## Checking it

```bash
npm run check:architecture     # bash scripts/check-architecture.sh
```

It prints ✓ or ✗ per rule, with file and line for every violation. Exit code 1 means a rule is broken. Exit code 2 means the check couldn't run (a folder is missing or a search failed), so a broken check never passes silently. Its top comment lists what a text search can't catch.
