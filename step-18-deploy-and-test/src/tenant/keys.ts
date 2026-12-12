import { z } from "zod";
import { SPAN_ID, TRACE_ID, type TraceContext, currentTraceContext } from "../observability/trace";
import { TENANT_ID, type TenantContext, resolveTenant } from "./context";

// Names that carry the company (book lesson 18.12). Anything the server stores
// or sends outside Postgres (a KV entry, a Durable Object, a queue message, a
// Workflow run, a task, an event) is named or wrapped with one of these
// helpers, built from the VERIFIED tenant context, never from tool input. Two
// companies can then never share an entry, and a handler that picks up work
// later knows exactly whose it is.

/** One part of a key: letters, digits, dot, dash, underscore. No ":" so parts can't run together. */
const KEY_PART = /^[A-Za-z0-9_.-]{1,128}$/;

function checkId(value: string, what: string): string {
  if (!TENANT_ID.test(value)) throw new Error(`${what} must come from the verified tenant context.`);
  return value;
}

/**
 * A Workers KV key (or cache key, or log field) for one company:
 *   tenantKey(ctx, "settings")             -> "org:<orgId>:settings"
 *   tenantKey(ctx, "user", userId, "draft") -> "org:<orgId>:user:<userId>:draft"
 * The company always comes first, so one company's keys can be listed or
 * deleted by prefix (closing a company) and never collide with another's.
 */
export function tenantKey(tenant: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  checkId(tenant.orgId, "The company in a key");
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company, such as \"settings\".");
  for (const part of parts) {
    if (!KEY_PART.test(part)) {
      throw new Error(`"${part}" can't be part of a key: use 1-128 letters, digits, ".", "-" or "_" (no ":").`);
    }
  }
  return ["org", tenant.orgId, ...parts].join(":");
}

/**
 * The name of a Durable Object (step 11 on): per user in a company by default,
 * or company-wide (rate limits, quotas) with { companyWide: true }.
 *   tenantObjectName(ctx)                        -> "org:<orgId>:user:<userId>"
 *   tenantObjectName(ctx, { companyWide: true }) -> "org:<orgId>"
 */
export function tenantObjectName(tenant: Pick<TenantContext, "orgId" | "userId">, { companyWide = false } = {}): string {
  const org = `org:${checkId(tenant.orgId, "The company in an object name")}`;
  return companyWide ? org : `${org}:user:${checkId(tenant.userId, "The user in an object name")}`;
}

/**
 * Who a piece of background work is for: carried by every queue message,
 * Workflow run, task and event (steps 12 to 15). Deliberately no role and no
 * tier: those can change before the work runs, so the handler looks them up
 * again (tenantFromEnvelope) instead of trusting a copy.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
  /**
   * Step 17: the trace context of the span that started the work, so the
   * consumer or the Workflow can link its own trace back to it
   * (src/observability/trace.ts, linkToOrigin). Grants nothing: it is only
   * ever used to draw that link. Absent when the request wasn't traced.
   */
  trace?: TraceContext;
};

/** Strict: an envelope with extra fields (say, a role) is refused rather than half-trusted. */
export const tenantEnvelopeSchema = z.strictObject({
  orgId: z.string().regex(TENANT_ID),
  userId: z.string().regex(TENANT_ID),
  requestId: z.string().min(1).max(100),
  trace: z.strictObject({ traceId: z.string().regex(TRACE_ID), spanId: z.string().regex(SPAN_ID) }).optional(),
});

/** The envelope for work started by this request, with the current trace context when there is one. */
export function envelopeFor(tenant: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  const trace = currentTraceContext();
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, ...(trace ? { trace } : {}) };
}

/**
 * Re-check an envelope when its work is handled: the user must STILL be a
 * member of the company, and the role is read again now. Returns the current
 * context, or null if the envelope is malformed or the user was removed, in
 * which case the handler stops, records why, and does nothing.
 */
export async function tenantFromEnvelope(envelope: unknown): Promise<TenantContext | null> {
  const parsed = tenantEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) return null;
  // The trace context is for linking spans only; it never becomes part of the tenant.
  const { trace: _trace, ...who } = parsed.data;
  // No app holds a token for background work; say so in the context.
  return resolveTenant({ ...who, clientId: "background" });
}
