import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type TestCompany, callError, callOk, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { callTool } from "./mcp";
import { call, claimsOf, connect } from "./oauth";
import { ownerClient, type TestDatabase } from "./owner-db";
import { sharedTenant } from "./tenants";

// Step 7, prompt 5: the company tools. Settings live in Neon under row-level
// security and are cached in KV under org:<orgId>:settings; invitations and
// removals go through Better Auth's adapter, with the admin check done by the
// tools; the invitee accepts on /accept-invitation through the plugin's own
// endpoint, which only accepts for the signed-in account the invitation names.

type Settings = { currency: string; fiscalYearStart: number; salesThreshold: number; customised: boolean; updatedAt: string | null };
type Invite = { email: string; role: string; link: string; expiresAt: string; refreshed: boolean; company: string };

const DEFAULTS = { currency: "PKR", fiscalYearStart: 7, salesThreshold: 0, customised: false, updatedAt: null };

/** A POST from one of the server's pages, with a browser's session cookie. */
function postAsBrowser(path: string, body: unknown, cookie: string): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: { origin: "http://localhost", "content-type": "application/json", accept: "application/json", cookie, "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify(body),
  });
}

/** The settings row in a company's database, read as the owner (null if it has none). */
async function settingsRow(orgId: string, database: TestDatabase = "shared"): Promise<Record<string, unknown> | null> {
  const client = await ownerClient(database);
  try {
    const { rows } = await client.query(
      "SELECT currency, fiscal_year_start, sales_threshold::text AS sales_threshold, updated_by FROM company_settings WHERE org_id = $1",
      [orgId],
    );
    return rows[0] ?? null;
  } finally {
    await client.end();
  }
}

function invitationId(link: string): string {
  return new URL(link).searchParams.get("id")!;
}

async function pendingInvitations(orgId: string, email: string): Promise<Array<{ id: string; role: string; status: string; inviterId: string }>> {
  const { results } = await env.AUTH_DB.prepare(`SELECT id, role, status, inviterId FROM invitation WHERE organizationId = ? AND email = ? AND status = 'pending'`)
    .bind(orgId, email)
    .all<{ id: string; role: string; status: string; inviterId: string }>();
  return results;
}

describe("company settings", () => {
  let admin: TestCompany;
  beforeAll(async () => {
    admin = await userWithCompany(false);
  });

  it("a company that never changed them gets the defaults, from no row at all", async () => {
    const { data, text } = await callOk<Settings>("get_company_settings", {}, admin);
    expect(data).toEqual(DEFAULTS);
    expect(text).toMatch(/defaults/);
    expect(await settingsRow(admin.orgId)).toBeNull();
  });

  it("caches what it read in KV under org:<orgId>:settings, and nowhere else", async () => {
    await callOk("get_company_settings", {}, admin);
    expect(await env.CACHE.get(`org:${admin.orgId}:settings`, "json")).toEqual(DEFAULTS);
    const { keys } = await env.CACHE.list({ prefix: `org:${admin.orgId}:` });
    // Step 20: every tool call also reads the company's plan, cached under org:<orgId>:plan.
    expect(keys.map((k) => k.name).sort()).toEqual([`org:${admin.orgId}:plan`, `org:${admin.orgId}:settings`]);
  });

  it("an admin's partial change keeps the other fields, writes Neon and clears the cache", async () => {
    const first = await callOk<Settings>("update_company_settings", { currency: "usd" }, admin);
    expect(first.data).toMatchObject({ currency: "USD", fiscalYearStart: 7, salesThreshold: 0, customised: true });
    expect(await env.CACHE.get(`org:${admin.orgId}:settings`)).toBeNull();

    const second = await callOk<Settings>("update_company_settings", { fiscalYearStart: 1, salesThreshold: 250000.5 }, admin);
    expect(second.data).toMatchObject({ currency: "USD", fiscalYearStart: 1, salesThreshold: 250000.5 });
    expect(await settingsRow(admin.orgId)).toEqual({
      currency: "USD",
      fiscal_year_start: 1,
      sales_threshold: "250000.50",
      updated_by: claimsOf(admin.token).sub,
    });
    const read = await callOk<Settings>("get_company_settings", {}, admin);
    expect(read.data).toEqual(second.data);
  });

  it("serves a cached copy until an update clears it (KV is a cache, Neon the truth)", async () => {
    const planted = { currency: "EUR", fiscalYearStart: 4, salesThreshold: 1, customised: true, updatedAt: "2026-01-01T00:00:00.000Z" };
    await env.CACHE.put(`org:${admin.orgId}:settings`, JSON.stringify(planted));
    expect((await callOk<Settings>("get_company_settings", {}, admin)).data).toEqual(planted);

    await callOk("update_company_settings", { salesThreshold: 1000 }, admin);
    const fresh = await callOk<Settings>("get_company_settings", {}, admin);
    expect(fresh.data).toMatchObject({ currency: "USD", fiscalYearStart: 1, salesThreshold: 1000 });
  });

  it("ignores a cache entry that doesn't look like settings, and reloads from Neon", async () => {
    await env.CACHE.put(`org:${admin.orgId}:settings`, JSON.stringify({ currency: "nope" }));
    expect((await callOk<Settings>("get_company_settings", {}, admin)).data).toMatchObject({ currency: "USD", salesThreshold: 1000 });
  });

  it("refuses an empty change and bad values, and changes nothing", async () => {
    expect(await callError("update_company_settings", {}, admin)).toMatch(/Nothing to change/);
    for (const bad of [{ currency: "RUPEES" }, { fiscalYearStart: 13 }, { salesThreshold: -1 }, { salesThreshold: 1.001 }]) {
      const reply = await callTool("update_company_settings", bad, { token: admin.token });
      expect(reply.result?.isError ?? reply.error !== undefined, JSON.stringify(bad)).toBe(true);
    }
    expect(await settingsRow(admin.orgId)).toMatchObject({ currency: "USD", sales_threshold: "1000.00" });
  });

  it("keeps an enterprise company's settings in its own database, never the shared one", async () => {
    const enterprise = await userWithEnterpriseCompany(false);
    await callOk("update_company_settings", { currency: "AED" }, enterprise);
    expect(await settingsRow(enterprise.orgId, "enterprise")).toMatchObject({ currency: "AED" });
    expect(await settingsRow(enterprise.orgId, "shared")).toBeNull();
    expect((await callOk<Settings>("get_company_settings", {}, enterprise)).data.currency).toBe("AED");
  });
});

