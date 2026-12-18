import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { log } from "../observability/log";

// The tenant router: the ONE place that turns a tenant context into a
// database connection.
//
//   shared tier      ──► HYPERDRIVE  ──► Neon step-21 (shared tables + row-level security)
//   enterprise tier  ──► (none)      ──► refused: Mission Hours v1 has no dedicated databases
//
// Mission Hours keeps every nonprofit in shared tables with row-level
// security. The enterprise tier (a dedicated Neon database per company) is an
// extra the client doesn't need (NOTES.md, "Extras left out"), so this Worker
// binds no dedicated database. The router stays, because it is where that
// extra would plug in: add the binding here and in cloudflare.config.ts, and
// a registry row in D1 (`tenant`). Until then a company registered as
// enterprise fails closed instead of falling back to the shared database.
//
// The tier and binding name come from the tenant registry (D1 `tenant`), read
// once per request by the tenant module. Tools never call this: they call
// forTenant() (src/db/client.ts), which asks the router where to connect.

/** Every database binding this Worker may route a company to. A dedicated customer's binding would be added here. */
function databases(): Record<string, Hyperdrive | undefined> {
  return { HYPERDRIVE: env.HYPERDRIVE };
}

/** Which binding a tier may use: shared companies only the shared one, enterprise ones never it. */
function allowed(tier: TenantContext["tier"], binding: string): boolean {
  return tier === "shared" ? binding === "HYPERDRIVE" : binding !== "HYPERDRIVE";
}

export class TenantRoutingError extends Error {
  override name = "TenantRoutingError";
}

/** The connection string for this company's database. Throws (fail closed) if the registry and the Worker disagree. */
export function connectionStringFor(tenant: Pick<TenantContext, "orgId" | "tier" | "database" | "requestId">): string {
  if (!allowed(tenant.tier, tenant.database)) {
    throw new TenantRoutingError(`Company ${tenant.orgId} is ${tenant.tier} tier but is registered to ${tenant.database}.`);
  }
  const hyperdrive = databases()[tenant.database];
  if (!hyperdrive) throw new TenantRoutingError(`No database binding named ${tenant.database} for company ${tenant.orgId}.`);
  // Which database each request reached, for the logs. Names only, never the string.
  log.info({ event: "db_route", orgId: tenant.orgId, requestId: tenant.requestId, tier: tenant.tier, database: tenant.database });
  return hyperdrive.connectionString;
}
