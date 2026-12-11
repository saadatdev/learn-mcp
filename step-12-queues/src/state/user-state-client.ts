import { env } from "cloudflare:workers";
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

/** The caller's own UserState object, and the owner every call to it must state. */
export function userState(tenant: Pick<TenantContext, "orgId" | "userId">) {
  const name = tenantObjectName(tenant);
  const owner: Owner = { orgId: tenant.orgId, userId: tenant.userId };
  return { name, owner, stub: env.USER_STATE.getByName(name) };
}
