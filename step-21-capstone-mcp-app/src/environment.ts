import { env } from "cloudflare:workers";

// Which deployed environment this Worker is.
//
// Mission Hours runs the same code in production (learn-mcp-step-21) and
// staging (learn-mcp-step-21-staging), as step 18 did. cloudflare.config.ts
// gives each mode its own STAGE and RESOURCE_PREFIX (the Worker's name, from
// environments.ts), and its own D1, KV and Hyperdrive. Mission Hours has no
// queues or Workflows, so the prefix only names the server.

export type StageName = "production" | "staging";

/** A Worker name: lowercase letters, digits and hyphens. */
const PREFIX = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** This Worker's environment. Anything but "staging" is production (Vitest and `cf dev` build production's shape). */
export function stage(): StageName {
  return env.STAGE === "staging" ? "staging" : "production";
}

/**
 * One of this Worker's resource names: `<RESOURCE_PREFIX>-<suffix>`. Fails
 * loudly on a missing or malformed prefix, so a misconfigured Worker never
 * guesses a name that could be another environment's.
 */
export function resourceName(suffix: string): string {
  const prefix = env.RESOURCE_PREFIX;
  if (typeof prefix !== "string" || !PREFIX.test(prefix)) {
    throw new Error("RESOURCE_PREFIX is missing or malformed: set it per mode in cloudflare.config.ts.");
  }
  return `${prefix}-${suffix}`;
}

/** The MCP server's name as clients see it: the Worker's name, so a staging connection says so. */
export function serverName(): string {
  return resourceName("").slice(0, -1);
}
