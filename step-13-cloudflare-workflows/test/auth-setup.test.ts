import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";

// Better Auth as the OAuth server: what MCP clients discover, and the company
// every new user gets. (Protecting /mcp and the sign-in pages come next.)

function get(path: string, headers: Record<string, string> = {}) {
  return exports.default.fetch(new Request(`http://localhost${path}`, { headers: { host: "localhost", ...headers } }));
}

type ResourceMetadata = { resource: string; authorization_servers: string[]; bearer_methods_supported: string[] };
type ServerMetadata = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  jwks_uri: string;
  client_id_metadata_document_supported?: boolean;
  grant_types_supported: string[];
  code_challenge_methods_supported: string[];
  token_endpoint_auth_methods_supported: string[];
};

describe("discovery metadata", () => {
  it("publishes the protected-resource document for /mcp (RFC 9728)", async () => {
    const response = await get("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = await response.json<ResourceMetadata>();
    expect(metadata.resource).toBe("http://localhost/mcp");
    expect(metadata.authorization_servers).toEqual(["http://localhost/api/auth"]);
    expect(metadata.bearer_methods_supported).toEqual(["header"]);
  });

  it("publishes the authorization-server document, preferring CIMD with DCR as fallback (RFC 8414)", async () => {
    const response = await get("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = await response.json<ServerMetadata>();
    expect(metadata.issuer).toBe("http://localhost/api/auth");
    expect(metadata.authorization_endpoint).toBe("http://localhost/api/auth/oauth2/authorize");
    expect(metadata.token_endpoint).toBe("http://localhost/api/auth/oauth2/token");
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe("http://localhost/api/auth/oauth2/register");
    // PKCE with S256, people only (no client_credentials), public clients allowed.
    expect(metadata.code_challenge_methods_supported).toContain("S256");
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
  });

  it("lets a browser-based client read discovery and the token endpoint from another origin", async () => {
    const response = await get("/.well-known/oauth-protected-resource/mcp", { origin: "http://localhost:6274" });
    expect(response.headers.get("access-control-allow-origin")).toBe("*");

    const preflight = await exports.default.fetch(
      new Request("http://localhost/api/auth/oauth2/token", {
        method: "OPTIONS",
        headers: { host: "localhost", origin: "http://localhost:6274", "access-control-request-method": "POST" },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("keeps cookie-based endpoints, such as sign-in, same-origin only", async () => {
    const response = await get("/api/auth/get-session", { origin: "https://evil.example" });
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("companies", () => {
  it("gives a new user a personal company, with them as its admin, and starts their session in it", async () => {
    const email = `new-${crypto.randomUUID()}@example.com`;
    const signUp = await auth.api.signUpEmail({
      body: { name: "Ayesha", email, password: "a-long-test-password" },
    });

    const members = await env.AUTH_DB.prepare(
      `SELECT m.role, o.name, o.slug, o.id FROM member m JOIN organization o ON o.id = m.organizationId WHERE m.userId = ?`,
    )
      .bind(signUp.user.id)
      .all<{ role: string; name: string; slug: string; id: string }>();
    expect(members.results).toHaveLength(1);
    const [company] = members.results;
    expect(company).toMatchObject({ role: "admin", name: "Ayesha (personal)", slug: `personal-${signUp.user.id.toLowerCase()}` });

    const session = await env.AUTH_DB.prepare(`SELECT activeOrganizationId FROM session WHERE userId = ?`)
      .bind(signUp.user.id)
      .first<{ activeOrganizationId: string | null }>();
    expect(session?.activeOrganizationId).toBe(company?.id);
  });
});
