import { afterEach, describe, expect, it, vi } from "vitest";
import { auth } from "../src/auth/auth";
import { MIN_SECRET_LENGTH, requireStrongSecret } from "../src/auth/secret";
import { ERAS, mcpRequest } from "./mcp";
import { REDIRECT_URI, RESOURCE, call, claimsOf, connect, registerClient, registrationRequest } from "./oauth";

// The security review of step 4, as tests: token validation, redirect URIs,
// cookies and CORS, the secret, and Client ID Metadata Documents end to end.
// (The CIMD fetcher's own redirect and 304 cases are in cimd-fetch.test.ts.)

afterEach(() => vi.unstubAllGlobals());

/** POST tools/list to /mcp with this bearer token. */
function mcpWith(token: string, origin?: string) {
  const request = mcpRequest("tools/list", { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: ERAS[1].meta } }, ERAS[1], undefined, token);
  const headers = new Headers(request.headers);
  if (origin) headers.set("origin", origin);
  return call("/mcp", { method: "POST", headers, body: request.body });
}

function base64url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Start /oauth2/authorize with PKCE for a client and a redirect URI. */
function authorize(clientId: string, redirectUri: string) {
  return call(
    `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: RESOURCE,
    })}`,
  );
}

describe("token validation on /mcp", () => {
  it("refuses an expired token, even one correctly signed for this server", async () => {
    const { accessToken } = await connect();
    const now = Math.floor(Date.now() / 1000);
    const { token } = await auth.api.signJWT({ body: { payload: { ...claimsOf(accessToken), iat: now - 7200, exp: now - 3600 } } });
    expect(claimsOf(token).aud).toEqual(claimsOf(accessToken).aud);
    const response = await mcpWith(token);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("refuses the ID token, which is for the app and not for this server", async () => {
    const { idToken } = await connect();
    expect(idToken).toBeTruthy();
    expect([claimsOf(idToken!).aud].flat()).not.toContain(RESOURCE);
    expect((await mcpWith(idToken!)).status).toBe(401);
  });

  it('refuses an unsigned token (alg "none") carrying real claims', async () => {
    const { accessToken } = await connect();
    const unsigned = `${base64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${base64url(JSON.stringify(claimsOf(accessToken)))}.`;
    expect((await mcpWith(unsigned)).status).toBe(401);
  });

  it("only reads the token from the Authorization header, never from the URL", async () => {
    const { accessToken } = await connect();
    const request = mcpRequest("tools/list", { jsonrpc: "2.0", id: 1, method: "tools/list" }, ERAS[0], undefined, "unused");
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    const response = await call(`/mcp?access_token=${accessToken}`, { method: "POST", headers, body: request.body });
    expect(response.status).toBe(401);
  });
});

describe("redirect URIs", () => {
  it.each([
    ["plain http on a public host", ["http://client.example/callback"]],
    ["a javascript: URL", ["javascript:alert(1)"]],
    ["a fragment", ["https://client.example/callback#steal"]],
  ])("registration refuses %s", async (_, redirect_uris) => {
    const response = await registrationRequest({ redirect_uris });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_redirect_uri" });
  });

  it.each([
    ["another site", "https://attacker.example/callback"],
    ["another path on the same site", "https://client.example/other"],
    ["the registered URI plus a query", `${REDIRECT_URI}?next=https://attacker.example`],
  ])("/authorize never sends a code or an error to %s", async (_, redirectUri) => {
    const clientId = await registerClient();
    const response = await authorize(clientId, redirectUri);
    const location = response.headers.get("location") ?? "";
    // Either a plain error, or Better Auth's own error page: never the unregistered URI.
    expect(location.startsWith(redirectUri)).toBe(false);
    expect(location).not.toContain("code=");
    if (location) expect(new URL(location, "http://localhost").host).toBe("localhost");
    await response.body?.cancel();
  });

  it("the consent page says where the code will go, and that a self-registered app's name isn't verified", async () => {
    let html = "";
    await connect({
      onConsentPage: async (path, cookie) => {
        html = await (await call(path, { headers: { cookie } })).text();
      },
    });
    expect(html).toContain("If you allow, you will be sent back to <strong>client.example</strong>");
    expect(html).toContain("not verified");
  });
});

describe("cookies and CORS", () => {
  it("refuses a cookie-authenticated POST from another site (CSRF)", async () => {
    const { cookie, userId } = await connect();
    const [company] = (await auth.api.listOrganizations({ headers: new Headers({ cookie }) })).map((org) => org.id);
    for (const path of ["/api/auth/organization/set-active", "/api/auth/oauth2/consent"]) {
      const response = await call(path, {
        method: "POST",
        headers: { cookie, origin: "https://attacker.example", "content-type": "application/json" },
        body: JSON.stringify({ organizationId: company, accept: true }),
      });
      expect(response.status, path).toBe(403);
      await response.body?.cancel();
    }
    expect(userId).toBeTruthy();
  });

  it("never lets a browser send credentials cross-origin", async () => {
    const responses = [
      await call("/api/auth/oauth2/token", { method: "OPTIONS", headers: { origin: "https://attacker.example" } }),
      await call("/.well-known/oauth-protected-resource/mcp", { headers: { origin: "https://attacker.example" } }),
      await mcpWith("not-a-token", "https://attacker.example"),
    ];
    for (const response of responses) {
      expect(response.headers.get("access-control-allow-credentials")).toBeNull();
      await response.body?.cancel();
    }
  });
});

describe("BETTER_AUTH_SECRET", () => {
  it.each([
    ["missing", undefined, "not set"],
    ["the .dev.vars.example placeholder", "replace-with-a-long-random-string", "placeholder"],
    ["Better Auth's default", "better-auth-secret-12345678901234567890", "placeholder"],
    ["too short", "x".repeat(MIN_SECRET_LENGTH - 1), "too short"],
  ])("refuses a secret that is %s", (_, secret, message) => {
    expect(() => requireStrongSecret(secret)).toThrow(message);
  });

  it("accepts a long random secret", () => {
    const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    expect(requireStrongSecret(secret)).toBe(secret);
  });
});

describe("Client ID Metadata Documents, end to end", () => {
  /** A made-up client whose metadata server answers with `respond`; every network fetch is recorded. */
  function cimdClient(respond: (clientId: string) => Response) {
    const clientId = `https://app-${crypto.randomUUID()}.example.com/oauth/client.json`;
    const fetched: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = input instanceof Request ? input.url : input.toString();
        fetched.push(url);
        return url === clientId ? respond(clientId) : new Response("unexpected", { status: 500 });
      }),
    );
    return { clientId, fetched };
  }

  const document = (clientId: string) =>
    Response.json({
      client_id: clientId,
      client_name: "Metadata test app",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });

  it("signs a person in with an app identified by its metadata document, and names its host on the consent page", async () => {
    const { clientId } = cimdClient(document);
    let html = "";
    const { accessToken } = await connect({
      clientId,
      onConsentPage: async (path, cookie) => {
        html = await (await call(path, { headers: { cookie } })).text();
      },
    });
    expect(claimsOf(accessToken).azp).toBe(clientId);
    expect(html).toContain(`(from <strong>${new URL(clientId).host}</strong>)`);
    expect(html).not.toContain("not verified");
  });

  it.each([301, 302, 303, 307, 308])("refuses an app whose document answers with a %i redirect, and never follows it", async (status) => {
    const { clientId, fetched } = cimdClient(
      () => new Response(null, { status, headers: { location: "https://attacker.example/client.json" } }),
    );
    const response = await authorize(clientId, REDIRECT_URI);
    // Not sent on to the login page, and the redirect target was never fetched.
    expect(response.headers.get("location") ?? "").not.toContain("/login");
    expect(fetched).toEqual([clientId]);
    await response.body?.cancel();
  });
});
