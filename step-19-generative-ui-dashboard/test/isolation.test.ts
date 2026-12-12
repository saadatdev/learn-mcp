import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { callTool, textOf } from "./mcp";
import { type Connection, claimsOf, connect } from "./oauth";

// Who can see what: only admins may list a company's people. (Sales data
// gets its own company-isolation tests when the sales tools arrive.)

type Member = { name: string; email: string; role: "admin" | "member"; joinedAt: string };

async function companyOf(person: Connection): Promise<string> {
  return String(claimsOf(person.accessToken).org_id);
}

/**
 * Alice (an admin of her own company) and Bob, whom she adds to it as a
 * member. Bob connects to Alice's company, so both work in the same company.
 */
async function aliceAndBob() {
  const alice = await connect({ name: "Alice" });
  const company = await companyOf(alice);
  const bobEmail = `bob-${crypto.randomUUID()}@example.com`;
  const bobFirst = await connect({ name: "Bob", email: bobEmail });
  await auth.api.addMember({ body: { userId: bobFirst.userId, role: "member", organizationId: company } });
  // Bob now belongs to two companies, so the picker asks which one to connect.
  const bob = await connect({ email: bobEmail, existing: true, chooseCompany: company });
  return { alice, bob, company, bobEmail };
}

describe("list_company_members is for admins only", () => {
  it("lists everyone in the company for an admin", async () => {
    const { alice, bobEmail } = await aliceAndBob();
    const reply = await callTool("list_company_members", {}, { token: alice.accessToken });
    expect(reply.result?.isError).toBeFalsy();
    const { company, members } = reply.result?.structuredContent as { company: string; members: Member[] };
    expect(company).toBe("Alice (personal)");
    expect(members.map(({ email, role }) => ({ email, role }))).toEqual([
      { email: expect.stringContaining("@example.com"), role: "admin" },
      { email: bobEmail, role: "member" },
    ]);
    expect(new Date(members[0]!.joinedAt).toISOString()).toBe(members[0]!.joinedAt);
    expect(textOf(reply)).toContain("2 people (1 admin)");
  });

  it("refuses a member with a clear 403-style error and shows them nobody", async () => {
    const { bob, bobEmail } = await aliceAndBob();
    const reply = await callTool("list_company_members", {}, { token: bob.accessToken });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/^403 Forbidden: only admins of Alice \(personal\) can list its members/);
    expect(reply.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).not.toContain(bobEmail);
  });

  it("follows the role in the database, not the role when the person connected", async () => {
    const alice = await connect();
    expect((await callTool("list_company_members", {}, { token: alice.accessToken })).result?.isError).toBeFalsy();

    // Demoted: the same token is refused on the next call.
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(alice.userId).run();
    const after = await callTool("list_company_members", {}, { token: alice.accessToken });
    expect(after.result?.isError).toBe(true);
    expect(textOf(after)).toContain("403 Forbidden");
  });

  it("ignores any company or role the model tries to pass in", async () => {
    const { bob } = await aliceAndBob();
    const reply = await callTool("list_company_members", { role: "admin", orgId: "someone-else" }, { token: bob.accessToken });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("403 Forbidden");
  });
});
