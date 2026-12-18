import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

// The tenant module: who a request is for, worked out ONCE per /mcp request
// and handed to every tool (and to any resource or prompt a later step adds).
//
//   verified token ──► orgId, userId          (src/auth/identity.ts checks it)
//   D1 member      ──► role, re-read now      (removal and demotion count at once)
//   D1 tenant      ──► tier, database binding (where the company's data lives)
//
// The company comes only from the token: the user picks it when they connect,
// and a token speaks for that one company for its whole life. Membership
// decides WHICH company's data a call may touch; the role decides WHAT the
// call may do there. No tool, resource or prompt takes a company or user ID
// as input, so nothing the model writes can change either.

export type Role = "admin" | "member";

/** How a company's data is kept apart from others' (TENANCY.md). */
export type Tier = "shared" | "enterprise";

/** The Hyperdrive binding every shared-tier company uses. */
export const SHARED_DATABASE = "HYPERDRIVE";

/**
 * What a company or user ID from Better Auth looks like (plus the demo
 * company's). Checked before an ID goes into a key, a name or a query, so an
 * odd value fails loudly instead of quietly matching something.
 */
export const TENANT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** One request's tenant: everything a handler may know about who is calling. */
export type TenantContext = {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /**
   * The binding name of the company's database. Only the router
   * (src/db/router.ts) reads it; tools never look at it or at `tier`.
   */
  database: string;
  /** The app that holds the token: a CIMD URL (ChatGPT, Claude) or a DCR client ID. */
  clientId: string;
  /** A fresh ID for this request, carried into logs and into every TenantEnvelope. */
  requestId: string;
};

const tenantSchema = z.object({
  orgId: z.string().regex(TENANT_ID),
  userId: z.string().regex(TENANT_ID),
  role: z.enum(["admin", "member"]),
  tier: z.enum(["shared", "enterprise"]),
  database: z.string().min(1),
  clientId: z.string().min(1),
  requestId: z.string().min(1),
});

/**
 * Better Auth stores roles as text, comma-separated when someone holds several.
 * An owner has every admin right; anything unrecognised gets the least access.
 */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/** What the database says about one user in one company, right now. */
export type Membership = { role: Role; tier: Tier; database: string };

/**
 * Is the user still a member of the company, with what role, and where does
 * the company's data live? One D1 query, run on every request.
 * Returns null if they are not a member (removed, or never were).
 */
export async function currentMembership(orgId: string, userId: string): Promise<Membership | null> {
  if (!TENANT_ID.test(orgId) || !TENANT_ID.test(userId)) return null;
  // The registry (migrations/0002_tenants.sql) lists only companies that don't
  // use the default; no row means shared tier on the shared database.
  const row = await env.AUTH_DB.prepare(
    `SELECT m.role AS role, t.tier AS tier, t.database_binding AS database
       FROM member m LEFT JOIN tenant t ON t.org_id = m.organizationId
      WHERE m.organizationId = ? AND m.userId = ?`,
  )
    .bind(orgId, userId)
    .first<{ role: string; tier: Tier | null; database: string | null }>();
  if (!row) return null;
  return { role: toRole(row.role), tier: row.tier ?? "shared", database: row.database ?? SHARED_DATABASE };
}

/**
 * Where a company's data lives, with no user involved: for background work
 * (step 12) that must record "refused" on an import after the user who started
 * it was removed, when resolveTenant() no longer finds them. It grants nothing:
 * the work it routes still checks that the record belongs to the company and
 * user in its envelope. Null if the company no longer exists.
 */
export async function companyRoute(orgId: string): Promise<Pick<TenantContext, "orgId" | "tier" | "database"> | null> {
  if (!TENANT_ID.test(orgId)) return null;
  const row = await env.AUTH_DB.prepare(
    `SELECT o.id AS id, t.tier AS tier, t.database_binding AS database
       FROM organization o LEFT JOIN tenant t ON t.org_id = o.id
      WHERE o.id = ?`,
  )
    .bind(orgId)
    .first<{ id: string; tier: Tier | null; database: string | null }>();
  if (!row) return null;
  return { orgId, tier: row.tier ?? "shared", database: row.database ?? SHARED_DATABASE };
}

/** The caller's current role in a company, or null if they are no longer a member. */
export async function currentRole(orgId: string, userId: string): Promise<Role | null> {
  return (await currentMembership(orgId, userId))?.role ?? null;
}

/** Build the tenant context for a verified caller, or null if they are no longer a member. */
export async function resolveTenant(caller: { orgId: string; userId: string; clientId: string; requestId: string }): Promise<TenantContext | null> {
  const membership = await currentMembership(caller.orgId, caller.userId);
  return membership ? { ...caller, ...membership } : null;
}

/** Where the tenant context sits inside the MCP request's authInfo.extra. */
const TENANT_KEY = "missionhours.tenant";

/** The authInfo.extra entry that carries a resolved context to the server factory. */
export function tenantExtra(tenant: TenantContext): Record<string, unknown> {
  return { [TENANT_KEY]: tenant };
}

/** Read and check the context the factory finds in authInfo. Throws if it is missing or malformed: fail closed. */
export function tenantFrom(authInfo: AuthInfo | undefined): TenantContext {
  return tenantSchema.parse(authInfo?.extra?.[TENANT_KEY]);
}
