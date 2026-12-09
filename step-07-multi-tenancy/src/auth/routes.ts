import { auth } from "./auth";
import { AUTH_BASE_PATH } from "./options";

// Which requests belong to Better Auth, and the CORS rules for them.
//
// Better Auth answers two kinds of path:
//  - its endpoints under /api/auth (sign-in, /oauth2/authorize, /oauth2/token,
//    /oauth2/register, /jwks, the organization endpoints, ...);
//  - the discovery documents MCP clients fetch first, which by the standards
//    live at the root of the site: /.well-known/oauth-protected-resource/mcp
//    (RFC 9728) and /.well-known/oauth-authorization-server/api/auth (RFC 8414).

export function isAuthRequest(pathname: string): boolean {
  return pathname.startsWith(`${AUTH_BASE_PATH}/`) || pathname.startsWith("/.well-known/");
}

/**
 * Endpoints a client running in a web page (such as the MCP Inspector) calls
 * from another origin: the discovery documents, client registration, the
 * token exchange and the public keys. They use no cookies, so any origin may
 * read them. Sign-in, consent and the organization endpoints use the session
 * cookie and stay same-origin only.
 */
function isPublicOAuthEndpoint(pathname: string): boolean {
  if (pathname.startsWith("/.well-known/")) return true;
  const publicPaths = ["/oauth2/token", "/oauth2/register", "/oauth2/revoke", "/oauth2/userinfo", "/jwks"];
  return publicPaths.some((path) => pathname === `${AUTH_BASE_PATH}${path}`);
}

const PUBLIC_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

export async function handleAuthRequest(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  const cors = isPublicOAuthEndpoint(pathname);
  if (cors && request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: PUBLIC_CORS_HEADERS });
  }

  const response = await auth.handler(request);
  if (!cors) return response;

  // Copy the response so its headers can be changed.
  const withCors = new Response(response.body, response);
  for (const [name, value] of Object.entries(PUBLIC_CORS_HEADERS)) withCors.headers.set(name, value);
  return withCors;
}
