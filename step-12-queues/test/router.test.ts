/// <reference types="vite/client" />
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { TENANT_DATABASES } from "../scripts/lib/tenant-databases";
import { forTenant } from "../src/db/client";
import { TenantRoutingError, connectionStringFor } from "../src/db/router";
import { type TestCompany, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { ownerClient, type TestDatabase } from "./owner-db";
import { enterpriseTenant, sharedTenant } from "./tenants";

// The tenant router (step 7, prompt 4): one place turns a tenant context into
// a database, and the tools never know which one they got.

const ROUTE = { orgId: "org_router", requestId: "r" };

describe("connectionStringFor", () => {
  it("sends a shared-tier company to HYPERDRIVE and an enterprise one to its own binding", () => {
    expect(connectionStringFor({ ...ROUTE, tier: "shared", database: "HYPERDRIVE" })).toBe(env.HYPERDRIVE.connectionString);
    expect(connectionStringFor({ ...ROUTE, tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE" })).toBe(
      env.HYPERDRIVE_ENTERPRISE.connectionString,
    );
    // Really two different databases, not one under two names.
    expect(env.HYPERDRIVE_ENTERPRISE.connectionString).not.toBe(env.HYPERDRIVE.connectionString);
  });

  it.each([
    ["a shared company registered to a dedicated database", { tier: "shared", database: "HYPERDRIVE_ENTERPRISE" }],
    ["an enterprise company registered to the shared database", { tier: "enterprise", database: "HYPERDRIVE" }],
    ["a binding this Worker doesn't have", { tier: "enterprise", database: "HYPERDRIVE_NOPE" }],
    ["a binding that isn't a Hyperdrive at all", { tier: "enterprise", database: "AUTH_DB" }],
  ] as const)("fails closed for %s", (_what, route) => {
    expect(() => connectionStringFor({ ...ROUTE, ...route })).toThrow(TenantRoutingError);
  });

  it("knows every database the scripts migrate (scripts/lib/tenant-databases.ts)", () => {
    for (const db of TENANT_DATABASES) {
      const tier = db.binding === "HYPERDRIVE" ? "shared" : "enterprise";
      expect(connectionStringFor({ ...ROUTE, tier, database: db.binding }), db.binding).toMatch(/^postgres(ql)?:\/\//);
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

describe("forTenant goes to the database the router chose", () => {
  const ORG = "org_router_marker";
  beforeAll(async () => {
    // The same company, a different marker row in each database.
    for (const database of ["shared", "enterprise"] as TestDatabase[]) {
      await inOwnerTransaction(
        (client) => client.query("INSERT INTO public.categories (org_id, name) VALUES ($1, $2)", [ORG, `marker-${database}`]).then(() => {}),
        database,
      );
    }
  });

  const markerSeenBy = (route: Parameters<typeof forTenant>[0]) =>
    forTenant(route, async (query) => (await query<{ name: string }>("SELECT name FROM public.categories c WHERE c.org_id = $1")).map((r) => r.name));

  it("reads the shared database for a shared-tier company and the dedicated one for an enterprise company", async () => {
    expect(await markerSeenBy(sharedTenant(ORG))).toEqual(["marker-shared"]);
    expect(await markerSeenBy(enterpriseTenant(ORG))).toEqual(["marker-enterprise"]);
  });
});

describe("a whole request, from token to database", () => {
  let enterprise: TestCompany;
  let shared: TestCompany;
  beforeAll(async () => {
    enterprise = await userWithEnterpriseCompany(true);
    shared = await userWithCompany(true);
    // Two seeded companies: under a full parallel run this takes longer than
    // the default 10 s hook timeout.
  }, 120_000);

  async function orderCount(database: TestDatabase, orgId: string): Promise<number> {
    const client = await ownerClient(database);
    try {
      return Number((await client.query("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgId])).rows[0].n);
    } finally {
      await client.end();
    }
  }

  it("an enterprise company's data lives only in the dedicated database", async () => {
    expect(await orderCount("enterprise", enterprise.orgId)).toBeGreaterThan(0);
    expect(await orderCount("shared", enterprise.orgId)).toBe(0);
    // ...and a shared company's only in the shared one.
    expect(await orderCount("shared", shared.orgId)).toBeGreaterThan(0);
    expect(await orderCount("enterprise", shared.orgId)).toBe(0);
  });

  it("the same tools serve both tiers, each from its own database", async () => {
    const fromEnterprise = await callOk<{ matching: { orders: number } }>("list_orders", {}, enterprise);
    const fromShared = await callOk<{ matching: { orders: number } }>("list_orders", {}, shared);
    expect(fromEnterprise.data.matching.orders).toBe(await orderCount("enterprise", enterprise.orgId));
    expect(fromShared.data.matching.orders).toBe(await orderCount("shared", shared.orgId));
  });

  it("an enterprise company's new order is written to the dedicated database, never the shared one", async () => {
    const before = { enterprise: await orderCount("enterprise", enterprise.orgId), shared: await orderCount("shared", enterprise.orgId) };
    const client = await ownerClient("enterprise");
    let customerEmail: string;
    let product: string;
    try {
      customerEmail = (await client.query("SELECT email FROM public.customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [enterprise.orgId])).rows[0].email;
      product = (await client.query("SELECT name FROM public.products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [enterprise.orgId])).rows[0].name;
    } finally {
      await client.end();
    }
    await callOk("create_order", { customerEmail, lines: [{ product, quantity: 2 }] }, enterprise);
    expect(await orderCount("enterprise", enterprise.orgId)).toBe(before.enterprise + 1);
    expect(await orderCount("shared", enterprise.orgId)).toBe(before.shared);
  });
});

describe("no tool or sales module knows which tier or database it uses", () => {
  const SOURCES = import.meta.glob<string>(["../src/tools/**/*.ts", "../src/sales/**/*.ts", "../src/company/**/*.ts", "../src/search/**/*.ts"], {
    query: "?raw",
    import: "default",
    eager: true,
  });

  it("none mentions the tier, a database binding, or the enterprise database", () => {
    // Only the router and the tenant module may: tools get a scoped transaction from forTenant().
    const FORBIDDEN = /\btier\b|\.database\b|HYPERDRIVE|enterprise/i;
    expect(Object.keys(SOURCES).length).toBeGreaterThan(8);
    const offending = Object.entries(SOURCES)
      .filter(([, text]) => FORBIDDEN.test(text))
      .map(([file, text]) => `${file.slice(3)}: ${text.match(FORBIDDEN)![0]}`);
    expect(offending).toEqual([]);
  });
});