describe("members: invite, accept, refuse, remove", () => {
  let admin: TestCompany;
  let adminEmail: string;
  let memberEmail: string;
  let member: TestCompany;
  let invite: Invite;

  beforeAll(async () => {
    adminEmail = `admin-${crypto.randomUUID()}@example.com`;
    const adminConnection = await connect({ email: adminEmail });
    admin = { token: adminConnection.accessToken, ...sharedTenant(String(claimsOf(adminConnection.accessToken).org_id)) };
    memberEmail = `Member-${crypto.randomUUID()}@Example.com`;
  });

  it("an admin invites by email: one pending invitation, lower-cased, 48 hours, with a link to this server", async () => {
    const before = Date.now();
    invite = (await callOk<Invite>("invite_member", { email: memberEmail }, admin)).data;
    expect(invite).toMatchObject({ email: memberEmail.toLowerCase(), role: "member", refreshed: false });
    expect(new URL(invite.link).pathname).toBe("/accept-invitation");
    const hours = (Date.parse(invite.expiresAt) - before) / 3_600_000;
    expect(hours).toBeGreaterThan(47.9);
    expect(hours).toBeLessThan(48.1);
    const rows = await pendingInvitations(admin.orgId, memberEmail.toLowerCase());
    expect(rows).toEqual([{ id: invitationId(invite.link), role: "member", status: "pending", inviterId: claimsOf(admin.token).sub }]);
  });

  it("inviting the same address again renews the one invitation (same link), never duplicates it", async () => {
    const again = (await callOk<Invite>("invite_member", { email: memberEmail.toUpperCase(), role: "admin" }, admin)).data;
    expect(again).toMatchObject({ refreshed: true, role: "admin", link: invite.link });
    await callOk("invite_member", { email: memberEmail, role: "member" }, admin);
    expect(await pendingInvitations(admin.orgId, memberEmail.toLowerCase())).toHaveLength(1);
  });

  it("the accept page refuses a made-up or malformed invitation", async () => {
    for (const id of ["no-such-invitation", "../../etc", ""]) {
      const page = await call(`/accept-invitation?id=${encodeURIComponent(id)}`);
      expect(page.status, id).toBe(404);
    }
  });

  it("the accept page asks a signed-out visitor to sign in, showing the address only masked", async () => {
    const page = await call(`/accept-invitation?id=${invitationId(invite.link)}`);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain("Sign in");
    expect(html).not.toContain(memberEmail.toLowerCase());
    expect(html).toContain(`m•••@example.com`);
  });

  it("someone signed in with a different email can neither see an accept button nor accept through the plugin", async () => {
    const stranger = await connect();
    const page = await call(`/accept-invitation?id=${invitationId(invite.link)}`, { headers: { cookie: stranger.cookie } });
    expect(page.status).toBe(403);
    expect(await page.text()).not.toContain('id="accept"');
    const accept = await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: invitationId(invite.link) }, stranger.cookie);
    expect(accept.status).toBe(403);
    expect(await pendingInvitations(admin.orgId, memberEmail.toLowerCase())).toHaveLength(1);
  });

  it("the invited address, signed in, accepts and becomes a member, then connects to that company", async () => {
    const invitee = await connect({ email: memberEmail.toLowerCase(), name: "Invited Member" });
    const page = await call(`/accept-invitation?id=${invitationId(invite.link)}`, { headers: { cookie: invitee.cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('id="accept"');

    const accept = await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: invitationId(invite.link) }, invitee.cookie);
    expect(accept.status, await accept.clone().text()).toBe(200);
    expect(await pendingInvitations(admin.orgId, memberEmail.toLowerCase())).toHaveLength(0);

    // Now in two companies: connecting again shows the picker, and they pick the admin's.
    const again = await connect({ email: memberEmail.toLowerCase(), existing: true, chooseCompany: admin.orgId });
    expect(again.pages).toEqual(["/login", "/choose-company", "/consent"]);
    member = { token: again.accessToken, ...sharedTenant(admin.orgId) };
    expect(claimsOf(member.token).org_id).toBe(admin.orgId);
  });

  it("a used invitation link no longer works", async () => {
    expect((await call(`/accept-invitation?id=${invitationId(invite.link)}`)).status).toBe(404);
  });

  it("an expired invitation can't be accepted, even by the right person", async () => {
    const email = `late-${crypto.randomUUID()}@example.com`;
    const id = `expired${crypto.randomUUID().replace(/-/g, "")}`;
    await env.AUTH_DB.prepare(
      `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
       VALUES (?, ?, ?, 'member', 'pending', ?, ?, ?)`,
    )
      .bind(id, admin.orgId, email, new Date(Date.now() - 60_000).toISOString(), new Date().toISOString(), claimsOf(admin.token).sub)
      .run();
    const late = await connect({ email });
    expect((await call(`/accept-invitation?id=${id}`, { headers: { cookie: late.cookie } })).status).toBe(404);
    const accept = await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: id }, late.cookie);
    expect(accept.ok).toBe(false);
    const { n } = (await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM member WHERE organizationId = ? AND userId = ?`).bind(admin.orgId, late.userId).first<{ n: number }>())!;
    expect(n).toBe(0);
  });

  it("list_my_companies shows both companies, marks the current one, and only tells how to switch", async () => {
    const { data, text } = await callOk<{ current: string; companies: Array<{ name: string; role: string; current: boolean }>; howToSwitch: string }>(
      "list_my_companies",
      {},
      member,
    );
    expect(data.companies).toHaveLength(2);
    expect(data.companies.filter((c) => c.current)).toEqual([{ name: data.current, role: "member", current: true }]);
    expect(data.companies.find((c) => !c.current)).toMatchObject({ role: "admin" });
    expect(text).toMatch(/disconnect/i);
    expect(JSON.stringify(data)).not.toContain(admin.orgId);
  });

  it("a member may read settings but gets 403 from every admin-only tool, and nothing changes", async () => {
    await callOk("get_company_settings", {}, member);
    const refusals = await Promise.all([
      callError("update_company_settings", { currency: "GBP" }, member),
      callError("invite_member", { email: "someone@example.com" }, member),
      callError("remove_member", { email: adminEmail }, member),
    ]);
    for (const refusal of refusals) expect(refusal).toMatch(/^403 Forbidden: only admins of .+ Nothing was changed\./);
    expect(await settingsRow(admin.orgId)).toBeNull();
    expect(await pendingInvitations(admin.orgId, "someone@example.com")).toHaveLength(0);
    expect((await callOk<{ members: unknown[] }>("list_company_members", {}, admin)).data.members).toHaveLength(2);
  });

  it("an admin can't remove themselves, and gets the same answer for a stranger as for nobody", async () => {
    expect(await callError("remove_member", { email: adminEmail }, admin)).toMatch(/can't remove yourself/);
    const otherCompanyUser = await connect();
    const stranger = await callError("remove_member", { email: (await whoIs(otherCompanyUser.accessToken)).email }, admin);
    const nobody = await callError("remove_member", { email: "nobody-at-all@example.com" }, admin);
    expect(stranger.replace(/\S+@\S+/, "X")).toBe(nobody.replace(/\S+@\S+/, "X"));
    expect(await callError("invite_member", { email: adminEmail }, admin)).toMatch(/already in/);
  });

  it("remove_member takes effect on the removed person's very next call, and cancels their pending invitations", async () => {
    // A stray pending invitation for them (say, from before they joined): removal must cancel it.
    await env.AUTH_DB.prepare(
      `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
       VALUES (?, ?, ?, 'admin', 'pending', ?, ?, ?)`,
    )
      .bind(`stray${crypto.randomUUID().replace(/-/g, "")}`, admin.orgId, memberEmail.toLowerCase(), new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString(), claimsOf(admin.token).sub)
      .run();
    expect(await pendingInvitations(admin.orgId, memberEmail.toLowerCase())).toHaveLength(1);
    const removed = await callOk<{ email: string; role: string }>("remove_member", { email: memberEmail.toUpperCase() }, admin);
    expect(removed.data).toMatchObject({ email: memberEmail.toLowerCase(), role: "member" });
    await expect(callTool("list_orders", {}, { token: member.token })).rejects.toThrow(/HTTP 403.*no longer a member/s);
    expect(await pendingInvitations(admin.orgId, memberEmail.toLowerCase())).toHaveLength(0);
    // Removing them again: they're simply not a member.
    expect(await callError("remove_member", { email: memberEmail }, admin)).toMatch(/isn't a member/);
  });
});

/** Who a token belongs to, through who_am_i. */
async function whoIs(token: string): Promise<{ email: string }> {
  const reply = await callTool("who_am_i", {}, { token });
  return reply.result!.structuredContent as { email: string };
}
