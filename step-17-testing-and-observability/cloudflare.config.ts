import { bindings, defineConfig, exports, triggers } from "cf/config";
// Imported (not named by path) so cf infers the Worker's exports too: the
// UserState Durable Object and the Workflow get their real types in Env.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 17's Worker (copied from step 16, which copied step 15's), configured for the Cloudflare CLI (`cf` 1.x) and built with
// Cloudflare's Vite plugin (vite.config.ts). Steps 1 to 12 used wrangler.jsonc;
// this file was generated from step 12's with `cf migrate`, then finished by
// hand: the Workflow below is new, and the D1 migrations folder moved to the
// `--dir` option of `cf d1 migrations apply` (see package.json).
//
// No value in this file is a secret. The resource IDs give no access without
// your Cloudflare login. Secrets are declared with bindings.secret() and set
// outside the file (.dev.vars locally, `cf deploy --secrets-file` deployed).

/** The Workflow's name (also in src/reports/params.ts). It carries the step number, like the queues, so no later step that copies this file shares its runs. */
const SALES_REPORT_WORKFLOW = "learn-mcp-step-17-sales-report";

/**
 * Locally only (`npm run dev`): scripts/dev.ts puts each tenant database's
 * dev-branch connection string (as mcp_connector) in the environment, and this
 * file reads it here, so the password never sits in a file. Deployed, the
 * Worker uses the Hyperdrive configs by ID and ignores `dev`.
 */
