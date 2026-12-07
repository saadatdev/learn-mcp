import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

const MCP_ROUTE = "/mcp";

// Created once, when the Worker starts. The handler holds configuration only:
// for every request it calls createServer() to get a fresh McpServer, so no
// request data is ever kept here in module scope.
const handler = createMcpHandler(createServer, { route: MCP_ROUTE });

// Wrap the handler in an object instead of exporting it directly: Wrangler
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
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
