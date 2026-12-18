import { bindings, defineConfig } from "cf/config";
// Imported (not named by path) so cf infers the Worker's exports too.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { ENVIRONMENTS, environmentFor } from "./environments.ts";

// Step 21: Mission Hours, configured for the Cloudflare CLI (`cf` 1.x) and
// built with Cloudflare's Vite plugin (vite.config.ts).
//
// Two environments from one config (environments.ts holds every name and ID):
//   `npm run deploy:staging`     -> learn-mcp-step-21-staging (Neon step-21-dev)
//   `npm run deploy:production`  -> learn-mcp-step-21         (Neon step-21)
// `cf dev` ("development") and Vitest ("test") build production's shape, with
// local simulations only.
//
// Only the bindings the design needs (NOTES.md, "What was left out"): the
// sign-in database (D1), the settings cache (KV), ONE Hyperdrive config, and
// the metrics dataset. No queues, Workflows, Durable Objects, Workers AI or
// Stripe: the client's v1 is read-only and needs none of them.
//
// No value in this file is a secret. The resource IDs give no access without
// your Cloudflare login. Secrets are declared with bindings.secret() and set
// outside the file (.dev.vars locally; deployed, `cf deploy --secrets-file` or
// `cf workers secrets update`, run by you in your own terminal).

/**
 * Locally only (`npm run dev`): scripts/dev.ts puts the dev branch's
 * connection string (as mcp_connector) in the environment, and this file
 * reads it here, so the password never sits in a file. Deployed, the Worker
 * uses the Hyperdrive config by ID and ignores `dev`.
 */
const localDatabase = (binding: string) => {
  const connectionString = process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`];
  return connectionString ? { dev: { connectionString } } : {};
};

export default defineConfig(({ mode }) => {
	const stage = environmentFor(mode);
	const e = ENVIRONMENTS[stage];
	return {
		worker: {
			name: e.worker,
			// The UTC date this step was created. No nodejs_compat flag:
			// Node.js compatibility is on by default from 2026-08-04.
			compatibilityDate: "2026-12-13",
			entrypoint,
			// The workers.dev URL is the public /mcp URL
			// (https://learn-mcp-step-21.saadat-mcp.workers.dev/mcp, and -staging for staging).
			workersDev: true,
			// A custom domain, when environments.ts names one (RELEASE.md, "Adding a custom domain").
			...(e.customDomain ? { domains: [e.customDomain] } : {}),
			// Workers Logs and traces (step 17), queryable in the dashboard or with
			// `npx cf o11y`. Query strings are redacted: an OAuth callback URL carries a code.
			observability: {
				enabled: true,
				redactQueryString: true,
				logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
				traces: { enabled: true, headSamplingRate: 1 },
			},
			env: {
				// Which environment this Worker is, and its name (the MCP server's name).
				STAGE: bindings.text(stage),
				RESOURCE_PREFIX: bindings.text(e.worker),
				// The Worker's public origin. Better Auth uses it as the OAuth issuer and builds
				// the MCP resource (<BETTER_AUTH_URL>/mcp). .dev.vars overrides it locally.
				BETTER_AUTH_URL: bindings.text(e.origin),
				// Signs sessions and encrypts the token-signing keys stored in D1.
				BETTER_AUTH_SECRET: bindings.secret(),
				// Seals confirmations (src/security/confirm.ts). No tool needs one in v1, but the
				// requestState verifier is installed on every server and fails closed without it.
				CONFIRM_SECRET: bindings.secret(),
				// Better Auth's users, sessions, nonprofits (organizations), OAuth clients and
				// signing keys, plus the tenant registry. Auth data only. Migrations in migrations/.
				AUTH_DB: bindings.d1({ name: e.d1.name, id: e.d1.id }),
				// Business data: the shared database, through Hyperdrive as mcp_connector (no
				// BYPASSRLS), DIRECT host, sslmode verify-full with Neon's root CA, query caching
				// OFF (the cache keys on query text and parameters, never on app.tenant_id).
				HYPERDRIVE: bindings.hyperdrive({
					id: e.hyperdrive.shared.id,
					...localDatabase("HYPERDRIVE"),
				}),
				// Per-nonprofit settings (time zone, fiscal year start, currency, group size),
				// cached. Every key starts with the company (org:<orgId>:settings).
				CACHE: bindings.kv({ id: e.kv.id }),
				// One Analytics Engine data point per tool call (src/observability/metrics.ts).
				TOOL_METRICS: bindings.analyticsEngineDataset({ name: e.metricsDataset }),
			},
		},
	};
});
