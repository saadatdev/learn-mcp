// Step 18: the post-deploy smoke test, as pure checks over a fetch function.
//
// scripts/smoke.ts runs them against a deployed environment right after
// `cf deploy` (CI does too), and test/smoke.test.ts runs the SAME checks
// against the local Worker, so the smoke test itself is tested.
//
// Without a token it proves the server is the right one and is protected:
//   1. /mcp without a token answers 401, and its WWW-Authenticate challenge
//      points at THIS origin's protected-resource document;
//   2. that document names <origin>/mcp as the resource (the token audience)
//      and <origin>/api/auth as the authorization server, with the three scopes;
//   3. the authorization server's issuer is <origin>/api/auth and it requires
//      PKCE (S256).
// A wrong BETTER_AUTH_URL, a deploy to the wrong Worker or a missing route
// fails one of these, before any customer finds it.
//
// With a token (a TEST user in a TEST company) it also makes one read:
//   4. tools/list answers with who_am_i among the tools;
//   5. who_am_i runs and is not an error.
// Nothing here writes, and the token is never printed.

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export type SmokeCheck = { name: string; ok: boolean; detail: string };

export const PROTOCOL = "2026-07-28";
export const REQUIRED_SCOPES = ["stockroom:read", "stockroom:write", "stockroom:admin"] as const;

/** The origin of a URL given as an origin or as its /mcp URL; only http(s). */
export function originOf(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`Not an http(s) URL: ${parsed.protocol}`);
  return parsed.origin;
}

async function jsonOf(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** One JSON-RPC reply, sent as plain JSON or as one Server-Sent Event. */
async function readJsonRpc(response: Response): Promise<{ result?: Record<string, unknown>; error?: unknown } | undefined> {
  const body = await response.text();
  try {
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      const data = body.split("\n").find((line) => line.startsWith("data: "));
      return data ? JSON.parse(data.slice("data: ".length)) : undefined;
    }
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function mcpCall(origin: string, token: string, method: string, params: Record<string, unknown>, name?: string): [string, RequestInit] {
  return [
    `${origin}/mcp`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        "mcp-method": method,
        ...(name ? { "mcp-name": name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": { name: "stockroom-smoke", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    },
  ];
}

/** Run every check against one origin. Never throws for a failing server: each failure is a check with ok false. */
export async function smokeChecks(origin: string, fetcher: Fetcher, token?: string): Promise<SmokeCheck[]> {
  const checks: SmokeCheck[] = [];
  const check = async (name: string, run: () => Promise<string>) => {
    try {
      checks.push({ name, ok: true, detail: await run() });
    } catch (error) {
      checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };
  const expect = (condition: boolean, message: string) => {
    if (!condition) throw new Error(message);
  };
  const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;

  await check("/mcp refuses a request without a token", async () => {
    const response = await fetcher(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status === 401, `expected 401, got ${response.status}`);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge.startsWith("Bearer "), "no Bearer challenge in WWW-Authenticate");
    expect(challenge.includes(`resource_metadata="${resourceMetadataUrl}"`), `the challenge doesn't point at ${resourceMetadataUrl}`);
    return "401 with a Bearer challenge for this origin";
  });

  await check("protected-resource metadata names this server", async () => {
    const response = await fetcher(resourceMetadataUrl);
    expect(response.status === 200, `expected 200, got ${response.status}`);
    const metadata = await jsonOf(response);
    expect(metadata?.resource === `${origin}/mcp`, `resource is ${String(metadata?.resource)}, not ${origin}/mcp`);
    const servers = metadata?.authorization_servers;
    expect(Array.isArray(servers) && servers.includes(`${origin}/api/auth`), `authorization_servers doesn't include ${origin}/api/auth`);
    const scopes = Array.isArray(metadata?.scopes_supported) ? (metadata.scopes_supported as unknown[]) : [];
    const missing = REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
    expect(missing.length === 0, `scopes_supported is missing ${missing.join(", ")}`);
    return `resource ${origin}/mcp`;
  });

  await check("authorization server issues for this origin, with PKCE", async () => {
    const response = await fetcher(`${origin}/.well-known/oauth-authorization-server/api/auth`);
    expect(response.status === 200, `expected 200, got ${response.status}`);
    const metadata = await jsonOf(response);
    expect(metadata?.issuer === `${origin}/api/auth`, `issuer is ${String(metadata?.issuer)}, not ${origin}/api/auth`);
    const methods = metadata?.code_challenge_methods_supported;
    expect(Array.isArray(methods) && methods.includes("S256"), "PKCE S256 is not supported");
    return `issuer ${origin}/api/auth`;
  });

  if (token) {
    await check("tools/list answers for a signed-in test user", async () => {
      const response = await fetcher(...mcpCall(origin, token, "tools/list", {}));
      // The status only: a failed sign-in's body can echo request details.
      expect(response.status === 200, `expected 200, got ${response.status} (is the smoke token still valid?)`);
      const reply = await readJsonRpc(response);
      const tools = (reply?.result?.tools as Array<{ name?: string }> | undefined) ?? [];
      expect(tools.some((tool) => tool.name === "who_am_i"), "who_am_i is not in tools/list");
      return `${tools.length} tools`;
    });
    await check("who_am_i runs (one read, no writes)", async () => {
      const response = await fetcher(...mcpCall(origin, token, "tools/call", { name: "who_am_i", arguments: {} }, "who_am_i"));
      expect(response.status === 200, `expected 200, got ${response.status}`);
      const reply = await readJsonRpc(response);
      expect(reply?.result !== undefined && reply.result.isError !== true, "who_am_i returned an error");
      return "ok";
    });
  }
  return checks;
}

/** One line per check, for the terminal and the CI log. */
export function report(origin: string, checks: readonly SmokeCheck[]): string {
  const lines = checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
  const failed = checks.filter((c) => !c.ok).length;
  lines.push(failed === 0 ? `Smoke test passed: ${checks.length} checks on ${origin}.` : `Smoke test FAILED: ${failed} of ${checks.length} checks on ${origin}.`);
  return lines.join("\n");
}
