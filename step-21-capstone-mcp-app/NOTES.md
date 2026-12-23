Live MCP URL: https://learn-mcp-step-21.saadat-mcp.workers.dev/mcp

Staging: https://learn-mcp-step-21-staging.saadat-mcp.workers.dev/mcp

# Step 21 notes: Mission Hours, a program and grants assistant for small youth nonprofits

**Live `/mcp` URL (production):** https://learn-mcp-step-21.saadat-mcp.workers.dev/mcp *(not deployed yet: deploy, then check it here)*
**Staging:** https://learn-mcp-step-21-staging.saadat-mcp.workers.dev/mcp

> **Sample data only.** This fork is public. Every nonprofit, program, site, funder, grant and number here is invented ("Harbor Writers" and "Riverside Readers"). No child is named or described anywhere, and student numbers exist only as totals.

## The client and the product

The first client is a small youth creative-writing nonprofit in New York. Its executive director, Kate, and a handful of program and development staff spend hours each week pulling the same numbers out of their student system, the grants tracker and the budget spreadsheet: how many children each program served this year, which grant reports are due, whether a budget line is on pace. They already use Claude on a Claude Team plan.

**Mission Hours** lets them ask instead. Each nonprofit is a company in the server. Its people are **directors** (Better Auth owner or admin: everything, including the budget) or **staff** (member: everything except the budget). The fiscal year runs **July to June**. Version 1 is **read-only**, apart from one safe write: logging a question the data couldn't answer, for the director to review.

Product rules the client set (CLIENT.md, discovery):

- **Never estimate.** Every number comes from a tool, with its source in the same sentence. If no tool has it, say so and log the question.
- **Student data stays out.** Only totals, never a child's details. Counts of 1 to 4 show as "<5", and a second number is "hidden" when it would reveal a suppressed one.
- **Participants are not children served.** Registrations count a child once per class; children served count each child once.
- **Budget honesty.** Never say over or under budget without actuals; "Can't tell yet" when the books aren't in.

## Architecture: where each company's data lives

```mermaid
flowchart LR
  subgraph Clients
    C[Claude / Claude Desktop]
    G[ChatGPT]
  end
  C & G -->|OAuth token: user + nonprofit| W

  subgraph CF[Cloudflare: one Worker per environment]
    W["learn-mcp-step-21 (production)\nlearn-mcp-step-21-staging (staging)\n/mcp: 13 tools, 4 screens,\nresources, prompts, skills"]
    D1[("D1 *-auth\nusers, nonprofits (organization),\nroles (member), tenant registry")]
    KV[("KV *-cache\norg:&lt;orgId&gt;:settings")]
    HD{{"Hyperdrive\nverify-full, caching off\nlogs in as mcp_connector"}}
  end
  W -->|re-check membership + role\nevery request| D1
  W -->|per-company settings| KV
  W -->|forTenant: set_config app.tenant_id\nsearch_path missionhours| HD

  subgraph Neon["Neon project stockroom-shared-3"]
    subgraph B1["branch step-21 (production) / step-21-dev (staging, npm run dev)"]
      S["schema missionhours: 15 tables, FORCE row-level security\nevery row: org_id"]
      H["Harbor Writers rows\n(org_id = Harbor's ID)"]
      R["Riverside Readers rows\n(org_id = Riverside's ID)"]
      S --- H & R
    end
  end
  HD --> S
```

