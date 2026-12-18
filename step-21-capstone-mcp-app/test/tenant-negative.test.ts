import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type TestCompany, callError, callOk, userWithCompany } from "./companies";
import { callTool, listTools } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { sharedTenant } from "./tenants";

// Negative tests for the tenant context (step 7, prompt 3). Each one tries to
// act outside the company and role the database says the caller has now.

/** A property name that would let the model choose a company or a person by ID. */
const TENANT_INPUT = /^(org|orgs|org_?id|organi[sz]ation(_?id)?|company(_?id)?|tenant(_?id)?|user(_?id)?|member(_?id)?)$/i;

describe("the tenant context is checked against the database on every request", () => {
  it("refuses a removed member's still-valid token, on every kind of request", async () => {
    const { accessToken, userId } = await connect();
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(userId).run();
    await expect(listTools(undefined, accessToken).then(() => "listed")).rejects.toThrow(/HTTP 403.*no longer a member/s);
    await expect(callTool("program_numbers", {}, { token: accessToken })).rejects.toThrow(/HTTP 403/);
  });

  it("treats a demoted director as staff on the very next call, so the budget refuses", async () => {
    const { accessToken, userId } = await connect();
    const company: TestCompany = { token: accessToken, ...sharedTenant(String(claimsOf(accessToken).org_id)) };
    await callOk("budget_check", {}, company);

    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(userId).run();
    expect(await callError("budget_check", {}, company)).toMatch(/^403 Forbidden/);
  });
});

describe("no tool takes a company or a user as input", () => {
  it("no tool's input schema has a company, tenant, organization or user property", async () => {
    const tools = await listTools();
    expect(tools.length).toBeGreaterThan(5);
    const offending = tools.flatMap((tool) =>
      Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>)
        .filter((name) => TENANT_INPUT.test(name))
        .map((name) => `${tool.name}.${name}`),
    );
    expect(offending).toEqual([]);
  });

  describe("an argument naming another company changes nothing", () => {
    let mine: TestCompany;
    let theirs: TestCompany;
    beforeAll(async () => {
      mine = await userWithCompany(false); // no data
      theirs = await userWithCompany(true); // the Harbor Writers sample
    });

    const smuggled = () => ({ orgId: theirs.orgId, org_id: theirs.orgId, organizationId: theirs.orgId, userId: "someone-else" });

    it("who_am_i still answers for the caller's own company", async () => {
      const plain = await callOk<{ company: string }>("who_am_i", {}, mine);
      const withOther = await callOk<{ company: string }>("who_am_i", smuggled(), mine);
      expect(withOther.data).toEqual(plain.data);
    });

    it("program_numbers still shows only the caller's (empty) company", async () => {
      const { data } = await callOk<{ rows: unknown[]; totals: { classes: number } }>("program_numbers", smuggled(), mine);
      expect(data.rows).toEqual([]);
      expect(data.totals.classes).toBe(0);
      // ...while the other company really has programs, so a leak would show.
      const theirOwn = await callOk<{ rows: unknown[]; totals: { classes: number } }>("program_numbers", {}, theirs);
      expect(theirOwn.data.rows.length).toBeGreaterThan(0);
    });

    it("grant_money still totals only the caller's company", async () => {
      const { text } = await callOk("grant_money", smuggled(), mine);
      const theirs_ = await callOk("grant_money", {}, theirs);
      expect(text).not.toBe(theirs_.text);
      expect(text).not.toMatch(/Tidewater|Lantern/);
    });
  });
});
