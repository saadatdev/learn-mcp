import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { inOwnerTransaction } from "./companies";
import { copyDemoCompany } from "../scripts/lib/seed";
import { callTool, textOf } from "./mcp";
import { type Connection, claimsOf, connect } from "./oauth";

// Who can see what inside one nonprofit: the budget is for directors only
// (Better Auth owner or admin); staff (member) are refused, and the role is
// re-read from the database on every call. (Isolation between nonprofits is
// the cross-tenant suite's job.)

async function companyOf(person: Connection): Promise<string> {
  return String(claimsOf(person.accessToken).org_id);
}

/**
 * Alice (the director of her own nonprofit, with the Harbor Writers sample
 * data) and Bob, whom she adds to it as staff. Bob connects to Alice's
 * nonprofit, so both work in the same company.
 */
async function directorAndStaff() {
  const alice = await connect({ name: "Alice" });
  const company = await companyOf(alice);
  await inOwnerTransaction(async (client) => void (await copyDemoCompany(client, company)));
  const bobEmail = `bob-${crypto.randomUUID()}@example.com`;
  const bobFirst = await connect({ name: "Bob", email: bobEmail });
  await auth.api.addMember({ body: { userId: bobFirst.userId, role: "member", organizationId: company } });
  // Bob now belongs to two companies, so the picker asks which one to connect.
  const bob = await connect({ email: bobEmail, existing: true, chooseCompany: company });
  return { alice, bob, company };
}

describe("budget_check is for directors only", () => {
  it("answers a director with the budget", async () => {
    const { alice } = await directorAndStaff();
    const reply = await callTool("budget_check", {}, { token: alice.accessToken });
    expect(reply.result?.isError, textOf(reply)).toBeFalsy();
    expect(reply.result?.structuredContent).toBeTypeOf("object");
  });

  it("refuses staff with a clear 403-style error and shows them no numbers", async () => {
    const { bob } = await directorAndStaff();
    const reply = await callTool("budget_check", {}, { token: bob.accessToken });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/^403 Forbidden: only directors of Alice \(personal\) can see the budget/);
    expect(reply.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).not.toMatch(/\$\d/);
  });

  it("follows the role in the database, not the role when the person connected", async () => {
    const { alice } = await directorAndStaff();
    expect((await callTool("budget_check", {}, { token: alice.accessToken })).result?.isError).toBeFalsy();

    // Demoted: the same token is refused on the next call.
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(alice.userId).run();
    const after = await callTool("budget_check", {}, { token: alice.accessToken });
    expect(after.result?.isError).toBe(true);
    expect(textOf(after)).toContain("403 Forbidden");
  });

  it("ignores any company or role the model tries to pass in", async () => {
    const { bob } = await directorAndStaff();
    const reply = await callTool("budget_check", { role: "admin", orgId: "someone-else" }, { token: bob.accessToken });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toMatch(/403 Forbidden|Invalid/);
  });

  it("staff can't read the budget tables through explore_data either", async () => {
    const { bob } = await directorAndStaff();
    for (const table of ["budget_lines", "budget_actuals"]) {
      const reply = await callTool("explore_data", { table, operation: "count" }, { token: bob.accessToken });
      expect(reply.result?.isError, table).toBe(true);
      expect(textOf(reply), table).toContain("403 Forbidden");
    }
  });
});
