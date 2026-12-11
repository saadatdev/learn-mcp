import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type TestCompany, callError, callOk } from "../companies";
import { callTool, listTools } from "../mcp";
import { call, claimsOf, connect } from "../oauth";
import { enterpriseTenant, sharedTenant } from "../tenants";
import { B_ORDER, type Tenancy, mentionsB, twoCompanies } from "./fixtures";

// The cross-tenant suite, part 3: picking a company you don't belong to, a
// token edited to name another company, and access after removal (and
// demotion), on both tiers. Results are recorded in TENANCY.md.

let t: Tenancy;
beforeAll(async () => {
  t = await twoCompanies();
}, 120_000);

/** A POST from one of the server's pages, with a browser's session cookie. */
function postAsBrowser(path: string, body: unknown, cookie: string): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: { origin: "http://localhost", "content-type": "application/json", accept: "application/json", cookie, "cf-connecting-ip": "203.0.113.9" },
    body: JSON.stringify(body),
  });
}

/** Invite a new person to `company` with its admin's token, have them accept, and connect them to it. */
async function joinedMember(company: TestCompany, role: "member" | "admin" = "member"): Promise<{ member: TestCompany; email: string; userId: string }> {
  const email = `joiner-${crypto.randomUUID()}@example.com`;
  const { link } = (await callOk<{ link: string }>("invite_member", { email, role }, company)).data;
  const invitee = await connect({ email });
  const accepted = await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: new URL(link).searchParams.get("id") }, invitee.cookie);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  const connection = await connect({ email, existing: true, chooseCompany: company.orgId });
  const route = company.tier === "enterprise" ? enterpriseTenant(company.orgId) : sharedTenant(company.orgId);
  return { member: { token: connection.accessToken, ...route }, email, userId: connection.userId };
}

describe("switching to a company you don't belong to", () => {
  it("the picker refuses B for a user of A who is in two companies, and lets them pick their own", async () => {
    // A user who belongs to A and to their own personal company, so the picker appears.
    const { email } = await joinedMember(t.a);
    await expect(connect({ email, existing: true, chooseCompany: t.b.orgId })).rejects.toThrow(/set-active → HTTP 403/);
    // Positive control: the same flow, choosing a company they ARE in, works.
    // (They allowed this app for A before, so Better Auth skips the consent page.)
    const ok = await connect({ email, existing: true, chooseCompany: t.a.orgId });
    expect(ok.pages).toEqual(["/login", "/choose-company"]);
    expect(claimsOf(ok.accessToken).org_id).toBe(t.a.orgId);
  });

  it("set-active with A's browser session and B's company ID is refused, and the session keeps its company", async () => {
    const a = await connect();
    const refused = await postAsBrowser("/api/auth/organization/set-active", { organizationId: t.b.orgId }, a.cookie);
    expect(refused.status).toBe(403);
    const { results } = await env.AUTH_DB.prepare(`SELECT activeOrganizationId AS active FROM session WHERE userId = ?`).bind(a.userId).all<{ active: string }>();
    expect(results.map((r) => r.active)).not.toContain(t.b.orgId);
  });

  it("a token edited to name B's company is rejected outright (the signature no longer matches)", async () => {
    const [header, payload, signature] = t.a.token.split(".") as [string, string, string];
    const claims = claimsOf(t.a.token);
    const forgedPayload = btoa(JSON.stringify({ ...claims, org_id: t.b.orgId })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(forgedPayload).not.toBe(payload);
    const forged = `${header}.${forgedPayload}.${signature}`;
    await expect(listTools(undefined, forged)).rejects.toThrow(/HTTP 401/);
    await expect(callTool("get_order", { orderNo: B_ORDER }, { token: forged })).rejects.toThrow(/HTTP 401/);
  });

  it("list_my_companies never lists B to A, and no tool switches companies", async () => {
    // A's user is in A alone: one company, the current one. (Names can repeat across
    // companies, e.g. two "Test User (personal)", so the check is by count and flag.)
    const { data } = await callOk<{ companies: Array<{ name: string; role: string; current: boolean }> }>("list_my_companies", {}, t.a);
    expect(data.companies).toEqual([{ name: expect.any(String), role: "admin", current: true }]);
    const tools = (await listTools(undefined, t.a.token)).map((tool) => tool.name);
    expect(tools.filter((name) => /switch|set_active|select_company|change_company/.test(name))).toEqual([]);
  });
});

describe.each(["shared", "enterprise"] as const)("access after removal (%s tier)", (tier) => {
  const company = () => (tier === "shared" ? t.a : t.b);

  it("a member sees the company's data, then is refused on their very next call after remove_member", async () => {
    const { member, email } = await joinedMember(company());
    const before = await callOk<{ matching: { orders: number } }>("list_orders", {}, member);
    expect(before.data.matching.orders).toBeGreaterThan(0);
    // B's member sees B's marker order: the right database, through the router.
    if (tier === "enterprise") expect(mentionsB(await callOk("get_order", { orderNo: B_ORDER }, member))).toBe(true);

    await callOk("remove_member", { email }, company());
    await expect(callTool("list_orders", {}, { token: member.token })).rejects.toThrow(/HTTP 403.*no longer a member/s);
    await expect(callTool("get_company_settings", {}, { token: member.token })).rejects.toThrow(/HTTP 403/);
    await expect(listTools(undefined, member.token)).rejects.toThrow(/HTTP 403/);
  });

  it("a removed member can't come back through their old, accepted invitation link", async () => {
    const email = `return-${crypto.randomUUID()}@example.com`;
    const { link } = (await callOk<{ link: string }>("invite_member", { email }, company())).data;
    const person = await connect({ email });
    const id = new URL(link).searchParams.get("id");
    expect((await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: id }, person.cookie)).status).toBe(200);
    await callOk("remove_member", { email }, company());
    expect((await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: id }, person.cookie)).ok).toBe(false);
    expect((await call(new URL(link).pathname + new URL(link).search)).status).toBe(404);
  });

  it("an admin demoted to member loses the admin tools on the next call", async () => {
    const { member: second, userId } = await joinedMember(company(), "admin");
    await callOk("list_company_members", {}, second);
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(company().orgId, userId).run();
    expect(await callError("update_company_settings", { currency: "GBP" }, second)).toMatch(/^403 Forbidden/);
    expect(await callError("list_company_members", {}, second)).toMatch(/^403 Forbidden/);
  });
});
