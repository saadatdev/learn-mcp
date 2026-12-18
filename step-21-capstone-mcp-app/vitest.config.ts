import { randomBytes } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { connectorUrl } from "./scripts/lib/connector-url.ts";
import { testDatabaseUrl } from "./test/neon-env.ts";

// Run the tests inside the real Workers runtime (workerd, via Miniflare), using
// the same cloudflare.config.ts as `cf dev` and `cf deploy`.
export default defineConfig(async () => {
  // Read the D1 migrations here, in Node, and hand them to the tests, which
  // apply them to a fresh local auth database (test/apply-migrations.ts).
  const migrations = await readD1Migrations("./migrations");
  // The Neon branch the tests own, as the OWNER (TEST_DATABASE_URL in .env.neon).
  // Fails here, with a message saying what to set, if it is missing or is a real database.
  const ownerUrl = testDatabaseUrl();

  // The Worker under test logs in as mcp_connector, like the deployed one. Its
  // password on the test branch is a fresh random one for every run, so the
  // tests need no secret of their own: test/database-setup.ts sets it right
  // after migrating. Kept in process.env so the global setup (same process)
  // sees the same value even if this config is evaluated twice.
  process.env.TEST_CONNECTOR_PASSWORD ??= randomBytes(24).toString("base64url");
  const workerUrl = connectorUrl(ownerUrl, process.env.TEST_CONNECTOR_PASSWORD);
  // cloudflare.config.ts reads this as the Hyperdrive binding's local connection
  // string (the miniflare.hyperdrives option below sets the same value).
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = workerUrl;

  return {
    plugins: [
      cloudflareTest({
        // Read cloudflare.config.ts (step 13 moved from wrangler.jsonc to the cf CLI).
        config: true,
        // No remote bindings: tests and CI need no Cloudflare login.
        remoteBindings: false,
        miniflare: {
          bindings: {
            // Tests talk to http://localhost, so tokens are issued for http://localhost/mcp.
            BETTER_AUTH_URL: "http://localhost",
            // A fixed test-only value, so tests never need your real secret or .dev.vars.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Step 16: seals confirmations; a fixed test-only value, like the one above.
            CONFIRM_SECRET: "test-only-confirm-secret-not-used-anywhere-else-987654321",
            TEST_MIGRATIONS: migrations,
            // Test-only: the owner role, for setting up rows and for checks that
            // must see past the connector's limits (roles, grants, migrations).
            TEST_OWNER_DATABASE_URL: ownerUrl,
          },
          // The Worker under test reaches the test branch as mcp_connector,
          // through the same binding the deployed Worker uses.
          hyperdrives: { HYPERDRIVE: workerUrl },
        },
      }),
    ],
    test: {
      // Once per run, in Node: wipe the test branch, apply every Neon
      // migration and set this run's connector password.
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
