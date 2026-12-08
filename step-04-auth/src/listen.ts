import {
  type AuthInfo,
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  type McpServerFactory,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
import { withMcpCors } from "./cors";
import { RequestScopedEventBus, asAudience } from "./request-scoped-bus";

// A second, small handler that serves only subscriptions/listen streams.
//
// Why not agents' handler, which serves everything else? Its notify() uses
// the SDK's default bus, which writes to every open stream from inside the
// request that published (create_note's), and Workers refuse cross-request
// I/O. agents' createMcpHandler doesn't accept another bus, so listen
// streams are served here by the SDK's own createMcpHandler with
// RequestScopedEventBus, and create_note/delete_note publish to this bus.
// See step 3's NOTES.md for the full story.
//
// Since step 4 it only ever sees verified requests (src/index.ts runs the
// token check first), and each stream hears only its own user's events.

/** True for a 2026-07-28 subscriptions/listen request (the method is repeated in the Mcp-Method header). */
export function isListenRequest(request: Request): boolean {
  return request.method === "POST" && request.headers.get("mcp-method") === "subscriptions/listen";
}

export type ListenHandler = {
  /**
   * Serve one verified subscriptions/listen request: an SSE stream that stays
   * open. `audience` (org:<orgId>:user:<userId>) decides which events it gets.
   */
  serve: (request: Request, authInfo: AuthInfo, audience: string) => Promise<Response>;
  /** Publish change events; call it inside asAudience() so only that user's streams hear them. */
  notify: ServerNotifier;
};

/** Create once, at module level, like the main handler. */
export function createListenHandler(factory: McpServerFactory): ListenHandler {
  // Only 2026-07-28 requests come here, so the 2025 fallback is switched off.
  const sdkHandler = createMcpHandler(factory, { bus: new RequestScopedEventBus(), legacy: "reject" });

  async function serve(request: Request, authInfo: AuthInfo, audience: string): Promise<Response> {
    // The same DNS-rebinding protection agents applies: on localhost accept
    // only localhost Host headers, on *.workers.dev only the Worker's own
    // hostname, and only browser Origins from those places.
    const url = new URL(request.url);
    const isLocal = localhostAllowedHostnames().includes(url.hostname);
    const isWorkersDev = url.hostname.endsWith(".workers.dev");
    const allowedHosts = isLocal ? localhostAllowedHostnames() : isWorkersDev ? [url.hostname] : undefined;
    const hostRejection = allowedHosts ? hostHeaderValidationResponse(request, allowedHosts) : undefined;
    if (hostRejection) return withMcpCors(hostRejection);

    const allowedOrigins = [...localhostAllowedOrigins(), ...(isWorkersDev ? [url.hostname] : [])];
    const originRejection = originValidationResponse(request, allowedOrigins);
    if (originRejection) return withMcpCors(originRejection);

    // The stream subscribes to the bus while this runs, so it is tagged with the caller's audience.
    return withMcpCors(await asAudience(audience, () => sdkHandler.fetch(request, { authInfo })));
  }

  return { serve, notify: sdkHandler.notify };
}
