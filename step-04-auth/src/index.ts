import type { McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { type Identity, identityFrom, protectMcp, userScope } from "./auth/identity";
import { isAuthPage, serveAuthPage } from "./auth/pages";
import { handleAuthRequest, isAuthRequest } from "./auth/routes";
import { createListenHandler, isListenRequest } from "./listen";
import { asAudience } from "./request-scoped-bus";
import { createServer } from "./server";

const MCP_ROUTE = "/mcp";

/**
 * The factory both handlers call, once per request, to get a fresh McpServer.
 * The verified caller arrives in ctx.authInfo (put there by protectMcp), and
 * the tools receive it from createServer. identityFrom throws if it is
 * missing, so a request can never reach a tool without one.
 */
function factory(ctx: McpRequestContext) {
  const identity = identityFrom(ctx.authInfo);
  return createServer({ identity, onNotesChanged: () => notifyNotesChanged(identity) });
}

// Created once, when the Worker starts. Neither handler keeps request data:
// they hold configuration and, for listen, the set of open streams.
//  - handler: agents' stateless handler, for every ordinary MCP request.
//  - listen:  serves only subscriptions/listen streams (see src/listen.ts for why).
const handler = createMcpHandler(factory, { route: MCP_ROUTE });
const listen = createListenHandler(factory);

/**
 * Called by create_note and delete_note after a successful write. Every
 * subscriptions/listen stream open in THIS copy of the Worker for the same
 * user and company, and that asked for resource-list changes, gets
 * notifications/resources/list_changed. Nobody else hears about it.
 */
function notifyNotesChanged(identity: Identity): void {
  asAudience(userScope(identity), () => listen.notify.resourcesChanged());
}

/** /mcp, for verified callers only: listen streams to one handler, everything else to agents'. */
const serveMcp = protectMcp(async (request, authInfo) => {
  if (isListenRequest(request)) return listen.serve(request, authInfo, userScope(identityFrom(authInfo)));
  return handler.fetch(request, { authInfo });
});

// Wrap the handlers in an object instead of exporting one directly: Wrangler
// treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    // Sign-in, tokens and the discovery documents: Better Auth (src/auth/).
    if (isAuthRequest(pathname)) return handleAuthRequest(request);
    // The pages a person sees while connecting: sign in, choose a company, consent.
    if (isAuthPage(pathname)) return serveAuthPage(request);
    if (pathname !== MCP_ROUTE) {
      return new Response(`Not found. The MCP endpoint is ${MCP_ROUTE}.\n`, {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    // A browser's CORS preflight carries no token by design; agents answers it.
    if (request.method === "OPTIONS") return handler(request, env, ctx);
    return serveMcp(request);
  },
} satisfies ExportedHandler<Env>;
