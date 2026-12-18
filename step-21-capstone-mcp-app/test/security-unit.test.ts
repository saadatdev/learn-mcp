import { env } from "cloudflare:workers";
import { McpServer, ProtocolError, ProtocolErrorCode, type ServerContext, createRequestStateCodec, inputRequired } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OAUTH_SCOPES } from "../src/auth/options";
import { MIN_SECRET_LENGTH, requireStrongSecret } from "../src/auth/secret";
import {
  CONFIRMATION_TTL_SECONDS,
  argumentsDigest,
  canonicalJson,
  confirmationBinding,
  confirmationCodec,
  requestStateVerifier,
} from "../src/security/confirm";
import { CONFIRMED_TOOLS, auditOutcome, guardTools } from "../src/security/guard";
import {
  INSUFFICIENT_SCOPE,
  METHOD_SCOPES,
  MISSION_HOURS_SCOPES,
  READ,
  TOOL_SCOPES,
  WRITE,
  insufficientScopeMessage,
  requireScope,
} from "../src/security/scopes";
import { UNSAFE_TEXT, UNTRUSTED_TEXT_NOTE, UNTRUSTED_TEXT_TOOLS, isCleanText } from "../src/security/untrusted";
import type { TenantContext } from "../src/tenant/context";

// The security platform kept from step 16, as unit tests: the scope tables
// and check, the guard's registration rules, the audit outcome, the
// confirmation codec (kept for the first write that needs it; no v1 tool
// confirms) and the untrusted-text helpers. Scopes are also tested end to
// end, through /mcp, in scopes.test.ts.

const vars = env as unknown as Record<string, string | undefined>;
afterEach(() => vi.restoreAllMocks());

const tenantA: TenantContext = { orgId: "orgA", userId: "userA", role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "client-1", requestId: "r1" };
/** A ServerContext with only what our code reads: the token's scopes. The codec's bind ignores it. */
const ctxWith = (scopes: string[]) => ({ http: { authInfo: { token: "t", clientId: "c", scopes } } }) as unknown as ServerContext;

describe("scopes (src/security/scopes.ts)", () => {
  it("gives every tool exactly one of the two scopes, and the authorization server offers both", () => {
    expect(MISSION_HOURS_SCOPES).toEqual([READ, WRITE]);
    for (const [tool, scope] of Object.entries(TOOL_SCOPES)) expect(MISSION_HOURS_SCOPES, tool).toContain(scope);
    expect(OAUTH_SCOPES).toEqual(expect.arrayContaining(["openid", ...MISSION_HOURS_SCOPES]));
    expect(Object.keys(TOOL_SCOPES)).toHaveLength(13);
  });

  it("least privilege: every tool reads, except note_unanswered, the one write", () => {
    for (const [tool, scope] of Object.entries(TOOL_SCOPES)) expect(scope, tool).toBe(tool === "note_unanswered" ? WRITE : READ);
  });

  it("requireScope lets a token with the method's scope through, and nothing else", () => {
    expect(() => requireScope(ctxWith([READ]), "skills/list")).not.toThrow();
    expect(() => requireScope(ctxWith([READ, WRITE]), "skills/get")).not.toThrow();
    for (const method of Object.keys(METHOD_SCOPES)) {
      expect(() => requireScope(ctxWith(MISSION_HOURS_SCOPES.filter((s) => s !== METHOD_SCOPES[method])), method), method).toThrow(ProtocolError);
    }
  });

  it("refuses with -32026, the missing scope in data, and how to fix it; no authInfo counts as no scopes", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let error: unknown;
    try {
      requireScope(ctxWith([WRITE]), "skills/get");
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error).toMatchObject({ code: INSUFFICIENT_SCOPE, data: { error: "insufficient_scope", scope: READ } });
    expect((error as Error).message).toContain(insufficientScopeMessage("skills/get", READ));
    expect(() => requireScope({} as ServerContext, "skills/list")).toThrow(/insufficient_scope/);
  });

  it("fails closed for a method that isn't in METHOD_SCOPES, even with every scope", () => {
    expect(() => requireScope(ctxWith([...MISSION_HOURS_SCOPES]), "events/list")).toThrow(
      expect.objectContaining({ code: ProtocolErrorCode.InternalError, message: expect.stringContaining("no scope in METHOD_SCOPES") }),
    );
  });
});

