import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { READ, TOOL_SCOPES, WRITE } from "../src/security/scopes";
import { CONFIRMED_TOOLS } from "../src/security/guard";
import { type TestCompany, callError, userWithCompany } from "./companies";
import { ERAS, type Era, callTool, listTools, mcpRequest, rpc } from "./mcp";
import { RESOURCE, call, claimsOf, connect } from "./oauth";
import { sharedTenant } from "./tenants";

// Tokens and scopes, through /mcp (kept from step 16, for Mission Hours'
// two scopes).
//
//  - every tool needs one OAuth scope (src/security/scopes.ts): a token
//    without it gets HTTP 403 with WWW-Authenticate: Bearer
//    error="insufficient_scope" before the tool runs, in both protocol eras;
//  - skills/* check the read scope themselves (no skills without it);
//  - a scope never grants a role: a staff member with every scope still
//    can't see the budget, which is for directors;
//  - a token for another audience or issuer is refused (401).

let director: TestCompany; // full scopes, owner (director) of a seeded nonprofit
const tokens: Record<string, string> = {};

async function tokenWith(scope: string): Promise<string> {
  return (await connect({ scope })).accessToken;
}

/** Raw POST /mcp, so a test can read the status and the WWW-Authenticate header. */
async function rawCall(name: string, args: Record<string, unknown>, token: string, era: Era = ERAS[1]): Promise<Response> {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(era.meta ? { _meta: era.meta } : {}) } };
  return exports.default.fetch(mcpRequest("tools/call", body, era, name, token));
}

beforeAll(async () => {
  director = await userWithCompany(true);
  const [readOnly, writeOnly, none] = await Promise.all([tokenWith(`openid ${READ}`), tokenWith(`openid ${WRITE}`), tokenWith("openid profile")]);
  Object.assign(tokens, { readOnly, writeOnly, none });
}, 120_000);

describe("the token's scopes", () => {
  it("are the ones the app asked for and the person allowed, and the server advertises both", async () => {
    expect(String(claimsOf(tokens.readOnly!).scope).split(" ").sort()).toEqual(["openid", READ].sort());
    expect(String(claimsOf(director.token).scope).split(" ")).toEqual(expect.arrayContaining([READ, WRITE]));
    const metadata = await (await call("/.well-known/oauth-protected-resource/mcp")).json<{ scopes_supported?: string[] }>();
    expect(metadata.scopes_supported).toEqual(expect.arrayContaining([READ, WRITE]));
    expect(metadata.scopes_supported).not.toContain("stockroom:admin");
  });

  it("the consent page tells the person what each scope lets the app do", async () => {
    let page = "";
    await connect({
      onConsentPage: async (path, cookie) => {
        page = await (await call(path, { headers: { cookie } })).text();
      },
    });
    expect(page).toContain("never a child&#39;s details");
    expect(page).toContain("Log questions the data couldn&#39;t answer");
    expect(page).not.toMatch(/orders|Stockroom/);
  });
});

describe.each(ERAS)("a tool without its scope ($era)", (era) => {
  it("is refused with HTTP 403 insufficient_scope naming the scope, and the tool never runs", async () => {
    const response = await rawCall("note_unanswered", { question: "How many volunteers?", reason: "not tracked", topic: "other" }, tokens.readOnly!, era);
    expect(response.status).toBe(403);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain(`scope="${WRITE}"`);
    expect(challenge).toContain("resource_metadata=");
  });

  it("the same token may use a tool its scope covers", async () => {
    const reply = await callTool("who_am_i", {}, { token: tokens.readOnly!, era });
    expect(reply.result?.isError).toBeFalsy();
  });
});

describe("each scope opens only its own tools", () => {
  it("write-only: can't read (403 naming missionhours:read)", async () => {
    const response = await rawCall("program_numbers", {}, tokens.writeOnly!);
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain(`scope="${READ}"`);
  });

  it("no Mission Hours scope at all: the tool list is still visible (discovery), but no tool runs", async () => {
    const names = (await listTools(ERAS[1], tokens.none!)).map((tool) => tool.name);
    expect(names.sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    expect((await rawCall("who_am_i", {}, tokens.none!)).status).toBe(403);
  });

  it("a staff member with every scope still can't see the budget (a scope never grants a role)", async () => {
    const email = `scoped-staff-${crypto.randomUUID()}@example.com`;
    const first = await connect({ email });
    await auth.api.addMember({ body: { userId: first.userId, role: "member", organizationId: director.orgId } });
    const here = await connect({ email, existing: true, chooseCompany: director.orgId });
    expect(String(claimsOf(here.accessToken).scope)).toContain(READ);
    const staff: TestCompany = { token: here.accessToken, ...sharedTenant(director.orgId) };
    expect(await callError("budget_check", {}, staff)).toMatch(/director/i);
  });
});

describe("every tool is covered", () => {
  it("tools/list and TOOL_SCOPES name the same 13 tools", async () => {
    const listed = (await listTools(ERAS[1], director.token)).map((tool) => tool.name).sort();
    expect(listed).toEqual(Object.keys(TOOL_SCOPES).sort());
    expect(listed).toHaveLength(13);
  });

  it("no tool is annotated destructive, so none needs a confirmation", async () => {
    const tools = await listTools(ERAS[1], director.token);
    expect(tools.filter((tool) => tool.annotations?.destructiveHint === true)).toEqual([]);
    expect([...CONFIRMED_TOOLS]).toEqual([]);
  });
});

describe("skills/* need missionhours:read", () => {
  it("a token with read lists the skills; one without lists none and can't get one", async () => {
    const withRead = await rpc<{ skills: Array<{ uri: string }> }>("skills/list", {}, { token: tokens.readOnly! });
    expect(withRead.result?.skills.length).toBeGreaterThan(0);
    const uri = withRead.result!.skills[0]!.uri;

    const without = await rpc<{ skills: unknown[] }>("skills/list", {}, { token: tokens.writeOnly! });
    expect(without.error).toBeUndefined();
    expect(without.result?.skills).toEqual([]);
    const get = await rpc("skills/get", { uri }, { token: tokens.writeOnly! });
    expect(get.result && "frontmatter" in get.result).toBeFalsy();
  });
});

describe("tokens: issuer, audience and expiry", () => {
  it("refuses a token this server signed for ANOTHER audience (401)", async () => {
    const claims = claimsOf(director.token);
    expect([claims.aud].flat()).toContain(RESOURCE);
    const { token } = await auth.api.signJWT({ body: { payload: { ...claims, aud: "https://other-server.example/mcp" } } });
    const response = await rawCall("who_am_i", {}, token);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("refuses a token from another issuer, even for this audience (401)", async () => {
    const claims = claimsOf(director.token);
    const { token } = await auth.api.signJWT({ body: { payload: { ...claims, iss: "https://evil-issuer.example" } } });
    expect((await rawCall("who_am_i", {}, token)).status).toBe(401);
  });

  it("the server never passes the user's token on: no outbound fetch carries it", async () => {
    const seen: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      seen.push(headers.get("authorization") ?? "");
      return original(input, init);
    }) as typeof fetch;
    try {
      await callTool("program_numbers", {}, { token: director.token });
      await callTool("todays_brief", {}, { token: director.token });
    } finally {
      globalThis.fetch = original;
    }
    expect(seen.filter((h) => h.includes(director.token))).toEqual([]);
    expect(env.BETTER_AUTH_URL).toBe("http://localhost");
  });
});
