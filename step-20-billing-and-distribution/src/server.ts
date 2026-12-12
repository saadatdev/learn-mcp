import { McpServer } from "@modelcontextprotocol/server";
import { serverName } from "./environment";
import type { TenantContext } from "./tenant/context";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerGetMyPlan, registerUpgradePlan } from "./tools/billing";
import { registerGetCompanySettings, registerUpdateCompanySettings } from "./tools/company-settings";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerUpdateCompanyPlaybook } from "./tools/company-playbook";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerAddToDraft, registerClearDraft, registerSubmitDraft, registerViewDraft } from "./tools/draft-order";
import { registerFindProducts } from "./tools/find-products";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerGetOrder } from "./tools/get-order";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerReadSkill } from "./tools/read-skill";
import { registerSalesReports } from "./tools/sales-reports";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerShowDashboard } from "./tools/show-dashboard";
import { registerInviteMember, registerRemoveMember } from "./tools/manage-members";
import { registerWhoAmI } from "./tools/who-am-i";
import { registerSkills } from "./skills/catalog";
import { registerReportTasks } from "./tasks/report-tasks";
import { registerEvents } from "./events/handlers";
import { registerWidgets } from "./ui/widgets";
import { requestStateVerifier } from "./security/confirm";
import { guardTools } from "./security/guard";
import { READ } from "./security/scopes";

/** What one request's server is built with. */
export type ServerHooks = {
  /**
   * The request's tenant context (src/tenant/context.ts): company and user
   * from the access token, role and tier from D1, resolved once before this
   * request reached MCP and handed to every tool from here.
   */
  tenant: TenantContext;
  /**
   * Step 16: the OAuth scopes the verified access token was granted. Tools are
   * checked by the SDK (requireScopes); the skills source uses this directly.
   */
  scopes: readonly string[];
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
 *
 * Step 10 serves skills (the Skills over MCP extension, src/skills/catalog.ts):
 * the shared monthly-sales-review procedure, the same for every company, and
 * each company's own company-playbook, built from its row in Neon and listed
 * and served to that company only, never cached as public. read_skill hands
 * the same files to clients without the extension; admins keep the playbook
 * with update_company_playbook.
 *
 * Step 11 adds per-user state in a Durable Object (src/state/): each signed-in
 * user's UserState object, named org:<orgId>:user:<userId> from the verified
 * token, holds their draft order (add_to_draft, view_draft, clear_draft,
 * submit_draft) and their write rate limit. This handler stays stateless: a
 * tool asks the user's object during the call, and keeps nothing itself.
 *
 * Step 12 adds background work (Cloudflare Queues, src/imports/): admin-only
 * bulk_import_orders checks a CSV, records the import in Neon and queues its
 * rows in batches of 50, each message in the tenant envelope, then returns at
 * once; the queue consumer writes the orders, re-checking the company and the
 * user's role before every batch. get_import_status shows the user's own
 * imports: rows done, rows failed with reasons, and whether it has finished.
 *
 * Step 13 adds a durable job (Cloudflare Workflows, src/reports/): a member's
 * start_sales_report records a report row and starts a Workflow run whose
 * params are the tenant envelope; the run reads the year's orders a page per
 * step, computes the totals, saves the report and waits for an admin's
 * approve_report, re-checking the approver and the starter just before it
 * publishes. get_report_status and cancel_sales_report reach a run only
 * through its row in the caller's company.
 *
 * Step 14 adds long-running work through MCP Tasks (the
 * io.modelcontextprotocol/tasks extension, src/tasks/): generate_sales_report
 * builds a report over any run of months in the same Workflow and, for a
 * client that declared the extension, returns a task handle at once.
 * tasks/get, tasks/update and tasks/cancel find the task through its report
 * row in the caller's company only (the starter, or an admin for get and
 * cancel), and a period of more than twelve months asks the requester to
 * confirm inside the task. Clients without Tasks get the reportId, the
 * TaskStatus widget and the step 13 tools instead.
 *
 * Step 15 adds events (the io.modelcontextprotocol/events extension,
 * src/events/): create_order and submit_draft write order.created, and
 * sales.threshold_reached when an order takes its month over the company's
 * monthly target, into an outbox table in the order's own transaction.
 * events/poll reads that outbox after a cursor; events/subscribe registers a
 * verified https webhook in the company's EventHub Durable Object, which
 * relays new events to a queue whose consumer re-checks the subscriber and
 * signs each POST. list_recent_events shows the same events to clients
 * without the extension.
 *
 * Step 16 hardens it (SECURITY.md, src/security/): every tool needs an OAuth
 * scope (stockroom:read, :write or :admin, checked by the SDK's requireScopes
 * before the tool runs, and by requireScope() in the events, tasks and skills
 * methods), on top of the role re-checked in D1. Destructive tools ask the
 * user to confirm, through form elicitation with a sealed requestState or a
 * sealed two-call confirmationToken. Every tool call is counted against a
 * per-user limit and written to the audit log, and results that carry text
 * other people wrote say it is data, not instructions.
 *
 * Step 19 adds show_dashboard (DASHBOARD.md, src/dashboard/): one tool whose
 * input is a layout of approved panels (KPI cards, charts, tables, the report,
 * the draft, imports, an order form) for a period. The model picks the panels
 * from the user's intent; the server validates the layout with Zod, fills each
 * panel from the caller's own company, decides per panel what this user may
 * see, and the dashboard widget draws it from the widget library.
 *
 * Step 20 adds plans and billing (BILLING.md, src/billing/): three plans in
 * Neon, monthly limits counted per company in the CompanyUsage Durable Object
 * and checked on every tool call (src/security/guard.ts), get_my_plan with the
 * PlanUsage widget, and upgrade_plan, which sends an admin to Stripe Checkout
 * outside the chat. Only Stripe's signed webhook changes a plan.
 */
