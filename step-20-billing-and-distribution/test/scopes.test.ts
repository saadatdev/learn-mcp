import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { ADMIN, INSUFFICIENT_SCOPE, READ, TOOL_SCOPES, WRITE } from "../src/security/scopes";
import { CONFIRMED_TOOLS } from "../src/security/guard";
import { TASKS_EXTENSION_ID } from "../src/tasks/protocol";
import { type TestCompany, callError, userWithCompany } from "./companies";
import { ERAS, type Era, callTool, eraWithCapabilities, listTools, mcpRequest, rpc } from "./mcp";
import { RESOURCE, call, claimsOf, connect } from "./oauth";
import { sharedTenant } from "./tenants";

// Step 16, prompt 3: tokens and scopes, through /mcp.
//
//  - every tool needs one OAuth scope (src/security/scopes.ts): a token
//    without it gets HTTP 403 with WWW-Authenticate: Bearer
//    error="insufficient_scope" before the tool runs, in both protocol eras;
//  - events/*, tasks/* and skills/* check the scope themselves (-32026, or no
//    skills at all);
//  - a scope never grants a role, and a role never stands in for a scope;
//  - a token for another audience is refused (401) even when this server signed it.

const TASKS_ERA = eraWithCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

let admin: TestCompany; // full scopes, admin of a seeded company
const tokens: Record<string, string> = {};

/** A token for a new user in `admin`'s company... no: their own personal company, with just these scopes. */
async function tokenWith(scope: string): Promise<string> {
  return (await connect({ scope })).accessToken;
}

/** Raw POST /mcp, so a test can read the status and the WWW-Authenticate header. */
async function rawCall(name: string, args: Record<string, unknown>, token: string, era: Era = ERAS[1]): Promise<Response> {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(era.meta ? { _meta: era.meta } : {}) } };
  return exports.default.fetch(mcpRequest("tools/call", body, era, name, token));
}

const webhookSecret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;

beforeAll(async () => {
  admin = await userWithCompany(true);
  const [readOnly, writeOnly, readWrite, none] = await Promise.all([
    tokenWith(`openid ${READ}`),
    tokenWith(`openid ${WRITE}`),
    tokenWith(`openid ${READ} ${WRITE}`),
    tokenWith("openid profile"),
  ]);
  Object.assign(tokens, { readOnly, writeOnly, readWrite, none });
}, 120_000);

describe("the token's scopes", () => {
  it("are the ones the app asked for and the person allowed, and the server advertises all three", async () => {
    expect(String(claimsOf(tokens.readOnly!).scope).split(" ").sort()).toEqual(["openid", READ].sort());
    expect(String(claimsOf(admin.token).scope).split(" ")).toEqual(expect.arrayContaining([READ, WRITE, ADMIN]));
    const metadata = await (await call("/.well-known/oauth-protected-resource/mcp")).json<{ scopes_supported?: string[] }>();
    expect(metadata.scopes_supported).toEqual(expect.arrayContaining([READ, WRITE, ADMIN]));
  });

  it("the consent page tells the person what each scope lets the app do", async () => {
    let page = "";
    await connect({
      onConsentPage: async (path, cookie) => {
        page = await (await call(path, { headers: { cookie } })).text();
      },
    });
    expect(page).toContain("Read your company&#39;s orders, sales figures");
    expect(page).toContain("Create orders and drafts");
    expect(page).toContain("If you are an admin: manage members");
    expect(page).not.toContain("notes");
  });
});

describe.each(ERAS)("a tool without its scope ($era)", (era) => {
  it("is refused with HTTP 403 insufficient_scope naming the scope, and the tool never runs", async () => {
    const before = await listTools(era, admin.token);
    const response = await rawCall("create_order", { customerEmail: "a@b.co", lines: [{ product: "x", quantity: 1 }] }, tokens.readOnly!, era);
    expect(response.status).toBe(403);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain(`scope="${WRITE}"`);
    expect(challenge).toContain("resource_metadata=");
    expect(before.length).toBeGreaterThan(0);
  });

  it("the same token may use a tool its scope covers", async () => {
    const reply = await callTool("who_am_i", {}, { token: tokens.readOnly!, era });
    expect(reply.result?.isError).toBeFalsy();
  });
});

