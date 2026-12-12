import { companyName } from "../auth/directory";
import { type TenantContext, currentRole } from "../tenant/context";
import { type ToolError, toolError } from "./errors";
import { log } from "../observability/log";

// The admin check shared by every admin-only tool that changes something.
//
// The tenant context already carries the role read from D1 at the start of
// this request. A tool that changes something re-reads it right before
// acting anyway (as create_order does), so a demotion that lands mid-request
// counts too. The check runs on every call: tools are listed for everyone,
// and hiding a tool would not be a control.

/** The text a member (or a removed user) gets back: a 403-style refusal that says why and what to do instead. */
export function adminOnlyMessage(company: string, action: string): string {
  return (
    `403 Forbidden: only admins of ${company} can ${action}, and this account is not an admin there. ` +
    "Nothing was changed. Tell the user to ask one of the company's admins."
  );
}

/**
 * null if the caller is an admin of the company right now; otherwise the
 * refusal to return. `action` finishes the sentence "only admins can ...".
 */
export async function refuseUnlessAdmin(tenant: TenantContext, tool: string, action: string): Promise<ToolError | null> {
  const role = tenant.role === "admin" ? await currentRole(tenant.orgId, tenant.userId) : tenant.role;
  if (role === "admin") return null;
  log.warn({ event: "forbidden", tool, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId });
  return toolError(adminOnlyMessage((await companyName(tenant.orgId)) ?? "this company", action), "forbidden");
}
