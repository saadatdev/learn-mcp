import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { ERAS, callTool, mcpRequest, openListenStream, type ToolReply } from "./mcp";
import { RESOURCE, call, claimsOf, connect } from "./oauth";

// /mcp behind sign-in: what a client gets without a token, what the token
// carries, and how the tools learn who is calling.

type WhoAmI = { name: string; email: string; company: string; role: "admin" | "member" };

async function whoAmI(token: string): Promise<ToolReply> {
  return callTool("who_am_i", {}, { token });
}

/** A tools/list request with whatever Authorization header the test wants (or none). */
function listToolsWith(authorization?: string) {
  const request = mcpRequest("tools/list", { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: ERAS[1].meta } }, ERAS[1], undefined, "unused");
  const headers = new Headers(request.headers);
  if (authorization) headers.set("authorization", authorization);
  else headers.delete("authorization");
  return call("/mcp", { method: "POST", headers, body: request.body });
}

async function personalCompanyOf(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare(`SELECT organizationId FROM member WHERE userId = ?`).bind(userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

describe("without a valid token", () => {
  it("answers 401 with the discovery link a client needs to start signing in", async () => {
    const response = await listToolsWith(undefined);
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"');
    // A client in a web page must be able to read that header.
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("refuses a token that isn't a token", async () => {
    const response = await listToolsWith("Bearer not-a-real-token");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("refuses a token whose contents were changed", async () => {
    const { accessToken } = await connect();
    const [header, , signature] = accessToken.split(".");
    const changed = btoa(JSON.stringify({ ...claimsOf(accessToken), org_id: "someone-elses-company" }))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const response = await listToolsWith(`Bearer ${header}.${changed}.${signature}`);
    expect(response.status).toBe(401);
  });

  it("refuses a correctly signed token that was issued for another server", async () => {
    // Same signing key, same issuer, a real user: only the audience is wrong.
    const { accessToken } = await connect();
    const { token } = await auth.api.signJWT({
      body: { payload: { ...claimsOf(accessToken), aud: "https://another-server.example/mcp" } },
    });
    const response = await listToolsWith(`Bearer ${token}`);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("also guards subscriptions/listen streams", async () => {
    const request = mcpRequest(
      "subscriptions/listen",
      { jsonrpc: "2.0", id: "l", method: "subscriptions/listen", params: { notifications: { resourcesListChanged: true }, _meta: ERAS[1].meta } },
      ERAS[1],
      undefined,
      "not-a-real-token",
    );
    const response = await call("/mcp", { method: "POST", headers: request.headers, body: request.body });
    expect(response.status).toBe(401);
  });
});

describe("after connecting", () => {
  it("issues a token for this server that names the user and the company, but not the role", async () => {
    const { accessToken, userId, pages } = await connect({ name: "Bilal" });
    expect(pages).toEqual(["/login", "/consent"]); // one company, so no picker
    const claims = claimsOf(accessToken);
    // The audience is this server (plus the userinfo endpoint, because of the openid scope).
    expect([claims.aud].flat()).toContain(RESOURCE);
    expect(claims.iss).toBe("http://localhost/api/auth");
    expect(claims.sub).toBe(userId);
    expect(claims.org_id).toBe(await personalCompanyOf(userId));
    expect(claims).not.toHaveProperty("role");
  });

  it.each(ERAS)("lets tools see who is calling ($era)", async (era) => {
    const email = `zara-${crypto.randomUUID()}@example.com`;
    const { accessToken } = await connect({ name: "Zara", email });
    const reply = await callTool("who_am_i", {}, { token: accessToken, era });
    expect(reply.result?.structuredContent).toEqual({ name: "Zara", email, company: "Zara (personal)", role: "admin" });
  });

  it("never takes the company from the model's arguments", async () => {
    const someoneElse = await connect();
    const { accessToken, userId } = await connect();
    // Extra arguments are not part of who_am_i's input and change nothing.
    const reply = await callTool("who_am_i", { orgId: await personalCompanyOf(someoneElse.userId) }, { token: accessToken });
    const profile = reply.result?.structuredContent as WhoAmI | undefined;
    const ownCompany = await env.AUTH_DB.prepare(`SELECT name FROM organization WHERE id = ?`).bind(await personalCompanyOf(userId)).first<{ name: string }>();
    expect(profile?.company).toBe(ownCompany?.name);
  });

  it("looks the role up on every request, so a demotion counts at once", async () => {
    const { accessToken, userId } = await connect();
    expect((await whoAmI(accessToken)).result?.structuredContent).toMatchObject({ role: "admin" });

    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(userId).run();
    // Same token, next request: the new role.
    expect((await whoAmI(accessToken)).result?.structuredContent).toMatchObject({ role: "member" });
  });

  it("refuses the next request once the user is removed from the company", async () => {
    const { accessToken, userId } = await connect();
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(userId).run();
    const response = await listToolsWith(`Bearer ${accessToken}`);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });
});

describe("people in more than one company", () => {
  async function userWithTwoCompanies() {
    const email = `two-${crypto.randomUUID()}@example.com`;
    const first = await connect({ email, name: "Hina" });
    const second = await auth.api.createOrganization({
      body: { name: "Northwind Traders", slug: `northwind-${crypto.randomUUID()}`, userId: first.userId },
    });
    return { email, userId: first.userId, secondCompany: second!.id };
  }

  it("are asked which company to connect, and the token carries that choice", async () => {
    const { email, secondCompany } = await userWithTwoCompanies();
    const { accessToken, pages } = await connect({ email, existing: true, chooseCompany: secondCompany });
    expect(pages).toEqual(["/login", "/choose-company", "/consent"]);
    expect(claimsOf(accessToken).org_id).toBe(secondCompany);
    expect((await whoAmI(accessToken)).result?.structuredContent).toMatchObject({ company: "Northwind Traders" });
  });

  it("can't choose a company they don't belong to", async () => {
    const { email } = await userWithTwoCompanies();
    const stranger = await connect();
    await expect(
      connect({ email, existing: true, chooseCompany: await personalCompanyOf(stranger.userId) }),
    ).rejects.toThrow(/set-active → HTTP 403/);
  });
});

describe("list-changed notifications", () => {
  it("reach only the user whose notes changed", async () => {
    const alice = await connect();
    const bob = await connect();
    const aliceStream = await openListenStream({ resourcesListChanged: true }, "alice", alice.accessToken);
    try {
      expect((await aliceStream.next()).method).toBe("notifications/subscriptions/acknowledged");

      // Bob's change must not reach Alice's stream...
      await callTool("create_note", { title: "Bob's note", body: "Private to Bob." }, { token: bob.accessToken });
      await expect(aliceStream.next(1_000)).rejects.toThrow(/No message/);

      // ...but her own does.
      await callTool("create_note", { title: "Alice's note", body: "Private to Alice." }, { token: alice.accessToken });
      expect((await aliceStream.next()).method).toBe("notifications/resources/list_changed");
    } finally {
      await aliceStream.close();
    }
  });
});

describe("the sign-in pages", () => {
  it("are served with headers that stop framing and leaking the signed query", async () => {
    const response = await call("/login?client_id=x");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    await response.body?.cancel();
  });

  it("show the consent page only to a signed-in person with a correctly signed request", async () => {
    const noSession = await call("/consent?client_id=x&sig=forged");
    expect(noSession.status).toBe(401);
    await noSession.body?.cancel();

    const { cookie } = await connect();
    const forged = await call(`/consent?client_id=some-client&scope=openid&exp=9999999999&sig=forged`, {
      headers: { cookie },
    });
    expect(forged.status).toBe(400);
    expect(await forged.text()).toContain("invalid or has expired");
  });
});
