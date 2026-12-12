import { ENVIRONMENTS, type EnvironmentName } from "../environments.ts";
import { originOf, report, smokeChecks } from "./lib/smoke.ts";

// npm run smoke                 (production: step 20's one environment)
// npm run smoke -- production
// npm run smoke -- --url https://learn-mcp-step-20.<you>.workers.dev
//
// Step 18: the check right after every deploy (RELEASE.md, CI). It reads the
// environment's origin from environments.ts and runs scripts/lib/smoke.ts
// against it: 401 without a token, the discovery documents name THIS origin,
// PKCE is on. If SMOKE_MCP_TOKEN is set (in .dev.vars, or a CI secret), it
// also lists the tools and runs who_am_i for that user: use a TEST user in a
// TEST company, signed in to THIS server (a token from another step's server
// is refused: another audience). The token is never printed.
// Exit code 0 = every check passed, 1 = a check failed (roll back: RELEASE.md).

function target(argv: readonly string[]): string {
  const at = argv.indexOf("--url");
  if (at !== -1) {
    const url = argv[at + 1];
    if (!url) throw new Error("--url needs a URL.");
    return originOf(url);
  }
  // Step 20 has one environment, so naming it is optional.
  const name = argv[0] ?? "production";
  if (name !== "production") throw new Error("Step 20 has one environment: production (or pass --url <origin>).");
  return ENVIRONMENTS[name as EnvironmentName].origin;
}

async function main(): Promise<void> {
  const origin = target(process.argv.slice(2));
  const token = process.env.SMOKE_MCP_TOKEN || undefined;
  console.log(`Smoke test of ${origin}${token ? " (with a test user's token)" : " (no token: discovery and 401 only)"}`);
  const checks = await smokeChecks(origin, (url, init) => fetch(url, { ...init, redirect: "manual" }), token);
  console.log(report(origin, checks));
  process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(`smoke: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
