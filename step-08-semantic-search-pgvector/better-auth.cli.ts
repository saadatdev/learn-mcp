// For Better Auth's CLI only, never bundled into the Worker.
//
// `npx auth generate` reads this file to learn which plugins are on, then
// writes the SQL for every table they need. The CLI runs in Node, where the
// Worker's D1 binding doesn't exist. Instead it compares the plugins against an
// empty in-memory SQLite database (Node's built-in node:sqlite; D1 is SQLite
// too), so the SQL it writes creates every table from scratch. Wrangler then
// applies that SQL to D1. See the "auth:generate" script in package.json.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./src/auth/options";

export const auth = betterAuth({
  ...buildAuthOptions({
    baseURL: "http://localhost:8787",
    // Not a real secret: nothing is signed or stored by this instance.
    secret: "cli-only-placeholder-never-used-to-sign-anything",
    companies: {
      companiesOf: async () => [],
      createPersonalCompany: async () => {},
      // (Never called: the CLI only reads the plugin list.)
    },
  }),
  database: new DatabaseSync(":memory:"),
});
