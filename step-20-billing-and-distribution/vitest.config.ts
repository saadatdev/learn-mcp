import { randomBytes } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { connectorUrl } from "./scripts/lib/connector-url.ts";
import { testDatabaseUrls } from "./test/neon-env.ts";

// Run the tests inside the real Workers runtime (workerd, via Miniflare), using
// the same cloudflare.config.ts as `cf dev` and `cf deploy`.
export default defineConfig(async () => {
  // Read the D1 migrations here, in Node, and hand them to the tests, which
  // apply them to a fresh local auth database (test/apply-migrations.ts).
  const migrations = await readD1Migrations("./migrations");
  // The two Neon branches the tests own, as the OWNER: the shared database's
  // (step-05-test, shared with steps 5 and 6: never run those suites at the
  // same time) and the dedicated database's (enterprise-test). Fails here, with
  // a message saying what to set, if either is missing or is a real database.
  const { shared: ownerUrl, enterprise: enterpriseOwnerUrl } = testDatabaseUrls();

  // The Worker under test logs in as mcp_connector, like the deployed one. Its
  // password on the test branch is a fresh random one for every run, so the
  // tests need no secret of their own: test/database-setup.ts sets it right
  // after migrating. Kept in process.env so the global setup (same process)
  // sees the same value even if this config is evaluated twice.
  process.env.TEST_CONNECTOR_PASSWORD ??= randomBytes(24).toString("base64url");
  const workerUrl = connectorUrl(ownerUrl, process.env.TEST_CONNECTOR_PASSWORD);
  const enterpriseWorkerUrl = connectorUrl(enterpriseOwnerUrl, process.env.TEST_CONNECTOR_PASSWORD);
  // cloudflare.config.ts reads these as each Hyperdrive binding's local connection
  // string (the miniflare.hyperdrives option below sets the same values).
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = workerUrl;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = enterpriseWorkerUrl;

  return {
    plugins: [
      cloudflareTest({
        // Read cloudflare.config.ts (step 13 moved from wrangler.jsonc to the cf CLI).
        config: true,
        // Step 8: the AI binding (Workers AI) only ever runs on Cloudflare. Off
        // here, so tests and CI need no network and no Cloudflare login; the
        // deterministic test embedder (EMBEDDER below) answers instead.
        remoteBindings: false,
        miniflare: {
          bindings: {
            // Tests talk to http://localhost, so tokens are issued for http://localhost/mcp.
            BETTER_AUTH_URL: "http://localhost",
            // A fixed test-only value, so tests never need your real secret or .dev.vars.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Step 16: seals confirmations; a fixed test-only value, like the one above.
            CONFIRM_SECRET: "test-only-confirm-secret-not-used-anywhere-else-987654321",
            // Step 16: the per-user limit on all tool calls. Test files reuse one user for hundreds of
            // calls, so it is raised here; a test that checks the limit sets its own (see BUILD-NOTES.md).
            CALL_LIMIT: "100000",
            // Step 20: the plan of a company with no company_plans row. The copied tests reuse a few
            // companies for many calls and long reports, so they run on the largest plan; the billing
            // tests give each company its own plan row (see BUILD-NOTES.md). Production uses "free".
            DEFAULT_PLAN: "team",
            TEST_MIGRATIONS: migrations,
            // Embed with the test embedder (src/search/vectors.ts), never Workers AI.
            EMBEDDER: "test",
            // Test-only: the owner role, for setting up rows and for checks that
            // must see past the connector's limits (roles, grants, migrations).
            TEST_OWNER_DATABASE_URL: ownerUrl,
            TEST_ENTERPRISE_OWNER_DATABASE_URL: enterpriseOwnerUrl,
          },
          // The Worker under test reaches both test branches as mcp_connector,
          // through the same bindings the deployed Worker uses, so the tenant
          // router really routes between two databases.
          hyperdrives: { HYPERDRIVE: workerUrl, HYPERDRIVE_ENTERPRISE: enterpriseWorkerUrl },
        },
      }),
    ],
    test: {
      // Once per run, in Node: wipe both test branches, apply every Neon
      // migration to each and set this run's connector password.
      globalSetup: ["./test/database-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // The first request in a run pays a one-off warm-up of about 7 seconds
      // (starting workerd and loading the Worker), which Vitest's default of
      // 5 seconds does not cover. Later requests take well under a second.
      // In CI (GitHub Actions sets CI=true) the runners are far from the Neon
      // databases in Singapore, so every round trip is slower: setup hooks that
      // create companies and seed rows took over Vitest's default 10 seconds
      // there. Only the time allowed changes; every test still runs and asserts
      // the same things.
      testTimeout: process.env.CI === "true" ? 60_000 : 30_000,
      hookTimeout: process.env.CI === "true" ? 60_000 : 10_000,
    },
  };
});