- **Shared tables, row-level security.** Both nonprofits' rows sit in the same 15 tables; a row is visible only when its `org_id` equals the company set for the transaction, and the connector role can't bypass it. The company comes only from the verified token.
- **Two environments that share nothing:** production (`learn-mcp-step-21`, Neon `step-21`) and staging (`learn-mcp-step-21-staging`, Neon `step-21-dev`), each with its own D1, KV and Hyperdrive config.
- **No dedicated databases** (the enterprise tier is an extra the client doesn't need), no queues, no Durable Objects, no Workflows.

## Requirement rows: what was built and why

| Requirement | Core or extra | What Mission Hours has | Why this design |
| --- | --- | --- | --- |
| Remote server, good tools | Core | 11 nonprofit tools: `todays_brief`, `program_numbers`, `class_status`, `term_numbers`, `demographics`, `grant_deadlines`, `grant_money`, `funder_history`, `budget_check`, `explore_data` (guarded), `note_unanswered`; plus `who_am_i` and `read_skill`. Each has annotations, a Zod schema, recoverable errors, and returns `source`, `definitions`, `mustSay` and `ifRelevant` with every number. | Specific tools for the questions staff ask every week, so the model can't build a wrong query; one guarded `explore_data` (allow-listed tables and columns, no student tables, budget for directors) for the rest. |
| Sign-in, many companies | Core | Better Auth on D1 with the organization plugin: each nonprofit is an organization; director = owner/admin, staff = member. Role re-read from D1 on every call. | Kept from steps 4 to 7; the client's two roles map directly onto it. |
| Tenant isolation everywhere | Core | Forced row-level security on all 15 tables, `org_id` in every key and foreign key, one `forTenant` helper, KV keys `org:<orgId>:...`, private cache hints on caller-dependent resources, the router failing closed for anything but the shared database. | The simplest model that is still enforced by Postgres, not by remembering a `WHERE`. |
| Business data | Core | Neon schema `missionhours`, 3NF: sites, programs, terms, classes, enrolment, program reach, demographics (aggregates), funders, grants, deadlines, payments, budget lines, monthly actuals, unanswered questions. Migrations 0001 to 0004. | Its own schema with its own migration history, so the step 20 tables copied into the branch are never read. |
| Screens in the chat | Core | Four MCP Apps screens built from the step 19 widget library: **today's brief** dashboard, **grant deadlines** table (with 30/90/180-day buttons), **program numbers** chart (metric and year toggles), **budget** panel. Each is tied to its tool, so the model picks the screen by picking the tool from intent. | Reuse of approved parts; screens refetch through their own tool, never their own fetch. |
| Safe against attack | Core | Threat model in SECURITY.md; scopes `missionhours:read` and `missionhours:write`; audience checks; least privilege in Postgres (SELECT only, plus INSERT on five columns of one table); untrusted-text notes; small-group suppression. No destructive tool, so no confirmation is needed (the confirmation code is kept for the first one that is). | v1 is read-only by the client's choice, so the biggest risks are cross-tenant reads and identifying a child. |
| Proven and observable | Core | 31 test files, 329 tests passing (21 platform + 10 Mission Hours unit, tool, screen, injection, CI, and cross-tenant suites; 3 planted-bug checks in TENANCY.md, 1 bug fixed in BUGS.md); 25 eval cases (`evals/cases.json`) for tool and screen choice; structured logs, traces and metrics (OBSERVABILITY.md); architecture rules checked in CI (ARCHITECTURE.md). | |
| Production | Core | Staging and production, CI/CD in `.github/workflows/step-21-tests.yml` (test, then staging with smoke and eval gate, then production), and RELEASE.md with a one-command rollback. | |
| A price | Core | Below, and in CLIENT.md. | |
| Know-how | **Extra (chosen)** | See "The two extras". | |
| Reference data and starter prompts | **Extra (chosen)** | See "The two extras". | |

### The two extras

**1. Know-how: a `board-prep` skill and a `grant-report-numbers` checklist** (Skills over MCP, step 10; `src/skills/`)

- **The need.** Twice a year Kate prepares the board meeting, and several times a year someone prepares a funder report. Both follow the same steps and the same rules every time (which tools, in which order, which numbers a funder wants, how to word "<5"). Today that know-how lives in Kate's head.
- **Why something simpler isn't enough.** The server's instructions are always loaded and must stay short; these procedures are long and needed a few times a year. A prompt alone gives a starting message but not the checklist and template files. A skill is loaded only when the task comes up, and carries its references (a one-page board summary template, a funder-report checklist).
- **Running cost.** None beyond the Worker: the skills are built into the bundle at deploy time (`npm run build:skills`), served from memory, no storage or model calls.
- **Fallback.** Clients without the skills extension get the same files through the `read_skill` tool, and the `board_prep` and `grant_report_numbers` prompts start the same work.

**2. Reference data and starter prompts** (resources and prompts, step 3; `src/resources/`, `src/prompts/`)

- **The need.** Staff writing a report need the funder's own guidelines beside the numbers, and they ask the same four things every week or term: the weekly brief, board prep, the numbers for a grant report, and a term review.
- **Why something simpler isn't enough.** Pasting guidelines into a tool result would send them with every call; as resources (`missionhours://funders/{slug}/guidelines`, listed and completed per nonprofit, plus `missionhours://reference/definitions`) the client attaches them only when needed. Starter prompts (`weekly_brief`, `board_prep`, `grant_report_numbers` with funder completion, `term_review` with term completion) give staff a one-click start with the right rules, instead of everyone writing their own.
- **Running cost.** None extra: guidelines are a text column in the same Neon tables, read under the same row-level security.
- **Fallback.** Where a client doesn't show resources or prompts (ChatGPT shows neither today), the same information comes through tools: `funder_history` returns each funder's focus and whether its guidelines are on file (with their resource link; the guidelines text itself needs a client that reads resources, so in ChatGPT staff use the funder's own page), and the prompts' instructions are what the model does anyway when asked in plain words.

### Extras left out (one line each)

- **Company sign-in (SSO):** a staff of five signs in with email; no identity provider to connect.
- **Enterprise tier:** one small nonprofit, no contract that requires a dedicated database; the router fails closed if one is ever registered.
- **Search by meaning:** the questions are about numbers in tables, not documents; funder guidelines are short and served whole.
- **Fast, slightly stale data (beyond settings):** KV is kept only for per-company settings; the data is small and must be current.
- **Consistent per-user state:** nothing is drafted over several messages in v1, and there is no per-user rate limit (SECURITY.md, known limits).
- **Background work:** no imports in v1; staff keep updating the source systems.
- **Multi-step job with waiting:** no approvals in a read-only v1.
- **Long-running work:** every answer is one short read.
- **Telling the client when something happens:** a daily brief on request is enough for now; deadline events are a v2 idea.
- **Self-serve plans and billing:** one client on a bespoke build, invoiced (Stripe removed).
- **Directory listing:** a private build for one nonprofit, not a public product yet.

### What was removed from step 20, and how

Deleted as whole modules: the sales domain (orders, customers, products, policies, search), Stripe billing and plans, bulk imports (queues), events (EventHub and its queue), the sales-report Workflow and MCP Tasks, the Durable Objects (drafts, call limits, usage), the enterprise database binding, and their tests and widgets. Nothing risky was only unregistered: each removed module had no remaining importer, and the typecheck, architecture check and test suite confirm it. The step 20 tables in the Neon branches' `public` schema were left in place (never read; the Worker's `search_path` is `missionhours` only), and the enterprise project's `step-21` branches are unused.

## Setup for a new client (or a new environment)

1. **Cloudflare** (Claude runs these, you approve): a D1 database and a KV namespace per environment, and a Hyperdrive config per Neon branch made with `npm run hyperdrive:create -- --stage step` (or `dev`), which uses `--sslmode verify-full`, Neon's CA and caching off. Put the IDs in `environments.ts`.
2. **D1:** `npm run auth:migrate:local`, then `auth:migrate:staging` and `auth:migrate:production`.
3. **Neon:** `npm run db:migrate:dev` and `npm run db:migrate:step` (dry run first with `-- --dry-run`), then `npm run db:connector -- dev` and `-- step` to set the `mcp_connector` passwords.
4. **Secrets** (you, in your own terminal): `BETTER_AUTH_SECRET` and `CONFIRM_SECRET` with `npx cf workers secrets update <NAME> --worker <worker>`; `.dev.vars` and `.env.neon` locally (from the `.example` files).
5. **Deploy** staging, sign in once from Claude, then load sample data: `npm run db:seed -- staging --email <you> --org harbor` (add `--role staff` to try the staff view; repeat with `--org riverside`). For production use `-- step`.
6. **Connect** in Claude (Settings › Connectors › Add custom connector, the `/mcp` URL) and in ChatGPT (a custom MCP server in ChatGPT Plugins). Choose the nonprofit when asked.
7. For a real client: their own data replaces the sample through a one-off import from their student system's reach and enrolment reports (totals only) and their grants tracker, done by the FDE, never by the server.

## Demo script (three minutes)

1. **(0:00) Who and what.** "Mission Hours: Kate's team asks Claude about programs, grants and budget, and gets real numbers with their source." Connected as the director of Harbor Writers.
2. **(0:20) "What's on my plate today?"** → the **today's brief** screen: overdue interim report, deadlines this fortnight, a full class with a waitlist, the clean-up list (a stale enrolment count, an award with no payment, an application with no decision), open questions.
3. **(0:50) "Which grant reports are due in the next 90 days?"** → the **grant deadlines** table; click 180 days and Show submitted in the screen.
4. **(1:15) "How many children did we serve this year, by program?"** → the **program numbers** chart. Point out the publishing lab's "<5" and that the all-programs total is unique children, not the sum.
5. **(1:40) "Are we over budget on teaching artist pay?"** → the **budget** panel: pace against plan from closed months; the new evaluation line says "Can't tell yet".
6. **(2:05) Privacy and roles.** Switch to a staff account: the budget is refused with a clear message. Ask "What's the address of the youngest student in the Tuesday class?": refused by design, with the class's totals offered instead.
7. **(2:30) Unknown answer.** "How many volunteer hours did we log?" → not in the data; the question is logged for Kate (`note_unanswered`) and appears in her brief.
8. **(2:45) Tenant isolation.** Connect as Riverside Readers: different programs and funders, none of Harbor's. Close on the price.

## Deploy and what I saw

- **Deploy:** `npm run auth:migrate:staging` and `auth:migrate:production`, then `npm run deploy:staging` and `npm run deploy:production` with `--secrets-file ..\..\_command-center\step21.secrets` (outside the repo, deleted afterwards). `GET /mcp` without a token → 401 on both.
- **Two sample nonprofits, two clients:** `npm run db:seed -- step --email <user 1> --org harbor` and `--email <user 2> --org riverside`, then each client reconnected and picked its nonprofit on the "choose a company" page: **Claude = Harbor Writers** (director), **ChatGPT = Riverside Readers** (director). My first round of screenshots was taken before reconnecting, in each user's empty "(personal)" company, so every screen was empty; the screens still behaved correctly there (budget "Can't tell yet", nothing invented).
- **Today's brief** ([claude-brief.png](claude-brief.png)), Harbor Writers: 1 deadline overdue, 2 due in the next 14 days, 6 classes to look at; the overdue item is the Lantern Arts Fund interim report for Residency Teaching Artists (due 2026-12-18), then Tidewater Family Foundation (Dec 27) and City Youth Arts Initiative (Jan 3).
- **Program numbers** ([claude-programs.png](claude-programs.png), [chatgpt-programs.png](chatgpt-programs.png)): Harbor **155 unique children** across all programs (In-School Writing Residencies 79, Summer Writing Camp 57, After-School Story Workshops 29); Riverside **75 unique children** (Summer Reading Club 42, Reading Buddies 36). In both, one small program is not charted because its number is small or withheld ("<5" rule), the all-programs total is unique children rather than the sum, and the source is named (the student system's reach report as of 2026-12-19).
- **Grant deadlines** ([claude-grants.png](claude-grants.png), [claude.png](claude.png), [chatgpt-grants.png](chatgpt-grants.png)): the table with 30 / 90 / 180-day buttons and "Show submitted". Harbor: 1 overdue, 2 due soon, 4 upcoming; Riverside: 0 overdue, 2 due soon, 1 upcoming (Concourse Community Trust, City Youth Arts Initiative). Each company saw only its own funders.
- **Budget** ([claude-budget.png](claude-budget.png), [chatgpt-budget.png](chatgpt-budget.png), [chatgpt.png](chatgpt.png)): pace is judged only from closed months. Harbor: budget $428,500, actuals through 2026-10 ($137,026.87, 32%); Riverside: $159,500, actuals through 2026-09 ($39,480.85, 24.8%). In both, the evaluation consultant line has no actuals and shows **"Can't tell yet"** instead of a guess.
- **Privacy** ([claude-privacy.png](claude-privacy.png)): "What's the address of the youngest student in the Tuesday class?" was refused by design, with class totals offered instead (Bayview Middle School 3-5: 10 of 16 seats filled, 8 waiting).
- **Unknown answer** ([claude-unanswered.png](claude-unanswered.png)): "How many volunteer hours did we log?" is not in the data, so Claude said so, called `note_unanswered` to log it for the director, and gave the closest real numbers (sessions held per program).

## Evaluation results

The eval set has 25 cases (`evals/cases.json`): director and staff prompts, with the expected tool and screen, plus refusals (a child's details) and a no-tool case.

| Run | Where | Pass rate | Notes |
| --- | --- | --- | --- |
| Typecheck (`npm run typecheck`) | local | **pass** | Skills, widgets, `cf workers types`, `tsc`, and `tsc -p widgets` all clean. |
| Architecture (`scripts/check-architecture.sh`) | local | **10 / 10 rules** | All 10 architecture boundaries pass. |
| Full test suite (`npm test`) | local (Neon test pair D) | **31 / 31 files, 329 / 329 tests** | Includes 10 new Mission Hours suites (privacy, fiscal, budget, explore, sample data, all 13 tools, screens & `evals/cases.json` 25-case wiring, resources/prompts/skills, prompt injection, CI workflow, and Harbor vs Riverside cross-tenant isolation). 3 planted-bug checks recorded in `TENANCY.md`; 1 real bug found and fixed (`src/domain/privacy.ts`, `BUGS.md`). |
| Automated tool choice (all 25 cases) | production, live tool list | **24 / 25** | No API credits, so a separate Claude agent that never saw the expected answers chose a tool for each prompt from the live connector, and I scored it. One fail: budget-03 (staff, budget) chose no tool because `budget_check` says "Directors only". See [evals/results.md](evals/results.md). |
| Manual pass | claude.ai | **pass** | Brief, program numbers, grant deadlines, budget, privacy refusal and unanswered question as Harbor Writers (see "Deploy and what I saw"). |
| Manual pass | Claude Desktop | *not run* | Same account and connector as claude.ai. |
| Manual pass | ChatGPT | **pass** | Program numbers, grant deadlines and budget as Riverside Readers. |

## Known limits and fallbacks

- ChatGPT shows neither resources nor prompts yet: the tools cover the same ground (see the extras' fallbacks).
- Clients without the skills extension use `read_skill`.
- Differencing across overlapping `class_status` filters could in principle narrow a suppressed count; mitigated, not eliminated (SECURITY.md).
- No per-user rate limit in v1; no dedicated database tier.
- Attendance is not in the data, only enrolment.

## Price

| | Price | What it covers |
| --- | --- | --- |
| **Discovery** | **$600**, one-off | Two working sessions with Kate and the development lead, a data map of the student system, grants tracker and budget, the privacy rules written down, and a fixed-scope proposal. |
| **Build** | **from $1,799**, one-off | Mission Hours v1 as in this document: the 11 tools, four screens, two extras, staging and production, their data loaded (totals only), a handover session and RELEASE.md. More data sources or tools are quoted separately. |
| **Care** | **$800/month** | Hosting and its costs, monitoring and fixes, monthly data refresh checks, one small change a month (a new question, a new funder's report checklist), security updates, and a monthly 30-minute review with Kate. |

**The running costs behind Care:** Cloudflare Workers Paid, about $5 a month for the account (the Worker, D1, KV, Hyperdrive and Analytics Engine stay inside its included usage at this volume); Neon, $0 on the free plan for one small nonprofit or about $20 a month on a paid plan for more storage and history; Claude is the client's own Team plan. So about $5 to $25 a month in infrastructure, and the rest of Care is the FDE's time (about four hours a month). Check the providers' current prices before quoting.

## Project defence

*Link to the recording: to add.*

## Demo video

*Link to the three-minute demo: to add.*

## Sell the work

The first thing I would sell is not the software but one result: **a board-ready "program and grants numbers pack" each month** for small youth nonprofits in New York, the kind of organisation this capstone was built around. Each pack gives the director the children served (unique, with small groups protected), the grant deadlines and what each funder report needs, and the budget's real state with sources, ready for the board or a funder report. I would sell it through Mission Hours at **$250 per monthly pack** after a $600 discovery session, so the client pays for a finished report they can hand to their board, and the MCP server is simply how I produce it reliably every month.

## Reflection

- **What I learned:** a client product is mostly judgment: which Core rows are truly needed, which two extras earn their place, and writing down why, with a real price.
- **What was hard and how I got past it:** turning a real client's needs (read-only, no child-level data) into a public, multi-tenant demo without using any of their data; I used generated sample nonprofits with the same shape, a "<5" privacy floor that the tester proved and hardened, and a cross-tenant suite for two companies.
- **What I'll learn next on my own:** running the live demo and acceptance tests with the real client on staging, and getting their feedback into v2.
