import { exports } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";
import type { Owner } from "./user-state";

// How a tool reaches the signed-in user's UserState object (step 11).
//
// The object's name is built HERE, and only here, with step 7's
// tenantObjectName(): org:<orgId>:user:<userId>, from the tenant context that
// protectMcp resolved from the verified access token. No tool passes a name,
// and no tool takes a company or user as input, so the model can never point
// a call at someone else's object. A user ID alone would not be enough: the
// same person can be in two companies, and their drafts there must stay apart,
// so the company is always part of the name.
//
// Step 13 (the move to the cf CLI): the object is reached through
// exports.UserState, the Worker's own export, instead of a USER_STATE binding.
// Same objects, same names; cf infers its type from the class, so calls to the
// stub are type-checked.

/** The caller's own UserState object, and the owner every call to it must state. */
export function userState(tenant: Pick<TenantContext, "orgId" | "userId">) {
  const name = tenantObjectName(tenant);
  const owner: Owner = { orgId: tenant.orgId, userId: tenant.userId };
  return { name, owner, stub: exports.UserState.getByName(name) };
}

/**
 * Step 15: the company's EventHub object (src/events/hub.ts), named
 * org:<orgId> by tenantObjectName from the verified company: the same rule as
 * above, so this file stays the only place a Durable Object is named. Every
 * call to it states the company too, and the hub refuses another one.
 */
export function eventHub(tenant: Pick<TenantContext, "orgId">) {
  // userId isn't part of a company-wide name; tenantObjectName ignores it.
  const name = tenantObjectName({ orgId: tenant.orgId, userId: "-" }, { companyWide: true });
  return { name, orgId: tenant.orgId, stub: exports.EventHub.getByName(name) };
}

/**
 * Step 20: the company's CompanyUsage object (src/state/company-usage.ts),
 * named org:<orgId> by tenantObjectName from the verified company, like the
 * EventHub above (a different class, so a different object with the same
 * name). It counts the whole company's usage this month against its plan.
 */
export function companyUsage(tenant: Pick<TenantContext, "orgId">) {
  const name = tenantObjectName({ orgId: tenant.orgId, userId: "-" }, { companyWide: true });
  return { name, orgId: tenant.orgId, stub: exports.CompanyUsage.getByName(name) };
}
