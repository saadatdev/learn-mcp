import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withMcpCors } from "../cors";
import { auth } from "./auth";
import { MCP_PATH } from "./options";

// Who is calling /mcp, worked out once per request, before any MCP handling.
//
//  1. Better Auth's requireMcpAuth checks the bearer token: signature (against
//     the signing keys in D1), issuer, audience (it must be THIS server's /mcp
//     URL) and expiry. Without a valid token it answers 401 with a
//     WWW-Authenticate header pointing to the protected-resource metadata,
//     which is how a client discovers where to sign the user in.
//  2. The user (sub) and the company chosen at sign-in (org_id) come from the
//     verified token, and nowhere else.
//  3. The role is looked up in the membership table now, on every request, so
//     removing someone or changing their role takes effect on their next call.
//  4. The result travels to the MCP server factory as the request's authInfo,
//     and the tools receive it from there. No tool takes a user or company ID
//     as an argument.

export type Role = "admin" | "member";

/** The caller of one /mcp request, as every tool sees it. */
export type Identity = {
  userId: string;
  orgId: string;
  role: Role;
  /** The app that holds the token: a CIMD URL (ChatGPT, Claude) or a DCR client ID. */
  clientId: string;
};

const identitySchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(["admin", "member"]),
  clientId: z.string().min(1),
});

/** Where the identity sits inside authInfo.extra. */
const IDENTITY_KEY = "stockroom.identity";

/**
 * The prefix for everything that belongs to one user in one company: KV keys,
 * cache entries and (from step 11) Durable Object names. Unused while step 5
 * keeps per-user data only in Neon, where rows carry org_id instead.
 */
export function userScope({ orgId, userId }: Pick<Identity, "orgId" | "userId">): string {
  return `org:${orgId}:user:${userId}`;
}

/**
 * Better Auth stores roles as text, comma-separated when someone holds several.
 * An owner has every admin right; anything unrecognised gets the least access.
 */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/** The caller's current role in a company, or null if they are no longer a member. */
export async function currentRole(orgId: string, userId: string): Promise<Role | null> {
  const row = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ?`)
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

/** A JSON-RPC error response for a request that can't go ahead. */
function refuse(status: number, message: string): Response {
  return withMcpCors(
    Response.json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }, { status }),
  );
}

/** Read and check the identity the factory finds in authInfo. Throws if it is missing: fail closed. */
export function identityFrom(authInfo: AuthInfo | undefined): Identity {
  return identitySchema.parse(authInfo?.extra?.[IDENTITY_KEY]);
}

/** This server's resource identifier: the exact URL tokens must be issued for. */
const resource = new URL(MCP_PATH, env.BETTER_AUTH_URL).href;

/**
 * Wrap an MCP handler so it only ever sees verified requests, together with
 * the AuthInfo describing the caller.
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

      const role = await currentRole(orgId, userId);
      if (!role) {
        return refuse(
          403,
          "You are no longer a member of the company you connected with. Ask an admin to add you back, " +
            "or disconnect and connect again to choose another company.",
        );
      }

      const identity: Identity = { userId, orgId, role, clientId };
      const authInfo: AuthInfo = {
        token: request.headers.get("authorization")?.replace(/^\S+\s+/, "") ?? "",
        clientId,
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(resource),
        extra: { [IDENTITY_KEY]: identity },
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
