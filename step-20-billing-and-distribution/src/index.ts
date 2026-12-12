import type { McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { protectMcp } from "./auth/identity";
import { isAuthPage, serveAuthPage } from "./auth/pages";
import { handleAuthRequest, isAuthRequest } from "./auth/routes";
import { handleBillingRequest, isBillingRequest } from "./billing/routes";
import { handleEventsQueue } from "./events/consumer";
import { isEventsQueue } from "./events/messages";
import { handleQueue } from "./imports/consumer";
import { annotateActiveSpan, tenantAttributes } from "./observability/trace";
import { createServer } from "./server";
import { tenantFrom } from "./tenant/context";

// Step 11: the Durable Object class must be exported from the Worker's main module,
// so the Worker's own UserState export (declared in cloudflare.config.ts "exports") can find it. It lives in the same
// Worker as /mcp and is reached only from MCP tools.
export { UserState } from "./state/user-state";
// Step 13: the sales-report Workflow class, declared in cloudflare.config.ts (exports.workflow)
// and bound as SALES_REPORTS. Its runs are started only by src/reports/runs.ts.
export { SalesReportWorkflow } from "./reports/workflow";
export { EventHub } from "./events/hub";
// Step 20: one CompanyUsage per company (org:<orgId>), counting its usage this month against its plan.
export { CompanyUsage } from "./state/company-usage";

const MCP_ROUTE = "/mcp";

/**
 * The factory the handler calls, once per request, to get a fresh McpServer.
 * The request's tenant context arrives in ctx.authInfo (put there by
 * protectMcp), and the tools receive it from createServer. tenantFrom throws
 * if it is missing, so a request can never reach a tool without one.
 */
function factory(ctx: McpRequestContext) {
  const tenant = tenantFrom(ctx.authInfo);
  // Step 17: label the request's root span with who it is for (IDs only), so
  // a trace can be found from the company, user or request ID.
  annotateActiveSpan(tenantAttributes(tenant));
  // Step 16: the scopes the verified token was granted travel with the tenant.
  return createServer({ tenant, scopes: ctx.authInfo?.scopes ?? [] });
}

// Created once, when the Worker starts. agents' stateless handler keeps no
// request data: every request builds its own server through the factory.
const handler = createMcpHandler(factory, { route: MCP_ROUTE });

/** /mcp, for verified callers only. */
const serveMcp = protectMcp((request, authInfo) => handler.fetch(request, { authInfo }));

// Wrap the handler in an object instead of exporting it directly: Wrangler
// treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    // Step 17: the route, not the full URL: a query string can hold a code or a token.
    annotateActiveSpan({ "http.route": pathname === MCP_ROUTE ? MCP_ROUTE : isAuthRequest(pathname) ? "/api/auth/*" : isAuthPage(pathname) ? "auth page" : isBillingRequest(pathname) ? "/billing/*" : "other" });
    // Sign-in, tokens and the discovery documents: Better Auth (src/auth/).
    if (isAuthRequest(pathname)) return handleAuthRequest(request);
    // The pages a person sees while connecting: sign in, choose a company, consent.
    if (isAuthPage(pathname)) return serveAuthPage(request);
    // Step 20: the billing pages (opened in a browser, outside the chat) and Stripe's webhook.
    if (isBillingRequest(pathname)) return handleBillingRequest(request);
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
  // Step 12: this same Worker consumes the order-imports queue and its
  // dead-letter queue (cloudflare.config.ts triggers), in the background.
  queue(batch) {
    // Step 15: webhook deliveries have their own queue (and dead-letter queue).
    if (isEventsQueue(batch.queue)) return handleEventsQueue(batch);
    return handleQueue(batch);
  },
} satisfies ExportedHandler<Env>;
