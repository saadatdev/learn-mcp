import { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "./auth/identity";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerWhoAmI } from "./tools/who-am-i";

/** What one request's server is built with. */
export type ServerHooks = {
  /**
   * The verified caller: user and company from the access token, role from
   * the membership table, checked before this request reached MCP.
   */
  identity: Identity;
};

/**
 * The factory that createMcpHandler calls on every request.
 *
 * It builds a brand-new McpServer each time, so nothing from one request
 * (arguments, results, client details) can leak into another. Business data
 * lives in Neon Postgres (src/db/), sign-in data in D1; nothing is kept in
 * memory between requests.
 *
 * Step 5 replaces the notes from steps 2 to 4 with sales data: three
 * read-only sales tools beside the two account tools. Every sales tool runs
 * fixed SQL for the caller's company; none accepts SQL from the model. The
 * server is tools-only: no resources and no prompts.
 *
 * Step 6 adds production data tools: list_orders (filtered, paged) and
 * get_sales_summary (totals by month, product or customer), all running through
 * forTenant() as the least-privilege connector role, via Hyperdrive, and the
 * server's first write, create_order (one transaction, prices copied from the
 * catalog, the caller's role re-checked right before writing).
 */
export function createServer({ identity }: ServerHooks): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.5.0" });

  // Tools receive the caller from here; none of them takes a user or company as input.
  registerWhoAmI(server, identity);
  // Admin-only: it checks the role on every call, not just when listed.
  registerListCompanyMembers(server, identity);

  // Sales data, read-only, always for the caller's company.
  registerDescribeSchema(server, identity);
  registerAnswerBusinessQuestion(server, identity);
  registerCompareDesigns(server, identity);
  registerListOrders(server, identity);
  registerGetSalesSummary(server, identity);

  // The one write: admins and members, re-checked against D1 just before writing.
  registerCreateOrder(server, identity);

  return server;
}
