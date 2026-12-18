import { companyName } from "../auth/directory";
import { type TenantContext, currentRole } from "../tenant/context";
import { type ToolError, toolError } from "./errors";
import { log } from "../observability/log";

// The director check shared by every director-only answer (budget_check, the
// budget tables in explore_data, the open questions in todays_brief).
//
// In Better Auth's organization plugin a nonprofit's director is an "owner"
// or "admin" member and staff are "member"s (src/tenant/context.ts maps both
// to the Role type). The tenant context already carries the role read from D1
// at the start of this request; it is re-read here anyway, right before the
// budget is read, so a director who was demoted a moment ago can't still see
// it. Tools are listed for everyone: hiding a tool would not be a control.

/** "director" or "staff": the client's words for the two roles. */
export function roleLabel(role: TenantContext["role"]): "director" | "staff" {
  return role === "admin" ? "director" : "staff";
}

/** The refusal a staff member (or a removed user) gets: what, why and what to do instead. */
export function directorOnlyMessage(company: string, what: string): string {
  return (
    `403 Forbidden: only directors of ${company} can see ${what}, and this account is a staff account there. ` +
    "Nothing was shown. Tell the user to ask their director, or use the tools staff can use (todays_brief, grant_deadlines, program_numbers)."
  );
}

/** True if the caller is a director of the company right now (re-read from D1). */
export async function isDirectorNow(tenant: TenantContext): Promise<boolean> {
  if (tenant.role !== "admin") return false;
  return (await currentRole(tenant.orgId, tenant.userId)) === "admin";
}

/** null if the caller is a director right now; otherwise the refusal to return. `what` finishes "only directors can see ...". */
export async function refuseUnlessDirector(tenant: TenantContext, tool: string, what: string): Promise<ToolError | null> {
  if (await isDirectorNow(tenant)) return null;
  log.warn({ event: "forbidden", tool, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId });
  return toolError(directorOnlyMessage((await companyName(tenant.orgId)) ?? "this nonprofit", what), "forbidden");
}
