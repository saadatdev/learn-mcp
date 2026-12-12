import { env } from "cloudflare:workers";

// Step 18: which deployed environment this Worker is, and the names of its own
// queues and Workflow.
//
// Production (learn-mcp-step-18) and staging (learn-mcp-step-18-staging) run
// the same code. cloudflare.config.ts gives each mode its own STAGE and
// RESOURCE_PREFIX (the Worker's name, from environments.ts), and every queue
// and Workflow name starts with that prefix. So the code never names another
// environment's resources: a batch from any queue but this Worker's own is
// refused (src/imports/consumer.ts, src/events/consumer.ts).

export type StageName = "production" | "staging";

/** A Worker name: lowercase letters, digits and hyphens. */
const PREFIX = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** This Worker's environment. Anything but "staging" is production (Vitest and `cf dev` build production's shape). */
export function stage(): StageName {
  return env.STAGE === "staging" ? "staging" : "production";
}

/**
 * One of this Worker's resource names: `<RESOURCE_PREFIX>-<suffix>`, for
 * example learn-mcp-step-18-staging-events. Fails loudly on a missing or
 * malformed prefix, so a misconfigured Worker never guesses a name that could
 * be another environment's.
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