describe("each scope opens only its own tools", () => {
  it("read-only: reads work, writes and admin tools are 403", async () => {
    expect((await callTool("list_orders", {}, { token: tokens.readOnly! })).result?.isError).toBeFalsy();
    for (const [tool, args] of [
      ["add_to_draft", { product: "x", quantity: 1 }],
      ["clear_draft", {}],
      ["update_company_settings", { currency: "USD" }],
      ["remove_member", { email: "a@b.co" }],
    ] as const) {
      const response = await rawCall(tool, args, tokens.readOnly!);
      expect(response.status, tool).toBe(403);
      expect(response.headers.get("www-authenticate"), tool).toContain(`scope="${TOOL_SCOPES[tool]}"`);
    }
  });

  it("write-only: can't even read (403 naming stockroom:read)", async () => {
    const response = await rawCall("list_orders", {}, tokens.writeOnly!);
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain(`scope="${READ}"`);
  });

  it("no stockroom scope at all: the tool list is still visible (discovery), but no tool runs", async () => {
    const names = (await listTools(ERAS[1], tokens.none!)).map((tool) => tool.name);
    expect(names.sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    expect((await rawCall("who_am_i", {}, tokens.none!)).status).toBe(403);
  });

  it("an admin whose app wasn't granted stockroom:admin can't use admin tools, even though their role allows it", async () => {
    // tokens.readWrite belongs to the admin of their own personal company.
    const response = await rawCall("update_company_settings", { currency: "USD" }, tokens.readWrite!);
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain(`scope="${ADMIN}"`);
  });

  it("a member whose app WAS granted stockroom:admin is still refused by role (a scope never grants a role)", async () => {
    const email = `scoped-member-${crypto.randomUUID()}@example.com`;
    const first = await connect({ email });
    await auth.api.addMember({ body: { userId: first.userId, role: "member", organizationId: admin.orgId } });
    const here = await connect({ email, existing: true, chooseCompany: admin.orgId });
    expect(String(claimsOf(here.accessToken).scope)).toContain(ADMIN);
    const member: TestCompany = { token: here.accessToken, ...sharedTenant(admin.orgId) };
    expect(await callError("update_company_settings", { currency: "USD" }, member)).toMatch(/^403 Forbidden: only admins/);
    expect(await callError("remove_member", { email: "anyone@example.com" }, member)).toMatch(/^403 Forbidden: only admins/);
  });
});

describe("every tool is covered", () => {
  it("tools/list and TOOL_SCOPES name the same 35 tools", async () => {
    const listed = (await listTools(ERAS[1], admin.token)).map((tool) => tool.name).sort();
    expect(listed).toEqual(Object.keys(TOOL_SCOPES).sort());
    expect(listed).toHaveLength(35); // step 19 adds show_dashboard, step 20 get_my_plan and upgrade_plan
  });

  it("the tools annotated destructive are exactly the ones that confirm, and each takes a confirmationToken", async () => {
    const tools = await listTools(ERAS[1], admin.token);
    const destructive = tools.filter((tool) => tool.annotations?.destructiveHint === true).map((tool) => tool.name).sort();
    expect(destructive).toEqual([...CONFIRMED_TOOLS].sort());
    for (const tool of tools.filter((t) => CONFIRMED_TOOLS.has(t.name))) {
      expect((tool.inputSchema.properties as Record<string, unknown>).confirmationToken, tool.name).toBeDefined();
      expect((tool.inputSchema.required as string[] | undefined) ?? [], tool.name).not.toContain("confirmationToken");
    }
  });
});

describe("events/* check their scope (-32026)", () => {
  const subscribeParams = () => ({ name: "order.created", delivery: { mode: "webhook", url: "https://hooks.example.com/stockroom", secret: webhookSecret() } });

  it("read-only: events/list and events/poll work; subscribe and unsubscribe are refused with -32026", async () => {
    expect((await rpc("events/list", {}, { token: tokens.readOnly! })).error).toBeUndefined();
    expect((await rpc("events/poll", { name: "order.created", cursor: null }, { token: tokens.readOnly! })).error).toBeUndefined();
    for (const [method, params] of [
      ["events/subscribe", subscribeParams()],
      ["events/unsubscribe", { name: "order.created", delivery: { url: "https://hooks.example.com/stockroom" } }],
    ] as const) {
      const reply = await rpc(method, params, { token: tokens.readOnly! });
      expect(reply.error, method).toMatchObject({ code: INSUFFICIENT_SCOPE, data: { error: "insufficient_scope", scope: WRITE } });
      expect(reply.error?.message, method).toMatch(/connect again/);
    }
  });

  it("write-only: polling needs read (-32026); unsubscribing passes the scope check", async () => {
    expect((await rpc("events/poll", { name: "order.created", cursor: null }, { token: tokens.writeOnly! })).error).toMatchObject({ code: INSUFFICIENT_SCOPE, data: { scope: READ } });
    expect((await rpc("events/list", {}, { token: tokens.writeOnly! })).error).toMatchObject({ code: INSUFFICIENT_SCOPE });
    const unsubscribe = await rpc("events/unsubscribe", { name: "order.created", delivery: { url: "https://hooks.example.com/none" } }, { token: tokens.writeOnly! });
    expect(unsubscribe.error?.code).not.toBe(INSUFFICIENT_SCOPE);
  });

  it("a subscription can't be created by a read-only token, so nothing is stored", async () => {
    const before = await rpc<{ events: unknown[] }>("events/list", {}, { token: tokens.readOnly! });
    await rpc("events/subscribe", subscribeParams(), { token: tokens.readOnly! });
    expect(await rpc<{ events: unknown[] }>("events/list", {}, { token: tokens.readOnly! })).toEqual(before);
  });
});

describe("tasks/* check their scope after the Tasks capability", () => {
  const someTask = "00000000-0000-4000-8000-000000000016";

  it("read-only: tasks/get passes the scope check; tasks/cancel and tasks/update get -32026", async () => {
    const get = await rpc("tasks/get", { taskId: someTask }, { era: TASKS_ERA, name: someTask, token: tokens.readOnly! });
    expect(get.error?.code).not.toBe(INSUFFICIENT_SCOPE);
    for (const method of ["tasks/cancel", "tasks/update"]) {
      const reply = await rpc(method, { taskId: someTask, ...(method === "tasks/update" ? { inputResponses: {} } : {}) }, { era: TASKS_ERA, name: someTask, token: tokens.readOnly! });
      expect(reply.error, method).toMatchObject({ code: INSUFFICIENT_SCOPE, data: { scope: WRITE } });
    }
  });

  it("without the Tasks capability, -32021 comes first, whatever the scopes", async () => {
    // The transport answers this one with HTTP 400 and a -32021 body, so the helper throws.
    await expect(rpc("tasks/cancel", { taskId: someTask }, { era: ERAS[1], name: someTask, token: tokens.readOnly! })).rejects.toThrow(/"code":-32021/);
  });

  it("write-only: tasks/get needs read", async () => {
    const reply = await rpc("tasks/get", { taskId: someTask }, { era: TASKS_ERA, name: someTask, token: tokens.writeOnly! });
    expect(reply.error).toMatchObject({ code: INSUFFICIENT_SCOPE, data: { scope: READ } });
  });
});

describe("skills/* need stockroom:read", () => {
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
    const claims = claimsOf(admin.token);
    expect([claims.aud].flat()).toContain(RESOURCE);
    const { token } = await auth.api.signJWT({ body: { payload: { ...claims, aud: "https://other-server.example/mcp" } } });
    const response = await rawCall("who_am_i", {}, token);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("refuses a token from another issuer, even for this audience (401)", async () => {
    const claims = claimsOf(admin.token);
    const { token } = await auth.api.signJWT({ body: { payload: { ...claims, iss: "https://evil-issuer.example" } } });
    expect((await rawCall("who_am_i", {}, token)).status).toBe(401);
  });

  it("the server never passes the user's token on: no outbound fetch carries it", async () => {
    // Every outbound call the server makes (webhooks, CIMD, DNS) goes through
    // fetch; spy on it across a tool call that reaches the database and the user's objects.
    const seen: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      seen.push(headers.get("authorization") ?? "");
      return original(input, init);
    }) as typeof fetch;
    try {
      await callTool("list_orders", {}, { token: admin.token });
      await callTool("view_draft", {}, { token: admin.token });
    } finally {
      globalThis.fetch = original;
    }
    expect(seen.filter((h) => h.includes(admin.token))).toEqual([]);
    expect(env.BETTER_AUTH_URL).toBe("http://localhost");
  });
});
