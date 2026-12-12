import { ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { log } from "../observability/log";

// Step 16: OAuth scopes, the token's half of least privilege.
//
// Two independent questions are asked on every call, and both must say yes:
//
//   1. Did the person let THIS APP do this kind of thing? (the token's scopes)
//      They chose that on the consent page when they connected the app, and
//      it is fixed for the token's life. Checked here, before the tool runs.
//   2. May THIS PERSON do it in this company right now? (their role in D1)
//      Re-read on every request (src/tenant/context.ts) and again right before
//      every consequential write (refuseUnlessAdmin, currentRole). Scopes
//      never replace this check: an admin scope on a member's token grants
//      nothing, and a demoted admin's old token can't still act as an admin.
//
// So a scope is a ceiling the user put on the app, and the role is a ceiling
// the company put on the user.

/** Read the company's data: orders, sales, policies, settings, events, skills. */
export const READ = "stockroom:read";
/** Make ordinary changes: orders, drafts, reports, event subscriptions, tasks. */
export const WRITE = "stockroom:write";
/** Administer the company: people, settings, playbook, policies, imports, approvals. Admins only, still re-checked in D1. */
export const ADMIN = "stockroom:admin";

export type StockroomScope = typeof READ | typeof WRITE | typeof ADMIN;

/** The scopes this server's tools use, in the order the consent page lists them. */
export const STOCKROOM_SCOPES: readonly StockroomScope[] = [READ, WRITE, ADMIN];

/** What each scope lets the app do, in the words the consent page shows. */
export const SCOPE_DESCRIPTIONS: Record<StockroomScope, string> = {
  [READ]: "Read your company's orders, sales figures, policies, settings and recent events",
  [WRITE]: "Create orders and drafts, start and cancel sales reports, and subscribe to events",
  [ADMIN]: "If you are an admin: manage members, settings, the playbook, policy documents, bulk imports and report approvals",
};

/**
 * The scope every tool needs. Every tool the server registers MUST be in this
 * table: src/security/guard.ts refuses to register a tool that isn't, so a new
 * tool can't ship without someone deciding what it needs.
 */
export const TOOL_SCOPES: Readonly<Record<string, StockroomScope>> = {
  // Read-only tools.
  who_am_i: READ,
  list_my_companies: READ,
  list_company_members: READ, // admin-only by role too (checked in D1)
  get_company_settings: READ,
  describe_schema: READ,
  answer_business_question: READ,
  compare_designs: READ,
  list_orders: READ,
  get_order: READ,
  get_sales_summary: READ,
  search_sales_policy: READ,
  find_products: READ,
  open_order_form: READ,
  view_draft: READ,
  get_import_status: READ,
  get_report_status: READ,
  list_recent_events: READ,
  read_skill: READ,
  show_dashboard: READ, // step 19: its order_form panel also needs stockroom:write, checked per panel
  get_my_plan: READ, // step 20: the upgrade links in it are for admins only (checked in D1)

  // Ordinary changes any member may make.
  create_order: WRITE,
  add_to_draft: WRITE,
  clear_draft: WRITE,
  submit_draft: WRITE,
  start_sales_report: WRITE,
  cancel_sales_report: WRITE,
  generate_sales_report: WRITE,

  // Company administration: the admin scope AND the admin role.
  add_policy_document: ADMIN,
  bulk_import_orders: ADMIN,
  approve_report: ADMIN,
  update_company_settings: ADMIN,
  update_company_playbook: ADMIN,
  invite_member: ADMIN,
  remove_member: ADMIN,
  upgrade_plan: ADMIN, // step 20: the server re-checks the role again before it creates anything at Stripe
};

/**
 * The scope each non-tool MCP method needs. tools/call, resources/read and
 * prompts/get are checked by the SDK's scope challenge (an HTTP 403 before
 * the handler runs); these extension methods are registered with
 * setRequestHandler, which has no scope hook, so their handlers call
 * requireScope() themselves.
 */
export const METHOD_SCOPES: Readonly<Record<string, StockroomScope>> = {
  "events/list": READ,
  "events/poll": READ,
  "events/stream": READ,
  "events/subscribe": WRITE,
  "events/unsubscribe": WRITE,
  "tasks/get": READ,
  "tasks/update": WRITE,
  "tasks/cancel": WRITE,
  "skills/list": READ,
  "skills/get": READ,
};

/** The JSON-RPC error code for a token missing a scope (this server's own range, beside -32024/-32025). */
export const INSUFFICIENT_SCOPE = -32026;

/** The scopes the request's verified token carries (protectMcp put them in authInfo). */
export function grantedScopes(ctx: Pick<ServerContext, "http">): string[] {
  return ctx.http?.authInfo?.scopes ?? [];
}

/** The refusal text for a token without the scope: what is missing and how to get it. */
export function insufficientScopeMessage(what: string, scope: string): string {
  return (
    `403 Forbidden (insufficient_scope): ${what} needs the OAuth scope "${scope}", and the access token this app holds ` +
    "wasn't granted it. Nothing was done. Disconnect this server in the app and connect again, allowing that access on the consent page."
  );
}

/**
 * Refuse a non-tool method whose token lacks its scope. Throws a JSON-RPC
 * error the client shows as-is; a method missing from METHOD_SCOPES is refused
 * too (fail closed), so a new method can't skip the check by accident.
 */
export function requireScope(ctx: Pick<ServerContext, "http">, method: string): void {
  const scope = METHOD_SCOPES[method];
  if (scope === undefined) {
    throw new ProtocolError(ProtocolErrorCode.InternalError, `${method} has no scope in METHOD_SCOPES, so it is refused.`);
  }
  // Requests without auth never reach the server (protectMcp answers 401 first);
  // treat a missing authInfo as no scopes at all.
  if (!grantedScopes(ctx).includes(scope)) {
    log.warn({ event: "insufficient_scope", method, needed: scope });
    throw new ProtocolError(INSUFFICIENT_SCOPE, insufficientScopeMessage(method, scope), { error: "insufficient_scope", scope });
  }
}
