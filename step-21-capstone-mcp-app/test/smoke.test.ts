import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ENVIRONMENTS } from "../environments";
import { type Fetcher, originOf, report, smokeChecks } from "../scripts/lib/smoke";
import { connect } from "./oauth";

// Step 18: the post-deploy smoke test (scripts/smoke.ts, run by CI and
// RELEASE.md after every deploy) is itself tested here, against the local
// Worker: it must pass on a healthy server and fail on the mistakes it exists
// to catch (the wrong origin in BETTER_AUTH_URL, the wrong Worker, a /mcp
// that isn't protected, a token that no longer works).

/** The local Worker, reached the way the smoke test reaches a deployed one. */
const local: Fetcher = (url, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set("host", new URL(url).host);
  return exports.default.fetch(new Request(url, { ...init, headers, redirect: "manual" }));
};

/** The local Worker, reached at a different address than the one it believes it has. */
const viaOtherOrigin =
  (claimed: string): Fetcher =>
  (url, init) =>
    local(url.replace(claimed, "http://localhost"), init);

let token: string;
beforeAll(async () => {
  token = (await connect()).accessToken;
}, 60_000);

describe("on a healthy server", () => {
  it("passes the three checks that need no token", async () => {
    const checks = await smokeChecks("http://localhost", local);
    expect(checks.map((c) => [c.name, c.ok])).toEqual([
      ["/mcp refuses a request without a token", true],
      ["protected-resource metadata names this server", true],
      ["authorization server issues for this origin, with PKCE", true],
    ]);
    expect(report("http://localhost", checks)).toContain("Smoke test passed: 3 checks on http://localhost.");
  });

  it("with a test user's token, also lists the tools and runs who_am_i (one read, nothing written)", async () => {
    const checks = await smokeChecks("http://localhost", local, token);
    expect(checks).toHaveLength(5);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks[3]!.detail).toMatch(/^\d+ tools$/);
  });

  it("never prints the token", async () => {
    const checks = await smokeChecks("http://localhost", local, token);
    expect(report("http://localhost", checks)).not.toContain(token);
    expect(JSON.stringify(checks)).not.toContain(token);
  });
});

describe("catches what it exists to catch", () => {
  it("a server that believes it lives elsewhere (BETTER_AUTH_URL wrong, or the wrong Worker answering)", async () => {
    // Reached at production's URL, but the Worker issues for http://localhost.
    const production = ENVIRONMENTS.production.origin;
    const checks = await smokeChecks(production, viaOtherOrigin(production));
    expect(checks.every((c) => !c.ok)).toBe(true);
    expect(checks[1]!.detail).toContain("not https://learn-mcp-step-21.saadat-mcp.workers.dev/mcp");
    expect(report(production, checks)).toContain("Smoke test FAILED: 3 of 3 checks");
  });

  it("a token the server refuses (expired, or issued for the other environment) fails the signed-in checks", async () => {
    // protect-mcp.test.ts proves a token for another audience gets 401; here any refused token stands in for it.
    const checks = await smokeChecks("http://localhost", local, "not-a-token-for-this-server");
    expect(checks.slice(0, 3).every((c) => c.ok)).toBe(true);
    expect(checks[3]).toMatchObject({ ok: false });
    expect(checks[3]!.detail).toContain("got 401");
    // The status only: the body of a refused request is never echoed.
    expect(checks[3]!.detail).not.toContain("not-a-token-for-this-server");
  });

  it("an unprotected /mcp, or a site that isn't this server at all", async () => {
    const open: Fetcher = async () => new Response("<html>hello</html>", { status: 200, headers: { "content-type": "text/html" } });
    const checks = await smokeChecks("https://example.com", open);
    expect(checks.map((c) => c.ok)).toEqual([false, false, false]);
    expect(checks[0]!.detail).toBe("expected 401, got 200");
  });

  it("a server that is down: every check fails, and nothing throws", async () => {
    const down: Fetcher = async () => {
      throw new TypeError("fetch failed");
    };
    const checks = await smokeChecks("https://example.com", down, token);
    expect(checks).toHaveLength(5);
    expect(checks.every((c) => !c.ok && c.detail === "fetch failed")).toBe(true);
  });
});

describe("originOf", () => {
  it("accepts an origin or its /mcp URL, and only http(s)", () => {
    expect(originOf("https://learn-mcp-step-18-staging.saadat-mcp.workers.dev/mcp")).toBe("https://learn-mcp-step-18-staging.saadat-mcp.workers.dev");
    expect(originOf("http://localhost:8787")).toBe("http://localhost:8787");
    expect(() => originOf("ftp://example.com")).toThrow(/Not an http/);
    expect(() => originOf("not a url")).toThrow();
  });
});
