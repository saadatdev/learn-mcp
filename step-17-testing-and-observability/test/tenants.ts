import { env } from "cloudflare:workers";
import type { TenantRoute } from "../src/db/client";

// Test helpers for the tenant router. A real request gets its route from the
// tenant registry; tests that call forTenant() directly say which one.

/** A shared-tier company: the shared database, through the HYPERDRIVE binding. */
export function sharedTenant(orgId: string): TenantRoute {
  return { orgId, tier: "shared", database: "HYPERDRIVE" };
}

/** An enterprise company in the dedicated test database, through HYPERDRIVE_ENTERPRISE. */
export function enterpriseTenant(orgId: string): TenantRoute {
  return { orgId, tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE" };
}

/**
 * Register a company as enterprise tier in the test copy of the tenant
 * registry, as `npm run tenant:set-tier` does for real.
 */
export async function registerEnterprise(orgId: string): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO tenant (org_id, tier, database_binding) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')
     ON CONFLICT (org_id) DO UPDATE SET tier = excluded.tier, database_binding = excluded.database_binding`,
  )
    .bind(orgId)
    .run();
}
