import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Builds the Worker for `cf dev`, `cf build` and `cf deploy`. The Cloudflare
// Vite plugin (2.0) reads cloudflare.config.ts itself; nothing here repeats it.
export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // One copy of Zod in the bundle. The MCP SDK imports "zod/v4" while Better
    // Auth imports "zod": the same package under two names. Steps 1 to 12 needed
    // this under Wrangler's bundler, where the two names became two module
    // copies that failed at startup ("ZodLazy is not a constructor"). Both names
    // give the same Zod 4 API, so pointing one at the other is always safe.
    alias: { "zod/v4": "zod" },
  },
});