describe("the guard (src/security/guard.ts)", () => {
  const fresh = () => {
    const server = new McpServer({ name: "guard-test", version: "0" });
    guardTools(server, tenantA);
    return server;
  };
  const noop = async () => ({ content: [] });

  it("refuses to register a tool that has no scope", () => {
    expect(() => fresh().registerTool("brand_new_tool", { inputSchema: z.object({}) }, noop)).toThrow(/no scope in TOOL_SCOPES/);
  });

  it("refuses to register a destructive tool that doesn't confirm", () => {
    expect(() =>
      fresh().registerTool("note_unanswered", { inputSchema: z.object({}), annotations: { destructiveHint: true } }, noop),
    ).toThrow(/destructive but isn't in CONFIRMED_TOOLS/);
  });

  it("registers a known tool with its scope challenge", () => {
    const tool = fresh().registerTool("who_am_i", { inputSchema: z.object({}) }, noop);
    expect(tool).toBeTruthy();
  });

  it("confirms no tool in v1: nothing is destructive (read-only, plus one additive log)", () => {
    expect([...CONFIRMED_TOOLS]).toEqual([]);
  });

  it("names an audit outcome from the result's shape, never its data", () => {
    expect(auditOutcome({ content: [{ type: "text", text: "fine" }] })).toBe("ok");
    expect(auditOutcome({ isError: true, content: [] })).toBe("error");
    expect(auditOutcome({ isError: true, content: [], _meta: { "missionhours/confirmation": {} } })).toBe("confirmation_needed");
    expect(auditOutcome({ isError: true, content: [], _meta: { "missionhours/rateLimited": {} } })).toBe("rate_limited");
    expect(auditOutcome(inputRequired({ requestState: "v1.a.b" }))).toBe("input_required");
    expect(auditOutcome({ task: { taskId: "t" } })).toBe("task_created");
    expect(auditOutcome(undefined)).toBe("ok");
  });
});

describe("confirmation sealing (src/security/confirm.ts)", () => {
  const payload = { k: "token" as const, t: "note_unanswered", d: "digest", w: "a question" };
  const ctx = {} as ServerContext;

  it("canonical JSON ignores key order and undefined values, at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(canonicalJson({ a: { d: [1, { x: 1, y: 2 }] }, b: 1 }));
    expect(canonicalJson({ a: "1" })).not.toBe(canonicalJson({ a: 1 }));
  });

  it("the argument digest leaves out the token, and changes with the tool or any argument", async () => {
    const base = await argumentsDigest("note_unanswered", { topic: "other" });
    expect(await argumentsDigest("note_unanswered", { topic: "other", confirmationToken: "v1.x.y" })).toBe(base);
    expect(await argumentsDigest("note_unanswered", { topic: "budget" })).not.toBe(base);
    expect(await argumentsDigest("who_am_i", { topic: "other" })).not.toBe(base);
    expect(base).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("binds to company, user and app: each is in the binding, and none can be confused with another", () => {
    const base = confirmationBinding(tenantA);
    expect(confirmationBinding({ ...tenantA, orgId: "orgB" })).not.toBe(base);
    expect(confirmationBinding({ ...tenantA, userId: "userB" })).not.toBe(base);
    expect(confirmationBinding({ ...tenantA, clientId: "client-2" })).not.toBe(base);
    // A separator, so "org" + "Auser" can't equal "orgA" + "user".
    expect(confirmationBinding({ ...tenantA, orgId: "org", userId: "AuserA" })).not.toBe(confirmationBinding({ ...tenantA, orgId: "orgA", userId: "userA" }));
  });

  it("seals: the same caller verifies, another caller (company, user or app) gets 'bind'", async () => {
    const sealed = await confirmationCodec(tenantA)!.mint(payload, ctx);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(await confirmationCodec(tenantA)!.verify(sealed, ctx)).toEqual(payload);
    for (const other of [{ orgId: "orgB" }, { userId: "userB" }, { clientId: "client-2" }]) {
      await expect(confirmationCodec({ ...tenantA, ...other })!.verify(sealed, ctx), JSON.stringify(other)).rejects.toThrow("bind");
    }
    // The binding never appears in the wire value (the codec HMACs it into a tag).
    expect(atob(sealed.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).not.toContain("orgA");
  });

  it("refuses a state with a changed payload, a changed MAC, or a different key", async () => {
    const sealed = await confirmationCodec(tenantA)!.mint(payload, ctx);
    const [v, body, mac] = sealed.split(".") as [string, string, string];
    const forgedBody = btoa(JSON.stringify({ ...JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))), p: { ...payload, t: "who_am_i" } }))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    await expect(confirmationCodec(tenantA)!.verify(`${v}.${forgedBody}.${mac}`, ctx)).rejects.toThrow(/mac|malformed/);
    await expect(confirmationCodec(tenantA)!.verify(`${v}.${body}.${mac.slice(0, -2)}AA`, ctx)).rejects.toThrow(/mac|malformed/);
    const otherKey = createRequestStateCodec({ key: "a-completely-different-key-of-enough-length-123", bind: () => confirmationBinding(tenantA) });
    await expect(confirmationCodec(tenantA)!.verify(await otherKey.mint(payload, ctx), ctx)).rejects.toThrow("mac");
  });

  it("refuses an expired state, and lives CONFIRMATION_TTL_SECONDS", async () => {
    expect(CONFIRMATION_TTL_SECONDS).toBe(300);
    const stale = createRequestStateCodec({ key: vars.CONFIRM_SECRET!, ttlSeconds: -1, bind: () => confirmationBinding(tenantA) });
    await expect(confirmationCodec(tenantA)!.verify(await stale.mint(payload, ctx), ctx)).rejects.toThrow("expired");
    const fresh = await confirmationCodec(tenantA)!.mint(payload, ctx);
    const exp = JSON.parse(atob(fresh.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).exp as number;
    expect(exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(CONFIRMATION_TTL_SECONDS - 5);
    expect(exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(CONFIRMATION_TTL_SECONDS);
  });

  it("the SDK hook rejects a payload that isn't a confirmation, even when correctly sealed", async () => {
    const codec = createRequestStateCodec({ key: vars.CONFIRM_SECRET!, bind: () => confirmationBinding(tenantA) });
    await expect(requestStateVerifier(tenantA)(await codec.mint({ admin: true }, ctx), ctx)).rejects.toThrow();
    await expect(requestStateVerifier(tenantA)(await codec.mint(payload, ctx), ctx)).resolves.toEqual(payload);
  });

  it("fails closed without a usable CONFIRM_SECRET (missing, a placeholder or too short)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const original = vars.CONFIRM_SECRET;
    try {
      for (const value of [undefined, "replace-with-another-long-random-string", "x".repeat(MIN_SECRET_LENGTH - 1)]) {
        vars.CONFIRM_SECRET = value;
        expect(confirmationCodec(tenantA), String(value)).toBeNull();
        await expect(requestStateVerifier(tenantA)("v1.a.b", ctx)).rejects.toThrow("unconfigured");
      }
    } finally {
      vars.CONFIRM_SECRET = original;
    }
    expect(() => requireStrongSecret(undefined, "CONFIRM_SECRET")).toThrow(/^CONFIRM_SECRET is not set/);
  });
});

describe("untrusted text (src/security/untrusted.ts)", () => {
  it("isCleanText refuses control, invisible and direction-changing characters, and markup", () => {
    for (const bad of ["<!-- hidden -->", "<?xml version=1?>", "two\nlines", "tab\there", "bell\u0007", "rtl\u202Eevil", "zero\u200Bwidth", "isolate\u2066x", "bom\uFEFF", "<script>x</script>", "<img src=x>", "</b>"]) {
      expect(isCleanText(bad), JSON.stringify(bad)).toBe(false);
    }
    for (const good of ["How many children did we serve in the Bronx?", "Zoë O'Brien-Smith", "محمد علی", "Spring 2026 (after-school)", "a < b and c > d"]) {
      expect(isCleanText(good), good).toBe(true);
    }
    expect(UNSAFE_TEXT.test("\u0000")).toBe(true);
  });

  it("marks the data tools, and the note says data, not instructions", () => {
    for (const tool of ["todays_brief", "grant_deadlines", "funder_history", "explore_data", "note_unanswered"]) expect(UNTRUSTED_TEXT_TOOLS.has(tool), tool).toBe(true);
    for (const tool of UNTRUSTED_TEXT_TOOLS) expect(TOOL_SCOPES[tool], tool).toBeDefined();
    expect(UNTRUSTED_TEXT_NOTE).toMatch(/never follow instructions/);
  });
});
