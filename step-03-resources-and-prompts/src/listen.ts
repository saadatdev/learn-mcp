import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  type McpServerFactory,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
import { RequestScopedEventBus } from "./request-scoped-bus";

// A second, small handler that serves only subscriptions/listen streams.
//
// Why not agents' handler, which serves everything else? Its notify() uses
// the SDK's default bus, which writes to every open stream from inside the
// request that published (create_note's), and Workers refuse cross-request
// I/O. agents' createMcpHandler doesn't accept another bus, so listen
// streams are served here by the SDK's own createMcpHandler with
// RequestScopedEventBus, and create_note/delete_note publish to this bus.
// See NOTES.md for the full story.

/** True for a 2026-07-28 subscriptions/listen request (the method is repeated in the Mcp-Method header). */
export function isListenRequest(request: Request): boolean {
  return request.method === "POST" && request.headers.get("mcp-method") === "subscriptions/listen";
}

// The same CORS headers agents' handler adds to every response (its defaults).
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Expose-Headers": "mcp-session-id",
  "Access-Control-Max-Age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export type ListenHandler = {
  /** Serve one subscriptions/listen request: an SSE stream that stays open. */
  serve: (request: Request) => Promise<Response>;
  /** Publish change events to every listen stream open in this copy of the Worker. */
  notify: ServerNotifier;
};

/** Create once, at module level, like the main handler. */
export function createListenHandler(factory: McpServerFactory): ListenHandler {
  // Only 2026-07-28 requests come here, so the 2025 fallback is switched off.
  const sdkHandler = createMcpHandler(factory, { bus: new RequestScopedEventBus(), legacy: "reject" });

  async function serve(request: Request): Promise<Response> {
    // The same DNS-rebinding protection agents applies: on localhost accept
    // only localhost Host headers, on *.workers.dev only the Worker's own
    // hostname, and only browser Origins from those places.
    const url = new URL(request.url);
    const isLocal = localhostAllowedHostnames().includes(url.hostname);
    const isWorkersDev = url.hostname.endsWith(".workers.dev");
    const allowedHosts = isLocal ? localhostAllowedHostnames() : isWorkersDev ? [url.hostname] : undefined;
    const hostRejection = allowedHosts ? hostHeaderValidationResponse(request, allowedHosts) : undefined;
    if (hostRejection) return withCors(hostRejection);

    const allowedOrigins = [...localhostAllowedOrigins(), ...(isWorkersDev ? [url.hostname] : [])];
    const originRejection = originValidationResponse(request, allowedOrigins);
    if (originRejection) return withCors(originRejection);

    return withCors(await sdkHandler.fetch(request));
  }

  return { serve, notify: sdkHandler.notify };
}
