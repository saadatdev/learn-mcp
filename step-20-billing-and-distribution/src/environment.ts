import { env } from "cloudflare:workers";

// Which deployed environment this Worker is, and the names of its own queues
// and Workflow.
//
// Step 18 ran production and staging from one config. Step 20 keeps only
// production (learn-mcp-step-20, environments.ts), but still builds every
// queue and Workflow name from RESOURCE_PREFIX (the Worker's name, set in
// cloudflare.config.ts). So the code never names another Worker's resources:
// a batch from any queue but this Worker's own is refused
// (src/imports/consumer.ts, src/events/consumer.ts).

export type StageName = "production";

/** A Worker name: lowercase letters, digits and hyphens. */
const PREFIX = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** This Worker's environment, for the logs. Step 20 has only production. */
export function stage(): StageName {
  return "production";
}

/**
 * One of this Worker's resource names: `<RESOURCE_PREFIX>-<suffix>`, for
 * example learn-mcp-step-20-events. Fails loudly on a missing or malformed
 * prefix, so a misconfigured Worker never guesses a name that could be
 * another Worker's.
 */
export function resourceName(suffix: string): string {
  const prefix = env.RESOURCE_PREFIX;
  if (typeof prefix !== "string" || !PREFIX.test(prefix)) {
    throw new Error("RESOURCE_PREFIX is missing or malformed: set it in cloudflare.config.ts.");
  }
  return `${prefix}-${suffix}`;
}

/** The MCP server's name as clients see it: the Worker's name. */
export function serverName(): string {
  return resourceName("").slice(0, -1);
}
