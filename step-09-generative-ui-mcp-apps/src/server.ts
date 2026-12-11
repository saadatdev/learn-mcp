import { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant/context";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerGetCompanySettings, registerUpdateCompanySettings } from "./tools/company-settings";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetOrder } from "./tools/get-order";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerInviteMember, registerRemoveMember } from "./tools/manage-members";
import { registerWhoAmI } from "./tools/who-am-i";
import { registerWidgets } from "./ui/widgets";

/** What one request's server is built with. */
export type ServerHooks = {
  /**
   * The request's tenant context (src/tenant/context.ts): company and user
   * from the access token, role and tier from D1, resolved once before this
   * request reached MCP and handed to every tool from here.
   */
  tenant: TenantContext;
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
 *
 * Step 7 makes the server multi-tenant by design: every tool gets one tenant
 * context per request, and forTenant() routes it to the company's database.
 * It adds the company tools: list_my_companies (which switches nothing),
 * company settings (Neon, cached in KV per company) and admin-only invite and
 * remove, written through Better Auth's database adapter.
 *
 * Step 8 adds search by meaning (pgvector, bge-m3 on Workers AI):
 * search_sales_policy (cites a rule's document and line, or abstains below a
 * measured threshold), find_products (the catalog by what a product is for),
 * and admin-only add_policy_document. Every search runs inside forTenant(), so
 * it only ever sees the signed-in company's passages.
 *
 * Step 9 gives the server screens (MCP Apps): three React widgets served as
 * ui:// resources (src/ui/widgets.ts), built from widgets/*.tsx by
 * scripts/build-widgets.ts. The pages hold no data, so every signed-in caller
 * gets the same ones; the data arrives only in the caller's own tool results.
 */
export function createServer({ tenant }: ServerHooks): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-09", version: "0.9.0" });

  // Tools receive the caller from here; none of them takes a user or company as input.
  registerWhoAmI(server, tenant);
  // Admin-only: it checks the role on every call, not just when listed.
  registerListCompanyMembers(server, tenant);

  // Sales data, read-only, always for the caller's company.
  registerDescribeSchema(server, tenant);
  registerAnswerBusinessQuestion(server, tenant);
  registerCompareDesigns(server, tenant);
  registerListOrders(server, tenant);
  registerGetOrder(server, tenant);
  registerGetSalesSummary(server, tenant);

  // Search by meaning, always within the caller's company.
  registerSearchSalesPolicy(server, tenant);
  registerFindProducts(server, tenant);
  // Admin-only, re-checked against D1 right before it replaces anything.
  registerAddPolicyDocument(server, tenant);

  // The one write: admins and members, re-checked against D1 just before writing.
  registerCreateOrder(server, tenant);
  // Step 9: the OrderForm widget, which calls create_order back through the host.
  registerOpenOrderForm(server, tenant);

  // The company: which ones the user is in (no switching), its settings, and its people.
  registerListMyCompanies(server, tenant);
  registerGetCompanySettings(server, tenant);
  // Admin-only, re-checked against D1 right before each change.
  registerUpdateCompanySettings(server, tenant);
  registerInviteMember(server, tenant);
  registerRemoveMember(server, tenant);

  // The widget pages (ui:// resources). Tools point to them in _meta.ui.resourceUri.
  registerWidgets(server);

  return server;
}
