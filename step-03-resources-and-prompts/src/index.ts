import { createMcpHandler } from "agents/mcp/server";
import { createListenHandler, isListenRequest } from "./listen";
import { createServer } from "./server";

const MCP_ROUTE = "/mcp";

// The factory both handlers call, once per request, to get a fresh McpServer.
const factory = () => createServer({ onNotesChanged });

// Created once, when the Worker starts. Neither handler keeps request data:
// they hold configuration and, for listen, the set of open streams.
//  - handler: agents' stateless handler, for every ordinary MCP request.
//  - listen:  serves only subscriptions/listen streams (see src/listen.ts for why).
const handler = createMcpHandler(factory, { route: MCP_ROUTE });
const listen = createListenHandler(factory);

/**
 * Called by create_note and delete_note after a successful write. Every
 * subscriptions/listen stream open in THIS copy of the Worker that asked for
 * resource-list changes gets notifications/resources/list_changed, so its
 * client re-runs resources/list. With no stream open it does nothing.
 */
function onNotesChanged(): void {
  listen.notify.resourcesChanged();
}

// Wrap the handlers in an object instead of exporting one directly: Wrangler
// treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname !== MCP_ROUTE) {
      return new Response(`Not found. The MCP endpoint is ${MCP_ROUTE}.\n`, {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (isListenRequest(request)) return listen.serve(request);
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
