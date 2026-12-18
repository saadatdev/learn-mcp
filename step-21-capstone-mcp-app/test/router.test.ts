import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TENANT_DATABASES } from "../scripts/lib/tenant-databases";
import { forTenant } from "../src/db/client";
import { TenantRoutingError, connectionStringFor } from "../src/db/router";
import { callError, userWithCompany } from "./companies";
import { registerEnterprise, sharedTenant } from "./tenants";

// The tenant router: one place turns a tenant context into a database. Mission
// Hours v1 keeps every nonprofit in the shared database under row-level
// security and binds no dedicated one, so anything other than "shared tier on
// HYPERDRIVE" must fail closed, never fall back to the shared database.

const ROUTE = { orgId: "org_router", requestId: "r" };

describe("connectionStringFor", () => {
  it("sends a shared-tier company to HYPERDRIVE", () => {
    expect(connectionStringFor({ ...ROUTE, tier: "shared", database: "HYPERDRIVE" })).toBe(env.HYPERDRIVE.connectionString);
  });

  it.each([
    ["a shared company registered to a dedicated database", { tier: "shared", database: "HYPERDRIVE_ENTERPRISE" }],
    ["an enterprise company registered to the shared database", { tier: "enterprise", database: "HYPERDRIVE" }],
    ["an enterprise company (no dedicated database is bound in v1)", { tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE" }],
    ["a binding that isn't a Hyperdrive at all", { tier: "enterprise", database: "AUTH_DB" }],
  ] as const)("fails closed for %s", (_what, route) => {
    expect(() => connectionStringFor({ ...ROUTE, ...route })).toThrow(TenantRoutingError);
  });

  it("knows every database the scripts migrate (scripts/lib/tenant-databases.ts)", () => {
    expect(TENANT_DATABASES.map((db) => db.binding)).toEqual(["HYPERDRIVE"]);
    for (const db of TENANT_DATABASES) {
      expect(connectionStringFor({ ...ROUTE, tier: "shared", database: db.binding }), db.binding).toMatch(/^postgres(ql)?:\/\//);
    }
  });
});

describe("the tenant registry (D1 tenant table)", () => {
  it("refuses a row whose tier and database disagree, or that names something other than a Hyperdrive binding", async () => {
    const { orgId } = await userWithCompany(false);
    const insert = (tier: string, binding: string) =>
      env.AUTH_DB.prepare("INSERT INTO tenant (org_id, tier, database_binding) VALUES (?, ?, ?)").bind(orgId, tier, binding).run();
    await expect(insert("shared", "HYPERDRIVE_ENTERPRISE")).rejects.toThrow(/CHECK/);
    await expect(insert("enterprise", "HYPERDRIVE")).rejects.toThrow(/CHECK/);
    await expect(insert("enterprise", "AUTH_DB")).rejects.toThrow(/CHECK/);
    await expect(insert("platinum", "HYPERDRIVE_X")).rejects.toThrow(/CHECK/);
  });
});

describe("forTenant", () => {
  it("reaches the shared database for a shared-tier company", async () => {
    // forTenant binds the company as $1 in every query.
    const seen = await forTenant(sharedTenant("org_router_marker"), async (query) => (await query<{ org: string }>("SELECT $1::text AS org")).map((r) => r.org));
    expect(seen).toEqual(["org_router_marker"]);
  });

  it("refuses a company registered as enterprise, with a recoverable error and no fallback to the shared database", async () => {
    const company = await userWithCompany(true);
    await registerEnterprise(company.orgId);
    const text = await callError("program_numbers", {}, company);
    expect(text).not.toMatch(/HYPERDRIVE|postgres/i);
  });
});
