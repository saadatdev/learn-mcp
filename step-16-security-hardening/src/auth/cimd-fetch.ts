import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// The transport Better Auth's cimd() plugin uses to download a Client ID
// Metadata Document (and any jwks_uri it names). Better Auth ships one for
// Node only (@better-auth/cimd/node, which pins DNS answers with node:net), so
// a Worker supplies its own, as the cimd docs ask.
//
// What this fetcher guarantees:
//  - HTTPS only, and never an IP address, a localhost-style name or this
//    server's own host, so a client_id can't point our server at an internal
//    address, or at itself (where the consent page would show our own,
//    trusted host name as the app's origin).
//  - Redirects are refused (301, 302, 303, 307, 308): a document must be served
//    from the exact URL that is the client's ID, or anyone controlling a
//    redirect could pose as that client.
//  - 304 Not Modified is let through: cimd() revalidates cached documents with
//    If-None-Match / If-Modified-Since, and 304 is how a server says "unchanged".
//  - Responses are passed back untouched otherwise; cimd() itself enforces its
//    5-second timeout and 5 KB document limit.
//
// Why no DNS pinning here: a Worker can't resolve DNS itself or choose the
// address it connects to. Its fetch() leaves through Cloudflare's network,
// which doesn't route to private or loopback addresses, so the address check
// the Node transport does is covered by the platform.

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Host names that are never a public client's metadata server. */
function isForbiddenHost(hostname: string, ownHost: string): boolean {
  const host = hostname.toLowerCase();
  if (host === ownHost.toLowerCase()) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;
  // An IPv4 literal, or an IPv6 literal (URL keeps the brackets).
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) return true;
  return false;
}

/** Thrown for a URL or response the fetcher refuses; cimd() reports it as an invalid client. */
export class ClientMetadataFetchError extends Error {
  override name = "ClientMetadataFetchError";
}

/**
 * The fetcher for one server. ownHost is this server's host name (from
 * BETTER_AUTH_URL), which is never a client's metadata server.
 */
export function clientMetadataFetcher({ ownHost }: { ownHost: string }): ClientMetadataResourceFetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.protocol !== "https:") {
      throw new ClientMetadataFetchError(`Client metadata must be served over HTTPS: ${url.href}`);
    }
    if (url.username || url.password || isForbiddenHost(url.hostname, ownHost)) {
      throw new ClientMetadataFetchError(`Client metadata host is not allowed: ${url.hostname}`);
    }

    // "manual" hands a redirect back to us instead of following it.
    const response = await fetch(url, { ...init, redirect: "manual" });
    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel();
      throw new ClientMetadataFetchError(
        `Client metadata at ${url.href} answered with a redirect (${response.status}), which is not allowed`,
      );
    }
    return response;
  };
}
