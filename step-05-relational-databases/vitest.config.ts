import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testDatabaseUrl } from "./test/neon-env.ts";

// Run the tests inside the real Workers runtime (workerd, via Miniflare), using
// the same wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read the D1 migrations here, in Node, and hand them to the tests, which
  // apply them to a fresh local auth database (test/apply-migrations.ts).
  const migrations = await readD1Migrations("./migrations");
  // The Neon branch the tests own (step-05-test). Fails here, with a message
  // saying what to set, if it is missing or is one of your real databases.
  const databaseUrl = testDatabaseUrl();

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            // Tests talk to http://localhost, so tokens are issued for http://localhost/mcp.
            BETTER_AUTH_URL: "http://localhost",
            // A fixed test-only value, so tests never need your real secret or .dev.vars.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            TEST_MIGRATIONS: migrations,
            // The Worker under test talks to the test branch, never to your dev or step branch.
            DATABASE_URL: databaseUrl,
          },
        },
      }),
    ],
    test: {
      // Once per run, in Node: wipe the test branch and apply every Neon migration.
      globalSetup: ["./test/database-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // The first request in a run pays a one-off warm-up of about 7 seconds
      // (starting workerd and loading the Worker), which Vitest's default of
      // 5 seconds does not cover. Later requests take well under a second.
      testTimeout: 30_000,
    },
  };
});