export function createServer({ tenant, scopes }: ServerHooks): McpServer {
  const server = new McpServer(
    // The Worker's name (learn-mcp-step-20), from RESOURCE_PREFIX.
    { name: serverName(), version: "0.20.0" },
    {
      // Step 16: every requestState a client echoes back (a confirmation retry)
      // is checked here, before any handler runs: HMAC, expiry, and that it was
      // minted for this company, user and app. Anything else is refused with
      // -32602 "Invalid or expired requestState".
      requestState: { verify: requestStateVerifier(tenant) },
    },
  );
  // Step 16: scopes, the all-calls limit, the audit log and the untrusted-text
  // note for every tool. Must run before the first registerTool below.
  guardTools(server, tenant);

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
  // Step 11: a draft order built over several messages, kept in the user's Durable Object.
  registerAddToDraft(server, tenant);
  registerViewDraft(server, tenant);
  registerClearDraft(server, tenant);
  registerSubmitDraft(server, tenant);
  // Step 12: many orders at once, in the background (admins only, re-checked before every batch).
  registerBulkImportOrders(server, tenant);
  registerGetImportStatus(server, tenant);
  // Step 13: a year-end sales report, built by a Workflow and published after an admin approves it.
  registerSalesReports(server, tenant);
  // Step 14: the same report over any run of months, as an MCP task for clients that support Tasks.
  registerGenerateSalesReport(server, tenant);
  // Step 15: what happened recently (the Events fallback), the caller's company only.
  registerListRecentEvents(server, tenant);
  // Step 19: the intent-driven dashboard. The model composes approved panels; the server fills them.
  registerShowDashboard(server, tenant);
  // Step 20: the plan and this month's usage (anyone), and an upgrade through Stripe Checkout
  // (admins; not listed where UPGRADE_LINKS hides upgrades). Neither counts against the plan.
  registerGetMyPlan(server, tenant);
  registerUpgradePlan(server, tenant);

  // The company: which ones the user is in (no switching), its settings, and its people.
  registerListMyCompanies(server, tenant);
  registerGetCompanySettings(server, tenant);
  // Admin-only, re-checked against D1 right before each change.
  registerUpdateCompanySettings(server, tenant);
  registerInviteMember(server, tenant);
  registerRemoveMember(server, tenant);

  // Step 10: the playbook behind the company-playbook skill (admin-only, re-checked
  // against D1), and the skills themselves as a tool for clients without the extension.
  registerUpdateCompanyPlaybook(server, tenant);
  registerReadSkill(server, tenant);

  // The widget pages (ui:// resources). Tools point to them in _meta.ui.resourceUri.
  registerWidgets(server);

  // Step 10: skills/list, skills/get and the skill:// files, for THIS caller only.
  // Must run before the server connects, which createMcpHandler does after this returns.
  // Step 16: only for a token with stockroom:read; skills/list and skills/get also check it.
  registerSkills(server, tenant, { canRead: scopes.includes(READ) });
  // Step 14: tasks/get, tasks/update and tasks/cancel, for THIS caller's reports only.
  registerReportTasks(server, tenant);
  // Step 15: events/list, poll, subscribe, unsubscribe (and a refused stream), for THIS caller only.
  registerEvents(server, tenant);

  return server;
}
