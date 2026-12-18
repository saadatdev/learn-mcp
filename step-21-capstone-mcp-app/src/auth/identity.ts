import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { withMcpCors } from "../cors";
import { resolveTenant, tenantExtra } from "../tenant/context";
import { auth } from "./auth";
import { MCP_PATH } from "./options";
import { log } from "../observability/log";

// Who is calling /mcp, worked out once per request, before any MCP handling.
//
//  1. Better Auth's requireMcpAuth checks the bearer token: signature (against
//     the signing keys in D1), issuer, audience (it must be THIS server's /mcp
//     URL) and expiry. Without a valid token it answers 401 with a
//     WWW-Authenticate header pointing to the protected-resource metadata,
//     which is how a client discovers where to sign the user in.
//  2. The user (sub) and the company chosen at sign-in (org_id) come from the
//     verified token, and nowhere else.
//  3. The tenant module (src/tenant/context.ts) turns them into the request's
//     tenant context: membership and role re-read from D1 now, plus the
//     company's tier. Someone removed since the token was issued is refused
//     here, before MCP; a demoted admin arrives as a member.
//  4. The context travels to the MCP server factory as the request's
//     authInfo, and every tool receives it from there. No tool takes a user or
//     company ID as an argument.

/** A JSON-RPC error response for a request that can't go ahead. */
function refuse(status: number, message: string): Response {
  return withMcpCors(
    Response.json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }, { status }),
  );
}

/** This server's resource identifier: the exact URL tokens must be issued for. */
const resource = new URL(MCP_PATH, env.BETTER_AUTH_URL).href;

/**
 * Wrap an MCP handler so it only ever sees verified requests, together with
 * the AuthInfo that carries the caller's tenant context.
 */
export function protectMcp(serve: (request: Request, authInfo: AuthInfo) => Promise<Response>) {
  const verified = requireMcpAuth(
    auth,
    async (request, claims) => {
      const userId = claims.sub;
      const orgId = claims.org_id;
      const clientId = claims.azp ?? claims.client_id;
      if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
        return refuse(403, "This access token doesn't name a user and a company. Disconnect and connect again.");
      }

      const tenant = await resolveTenant({ orgId, userId, clientId, requestId: crypto.randomUUID() });
      if (!tenant) {
        log.warn({ event: "not_a_member", orgId, userId });
        return refuse(
          403,
          "You are no longer a member of the company you connected with. Ask an admin to add you back, " +
            "or disconnect and connect again to choose another company.",
        );
      }

      const authInfo: AuthInfo = {
        token: request.headers.get("authorization")?.replace(/^\S+\s+/, "") ?? "",
        clientId,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(resource),
        extra: tenantExtra(tenant),
      };
      return serve(request, authInfo);
    },
    { resource },
  );

  // requireMcpAuth's own 401 has no CORS headers; add them so web clients can read it.
  return async (request: Request): Promise<Response> => {
    const response = await verified(request);
    return response.headers.has("access-control-allow-origin") ? response : withMcpCors(response);
  };
}
