import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the real Workers runtime (workerd, via Miniflare), using
// the same wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    // The first request in a run pays a one-off warm-up of about 7 seconds
    // (starting workerd and loading the Worker), which Vitest's default of
    // 5 seconds does not cover. Later requests take well under a second.
    testTimeout: 30_000,
  },
});
