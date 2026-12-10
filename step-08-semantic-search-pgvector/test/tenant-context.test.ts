import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type TenantContext, resolveTenant } from "../src/tenant/context";
import { envelopeFor, tenantEnvelopeSchema, tenantFromEnvelope, tenantKey, tenantObjectName } from "../src/tenant/keys";
import { connect, claimsOf } from "./oauth";

// The tenant helpers every later step reuses (KV keys, Durable Object names,
// the envelope on background work), and the per-request resolution they rely on.

const A: TenantContext = {
  orgId: "org_alpha",
  userId: "user_1",
  role: "admin",
  tier: "shared",
  database: "HYPERDRIVE",
  clientId: "test-client",
  requestId: "req-1",
};
const B = { ...A, orgId: "org_beta" };

describe("tenantKey", () => {
  it("puts the company first", () => {
    expect(tenantKey(A, "settings")).toBe("org:org_alpha:settings");
    expect(tenantKey(A, "user", "user_1", "draft")).toBe("org:org_alpha:user:user_1:draft");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
  });

  it("refuses a key with nothing after the company", () => {
    expect(() => tenantKey(A)).toThrow(/at least one part/);
  });

  it.each(["", "a:b", "org:org_beta", "has space", "x".repeat(129), "settings\n"])("refuses the part %j", (part) => {
    // A part containing ":" could spell out another company's prefix.
    expect(() => tenantKey(A, part)).toThrow(/can't be part of a key/);
  });

  it.each(["", "org:beta", "org beta", "x".repeat(65)])("refuses a malformed company %j", (orgId) => {
    expect(() => tenantKey({ orgId }, "settings")).toThrow(/verified tenant context/);
  });
});

describe("tenantObjectName", () => {
  it("names a per-user object by company and user, and a company-wide one by company", () => {
    expect(tenantObjectName(A)).toBe("org:org_alpha:user:user_1");
    expect(tenantObjectName(A, { companyWide: true })).toBe("org:org_alpha");
  });

  it("never gives two companies' users the same object", () => {
    expect(tenantObjectName(A)).not.toBe(tenantObjectName(B));
  });

  it("refuses malformed IDs", () => {
    expect(() => tenantObjectName({ orgId: "org:x", userId: "u" })).toThrow();
    expect(() => tenantObjectName({ orgId: "org_alpha", userId: "a:b" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, the user and the request, and nothing that can go stale", () => {
    expect(envelopeFor(A)).toEqual({ orgId: "org_alpha", userId: "user_1", requestId: "req-1" });
  });

  it("refuses an envelope with missing or extra fields", () => {
    expect(tenantEnvelopeSchema.safeParse({ orgId: "org_alpha", userId: "user_1" }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...envelopeFor(A), role: "admin" }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...envelopeFor(A), orgId: "org:x" }).success).toBe(false);
  });

  it("is re-checked when handled: current role, and nothing once the user is removed", async () => {
    const { accessToken, userId } = await connect();
    const orgId = String(claimsOf(accessToken).org_id);
    const envelope = { orgId, userId, requestId: "req-later" };

    expect(await tenantFromEnvelope(envelope)).toMatchObject({ orgId, userId, role: "admin", requestId: "req-later" });

    // Demoted while the work waited: the handler sees the role it has NOW.
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(orgId, userId).run();
    expect(await tenantFromEnvelope(envelope)).toMatchObject({ role: "member" });

    // Removed while the work waited: no context, so the handler does nothing.
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(orgId, userId).run();
    expect(await tenantFromEnvelope(envelope)).toBeNull();
  });

  it("gives nothing for an envelope naming a company the user never belonged to", async () => {
    const { userId } = await connect();
    expect(await tenantFromEnvelope({ orgId: "org_beta", userId, requestId: "r" })).toBeNull();
    expect(await tenantFromEnvelope("not an envelope")).toBeNull();
  });
});

describe("resolveTenant", () => {
  it("resolves the role from the membership table and the tier for the company", async () => {
    const { accessToken, userId } = await connect();
    const orgId = String(claimsOf(accessToken).org_id);
    const tenant = await resolveTenant({ orgId, userId, clientId: "c", requestId: "r" });
    expect(tenant).toEqual({ orgId, userId, clientId: "c", requestId: "r", role: "admin", tier: "shared", database: "HYPERDRIVE" });
  });

  it("returns null for a malformed ID without asking the database", async () => {
    expect(await resolveTenant({ orgId: "x' OR 1=1 --", userId: "u", clientId: "c", requestId: "r" })).toBeNull();
  });
});
