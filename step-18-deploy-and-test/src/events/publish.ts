import { eventHub } from "../state/user-state-client";
import type { TenantContext } from "../tenant/context";
import { loggableError } from "../tools/errors";
import { log } from "../observability/log";

/**
 * Step 15: after an order with events commits, wake the company's EventHub so
 * webhook subscribers hear about it within seconds. It never fails the order:
 * the events are already safe in the outbox, and the hub checks it every
 * minute anyway, so a lost nudge only delays a delivery.
 */
export async function nudgeEventHub(tenant: Pick<TenantContext, "orgId"> & Partial<Pick<TenantContext, "requestId">>): Promise<void> {
  try {
    const hub = eventHub(tenant);
    await hub.stub.nudge(hub.orgId);
  } catch (error) {
    log.error({ event: "event_hub_nudge_failed", org: tenant.orgId, requestId: tenant.requestId, error: loggableError(error) });
  }
}