const localDatabase = (binding: string) => {
  const connectionString = process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`];
  return connectionString ? { dev: { connectionString } } : {};
};

export default defineConfig({
	worker: {
		name: "learn-mcp-step-17",
		// Today's date (UTC) when this step was created. No nodejs_compat flag:
		// Node.js compatibility is on by default from 2026-08-04.
		compatibilityDate: "2026-12-12",
		entrypoint,
		// Publish to learn-mcp-step-17.<your-subdomain>.workers.dev: the public /mcp URL.
		workersDev: true,
		// Step 17: Workers Logs and traces, both kept by Cloudflare and queryable in the
		// dashboard (Observability) or with `npx cf o11y`. Every request is sampled
		// (rate 1): this is a bootcamp server with little traffic; a busy production
		// server would lower the trace rate first. Query strings are redacted, because
		// an OAuth callback URL carries a code. The custom spans and log fields are in
		// src/observability/ (OBSERVABILITY.md).
		observability: {
			enabled: true,
			redactQueryString: true,
			logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
			traces: { enabled: true, headSamplingRate: 1 },
		},
		triggers: [
			// Background order imports (step 12). This same Worker consumes both queues
			// in its queue() handler (src/imports/consumer.ts). Both names carry the step
			// number: a queue has one consumer, so a later step copying these names would
			// take this step's messages.
			triggers.queue({
				name: "learn-mcp-step-17-order-imports",
				// Up to 5 messages (250 rows) per call: each message is one Neon transaction.
				maxBatchSize: 5,
				// Or whatever arrived within 5 seconds, so a small import starts quickly.
				maxBatchTimeout: 5,
				// A message that fails 3 more times (4 deliveries in all) goes to the DLQ.
				maxRetries: 3,
				// 10 seconds before a retry by default; the consumer asks for longer as attempts grow.
				retryDelay: 10,
				deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
				// At most 2 consumer calls at once, so imports never crowd out the chat's queries.
				maxConcurrency: 2,
			}),
			// Step 15: webhook deliveries, one message per (event, subscription), sent by
			// the company's EventHub relay and consumed by src/events/consumer.ts.
			triggers.queue({
				name: "learn-mcp-step-17-events",
				maxBatchSize: 10,
				maxBatchTimeout: 2,
				// 4 retries with growing delays (the consumer asks for 10 s, 30 s, 90 s, 270 s).
				maxRetries: 4,
				retryDelay: 10,
				deadLetterQueue: "learn-mcp-step-17-events-dlq",
				maxConcurrency: 5,
			}),
			triggers.queue({
				// Deliveries that ran out of retries: recorded against the subscription, then dropped.
				name: "learn-mcp-step-17-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 2,
				retryDelay: 30,
				maxConcurrency: 1,
			}),
			triggers.queue({
				// Messages that ran out of retries: their rows are marked failed with a reason.
				name: "learn-mcp-step-17-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 5,
				retryDelay: 30,
				maxConcurrency: 1,
			}),
		],
		env: {
			// The Worker's public origin. Better Auth uses it as the OAuth issuer and builds
			// the MCP resource (<BETTER_AUTH_URL>/mcp). .dev.vars overrides it locally.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.saadat-mcp.workers.dev"),
			// Step 11: at most WRITE_LIMIT write-tool calls per user in any WRITE_WINDOW_SECONDS.
			WRITE_LIMIT: bindings.text("20"),
			WRITE_WINDOW_SECONDS: bindings.text("60"),
			// Step 16: at most CALL_LIMIT tool calls of any kind (reads too) per user in any CALL_WINDOW_SECONDS.
			CALL_LIMIT: bindings.text("120"),
			CALL_WINDOW_SECONDS: bindings.text("60"),
			// Signs sessions and encrypts the token-signing keys stored in D1.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Step 16: the HMAC key that seals confirmations of destructive tools (src/security/confirm.ts).
			// At least 32 random characters, different from BETTER_AUTH_SECRET.
			CONFIRM_SECRET: bindings.secret(),
			// Better Auth's users, sessions, companies, OAuth clients and signing keys, plus
			// (step 7) the tenant registry. Auth data only. Migrations in migrations/, applied
			// with `npm run auth:migrate:local` / `npm run auth:migrate:remote`.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-17-auth",
				id: "fc1ee71a-cf46-4e5c-877a-8c20bd6268bb",
			}),
			// Business data, one Hyperdrive config per tenant database (TENANCY.md). The
			// tenant router (src/db/router.ts) picks one per request; tools never see which.
			// Both log in as mcp_connector (no BYPASSRLS), reach the branch's DIRECT host with
			// sslmode verify-full and Neon's root CA, and have query caching OFF: the cache
			// keys on query text and parameters, never on app.tenant_id.
			//  - HYPERDRIVE: the SHARED database (stockroom-shared-3, branch step-17), learn-mcp-step-17
			HYPERDRIVE: bindings.hyperdrive({
				id: "4db2adaa99234bd5849e7aa68eab3240",
				...localDatabase("HYPERDRIVE"),
			}),
			//  - HYPERDRIVE_ENTERPRISE: a DEDICATED database (stockroom-enterprise-2, branch
			//    step-17), learn-mcp-step-17-enterprise
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "18ec69ec9f814a64bf2ce410cc9dbb31",
				...localDatabase("HYPERDRIVE_ENTERPRISE"),
			}),
			// Step 7: a read cache for per-company settings. Every key starts with the company.
			CACHE: bindings.kv({
				id: "6a187017bb314858adc24796ee4463fb",
			}),
			// Step 12: bulk_import_orders sends one message per 50 CSV rows here.
			ORDER_IMPORTS: bindings.queue({
				name: "learn-mcp-step-17-order-imports",
			}),
			// Step 15: the EventHub relay sends one webhook delivery per message here
			// (src/events/hub.ts is the only sender).
			EVENTS: bindings.queue({
				name: "learn-mcp-step-17-events",
			}),
			// Step 13: the sales-report Workflow declared in `exports` below. The tools
			// start, check, approve and cancel runs through this binding
			// (src/reports/runs.ts is the only file that touches it).
			SALES_REPORTS: bindings.workflow({
				name: SALES_REPORT_WORKFLOW,
				worker: "learn-mcp-step-17",
				exportName: "SalesReportWorkflow",
			}),
			// Step 8: Workers AI for bge-m3 embeddings. Always runs on Cloudflare, even in
			// `cf dev`; the tests use a deterministic test embedder instead.
			AI: bindings.ai({}),
			// Step 17: one Analytics Engine data point per tool call and queue message
			// (src/observability/metrics.ts), queried with SQL. The dataset is created on
			// its first write. Underscores, not hyphens, so its name works in SQL unquoted.
			TOOL_METRICS: bindings.analyticsEngineDataset({ name: "learn_mcp_step_17_tool_calls" }),
		},
		exports: {
			// Step 11's Durable Object class: one UserState object per user in a company,
			// named org:<orgId>:user:<userId> from the verified token. SQLite storage, as
			// step 11's Wrangler migration (tag v1, new_sqlite_classes) created it. The code
			// reaches it as exports.UserState (src/state/user-state-client.ts), so step 12's
			// USER_STATE binding is gone: cf types this export from the class itself.
			UserState: exports.durableObject({
				storage: "sqlite",
			}),
			// Step 15: one EventHub per company, named org:<orgId> from the verified
			// company (src/events/hub.ts): its webhook subscriptions and the relay from
			// the events outbox to the EVENTS queue. SQLite storage, like UserState.
			EventHub: exports.durableObject({
				storage: "sqlite",
			}),
			// Step 13: the generate_sales_report Workflow (src/reports/workflow.ts), one
			// instance per report run. Durable: each finished step is saved, a failed
			// step is retried, and a run waits for approval without using CPU.
			SalesReportWorkflow: exports.workflow({
				name: SALES_REPORT_WORKFLOW,
				// A run reads at most MAX_PAGES pages plus 7 other steps; keep a little headroom.
				limits: { steps: 300 },
			}),
		},
	},
});
