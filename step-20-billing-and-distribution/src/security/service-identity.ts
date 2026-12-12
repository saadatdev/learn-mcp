// Step 16: who acts when no person is behind the work.
//
// Most background work acts FOR someone (an import for the admin who started
// it, a delivery for the subscriber) and re-checks that person's membership and
// role right before each consequential step. A few jobs have nobody behind
// them: they run on a timer or after retries ran out. Each runs as a named
// service identity, which:
//
//  - holds no token and no user's rights (it is a name in the logs, so the
//    audit trail says who acted, never "nobody");
//  - may do exactly one narrow thing, listed here, and nothing else.

export const SERVICE = {
  /** UserState alarm: deletes its own object's draft after 24 idle hours. No database access. */
  draftCleanup: "service:draft-cleanup",
  /** EventHub alarm: reads its own company's outbox and enqueues deliveries; each delivery is re-checked by the consumer. */
  eventRelay: "service:event-relay",
  /** Dead-letter consumers: mark the rows or the subscription that ran out of retries as failed. No business writes. */
  deadLetter: "service:dead-letter",
  /** Step 20: the Stripe webhook. Changes one company's plan, found from the Checkout session it recorded; no user behind it. */
  stripeWebhook: "service:stripe-webhook",
} as const;

export type ServiceIdentity = (typeof SERVICE)[keyof typeof SERVICE];
