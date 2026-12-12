import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { log } from "../observability/log";

// The tenant router: the ONE place that turns a tenant context into a
// database connection (TENANCY.md, section 2).
//
//   shared tier      ──► HYPERDRIVE             ──► Neon step-17 (shared tables + RLS)
//   enterprise tier  ──► HYPERDRIVE_<CUSTOMER>  ──► that customer's own Neon database
//
// The tier and binding name come from the tenant registry (D1 `tenant`), read
// once per request by the tenant module. Tools never call this: they call
// forTenant() (src/db/client.ts), which asks the router where to connect, so no
// tool knows, or can choose, which database it is using.
//
// A binding name from the registry is only ever looked up in this allow-list.
// A typo, or a row naming a binding this Worker doesn't have, fails closed
// instead of falling back to the shared database.

/** Every database binding this Worker may route a company to. Add a dedicated customer's binding here. */
function databases(): Record<string, Hyperdrive | undefined> {
  return {
    HYPERDRIVE: env.HYPERDRIVE,
    HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE,
  };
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
  // Which database each request reached, for `npx cf observability tail` and the dashboard logs. Names only, never the string.
  log.info({ event: "db_route", orgId: tenant.orgId, requestId: tenant.requestId, tier: tenant.tier, database: tenant.database });
  return hyperdrive.connectionString;
}
