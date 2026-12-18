# Observability: where to look when something breaks

The server writes three kinds of signal to Cloudflare. Each one answers a different question:

| Signal | Where it is | Answers |
|---|---|---|
| **Logs** (Workers Logs) | Dashboard → Workers → `learn-mcp-step-21` → Observability → Events, or `npx cf observability tail` | *What happened to this call, and why did it fail?* |
| **Traces** (Workers tracing plus our custom spans) | Dashboard → Observability → Traces, or `npx cf o11y telemetry query` | *Where did the time go: auth, D1, KV or the database?* |
| **Metrics** (Workers metrics plus the `learn_mcp_step_21_tool_calls` Analytics Engine dataset) | Dashboard → Workers → Metrics; SQL with `npx cf analytics-engine sql query` | *Which tool is slow or failing, for which company, and since when?* |

**Two environments.** Production is `learn-mcp-step-21` (dataset `learn_mcp_step_21_tool_calls`); staging is `learn-mcp-step-21-staging` (dataset `learn_mcp_step_21_staging_tool_calls`). Swap the Worker and dataset names below for staging. Each line carries the version ID it ran on, which is how you tell an old version from a new one during a gradual release ([RELEASE.md](RELEASE.md)).

As everywhere in this bootcamp, Claude runs the `cf` commands and you approve each one. Ask it to explain any flag you don't know.

## Logs

Every log line is one JSON object written by `src/observability/log.ts`, which is the only module that writes to the console (architecture rule 5). Each line has an `event` field. The ones to know:

| `event` | Written by | Means |
|---|---|---|
| `audit` | `src/security/guard.ts` | **One line per tool call**: `tool`, `scope`, `outcome` (`ok`, `error`, `rate_limited`, `confirmation_needed`, `exception`), `errorType` (`refused`, `forbidden`, `internal`, `rate_limited`, `confirmation_needed`, `exception`, or null), `ms`, `orgId`, `userId`, `clientId`, `requestId`, `traceId` |
| `tool_error` | `src/tools/errors.ts` | An unexpected error inside a tool. Its `reference` is the code the user was shown ("reference abc123"), so a support request finds its line |
| `db_connection_error` | `src/db/client.ts` | Neon or Hyperdrive couldn't be reached. `code` is the Postgres SQLSTATE |
| `db_route` | `src/db/router.ts` | Which database binding a request reached (names only) |

**What logs never contain:** tool arguments or results (so never a question someone asked, or a number shown), SQL parameters, access tokens, confirmation tokens (`requestState`), secrets or full email addresses. `log.ts` redacts fields with secret-like names, masks tokens, JWTs, URL passwords and emails in text (`a***@example.com`), removes the values of `BETTER_AUTH_SECRET` and `CONFIRM_SECRET` if they ever appear, and cuts long strings and deep objects short. Calls refused *before* the handler runs (a scope 403, unknown tool, invalid input) write no `audit` line; look for the HTTP status on the request's invocation log instead.

**Live logs while you reproduce a problem:**

```bash
npx cf observability tail --worker learn-mcp-step-21
```

## Traces

Cloudflare traces every request automatically (fetch, D1, KV, queues, Durable Objects). `src/observability/trace.ts` adds the spans that show *our* work:

```
/mcp request (root)                    missionhours.org_id, user_id, request_id, tier, client_id; http.route
 └─ execute_tool <tool>                gen_ai.tool.name, missionhours.scope, missionhours.outcome, error.type
     └─ db.transaction                 db.transaction.mode (read/write), missionhours.database, db.statements, db.transaction.outcome
         ├─ db.connect                 time spent getting a connection (Hyperdrive)
         └─ db.query × n               db.operation.name (SELECT, INSERT), db.response.returned_rows
```

Mission Hours has no background work (no queue, Durable Object or Workflow), so every trace is one request. `todays_brief` is the busiest: one transaction with about a dozen short queries.

**Finding a trace:** copy `traceId` from the `audit` line, or filter traces by `missionhours.request_id`, `missionhours.org_id` or `gen_ai.tool.name`. Span attributes follow the same rules as logs: IDs and categories only. A database error on a span records only its SQLSTATE code, never the message, because Postgres messages can quote row values.

**A slow call:** open its trace. If `db.connect` is long, the time goes on getting a connection (a cold Neon compute, or Hyperdrive), not on the query. If one `db.query` is long, run `npm run db:explain` on that query in Neon's SQL editor.

## Metrics

Each tool call writes one data point to Analytics Engine (`src/observability/metrics.ts`). It holds only names, categories, numbers and the company ID:

| Column | Holds |
|---|---|
| `blob1` | kind: always `tool` here |
| `blob2` | tool name |
| `blob3` | outcome |
| `blob4` | error type, empty on success |
| `blob5` | tier (always `shared` in v1) |
| `double1` | duration in ms |
| `double2` | always 1, for counting |
| `index1` | company ID (sampling is per company, so one busy company can't crowd out the rest) |

Ask Claude to run these with `npx cf analytics-engine sql query`:

```sql
-- Calls, failures and p95 duration per tool, last 24 hours
SELECT blob2 AS tool,
       SUM(_sample_interval * double2) AS calls,
       SUM(IF(blob4 != '', _sample_interval, 0)) AS failures,
       quantileWeighted(0.95)(double1, _sample_interval) AS p95_ms
FROM learn_mcp_step_21_tool_calls
WHERE blob1 = 'tool' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY tool
ORDER BY failures DESC, calls DESC

-- Which companies hit errors, by error type, last hour
SELECT index1 AS org_id, blob4 AS error_type, SUM(_sample_interval) AS n
FROM learn_mcp_step_21_tool_calls
WHERE blob4 != '' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY org_id, error_type
ORDER BY n DESC
```

The dataset is created on the first write after a deploy, so it is empty until the deployed server has handled a call. Locally (`npm run dev`, tests) no data points are written.

## When something breaks

1. **A user reports an error with a reference code.** Search the logs for the code (`tool_error` line), then open that line's trace.
2. **A tool "refuses".** Find the call's `audit` line by user and time. `errorType` `forbidden` on `budget_check` or `explore_data` means a staff account asked for director-only data (the role is re-read every call).
3. **A call fails for every user.** Run the metrics query above. If every tool fails, check for `db_connection_error` lines (Neon or Hyperdrive); if one tool fails, read its `tool_error` lines.
4. **A number looks wrong.** Logs never hold results. Re-run the same question as that user against staging (same sample data), and read the tool's `source` field, which names the table and filter it used.
5. **A client can't connect.** No `audit` line at all: look at the invocation logs for `/mcp` and the auth routes (`http.route`) to see the HTTP status.

Sampling is 100% for logs and traces (`cloudflare.config.ts`), which suits a low-traffic server. On a busy production server, lower the traces' `headSamplingRate` first.
