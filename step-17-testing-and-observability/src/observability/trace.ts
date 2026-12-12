import * as workers from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { scrubText } from "./log";

// Step 17: custom spans (Workers tracing), so one tool call can be followed
// through the database, the queues and the Workflow in one trace.
//
//   /mcp request (root span, Cloudflare's)          stockroom.org_id, user_id, request_id
//    └─ execute_tool list_orders  (src/security/guard.ts)
//        ├─ db.transaction        (src/db/client.ts)
//        │   ├─ db.connect        time spent waiting for a connection
//        │   └─ db.query × n      operation and row count, never SQL values
//        ├─ queue.send …          (imports, events)
//        └─ workflow.create …     (reports)
//
// Background work runs in its own invocation, so it has its own trace. The
// tenant envelope carries the trace context of the span that started the work
// (envelopeFor in src/tenant/keys.ts), and the consumer or the Workflow adds a
// LINK to it (linkToOrigin), so the dashboard can jump from the queue message
// to the tool call that sent it.
//
// Every span carries the company, user and request IDs (tenantAttributes), so
// a trace can be found from an audit line and the other way round. Spans never
// carry arguments, results, SQL parameters, names or emails: span attributes
// are exported and kept like logs, under the same rules (src/observability/log.ts).
//
// Tracing is a no-op when the Worker isn't traced (tests, `cf dev`, or a
// request that wasn't sampled): every function here still runs the work, and
// nothing here can make a tool call fail.

export type SpanAttributes = Record<string, string | number | boolean | undefined>;
type Span = ReturnType<Tracing["startSpan"]>;

/** The custom spans API, or undefined where the runtime doesn't offer it. A namespace import never fails to link. */
function api(): typeof workers.tracing | undefined {
  const tracing = (workers as { tracing?: typeof workers.tracing }).tracing;
  return tracing && typeof tracing.enterSpan === "function" ? tracing : undefined;
}

/** Trace context as it travels in a tenant envelope: W3C IDs, lower-case hex. */
export type TraceContext = { traceId: string; spanId: string };
export const TRACE_ID = /^[0-9a-f]{32}$/;
export const SPAN_ID = /^[0-9a-f]{16}$/;
const ZERO_TRACE = /^0+$/;

/** The IDs that say which company, user and request a span belongs to. */
export function tenantAttributes(tenant: Partial<Pick<TenantContext, "orgId" | "userId" | "requestId" | "tier" | "clientId">>): SpanAttributes {
  return {
    "stockroom.org_id": tenant.orgId,
    "stockroom.user_id": tenant.userId,
    "stockroom.request_id": tenant.requestId,
    "stockroom.tier": tenant.tier,
    // An app's client ID is a URL or an opaque ID: which app, never who.
    "stockroom.client_id": tenant.clientId,
  };
}

/** A safe description of an error for a span: its kind and code, never a database message that could quote a row. */
export function spanException(error: unknown): { name: string; code?: string; message?: string } {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)) {
    return { name: "PostgresError", code: error.code };
  }
  if (error instanceof Error) return { name: error.name, message: scrubText(error.message).slice(0, 200) };
  return { name: "Error", message: scrubText(String(error)).slice(0, 200) };
}

/**
 * Run `work` in a child span of whatever span is active. The span ends when
 * `work` returns or its promise settles; an exception is recorded on the span
 * (kind and code only) and then rethrown unchanged.
 */
export function inSpan<T>(name: string, attributes: SpanAttributes, work: (span: Span | undefined) => Promise<T>): Promise<T> {
  const tracing = api();
  if (!tracing) return work(undefined);
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await work(span);
    } catch (error) {
      span.recordException(spanException(error));
      span.setStatus({ code: "error" });
      throw error;
    }
  });
}

/**
 * Record an error that was CAUGHT and turned into a result (withToolErrors),
 * on the active span, so the trace still shows the call failed and why.
 */
export function recordCaughtError(error: unknown, attributes: SpanAttributes = {}): void {
  try {
    const span = api()?.getActiveSpan();
    if (!span) return;
    span.recordException(spanException(error));
    span.setAttributes(attributes);
    span.setStatus({ code: "error" });
  } catch {
    // Best effort.
  }
}

/** Add attributes to the active span (the request's root span when no custom span is open). */
export function annotateActiveSpan(attributes: SpanAttributes): void {
  try {
    api()?.getActiveSpan()?.setAttributes(attributes);
  } catch {
    // Annotation is best effort: it must never break a request.
  }
}

/** The active span's trace context, for a tenant envelope; undefined when this invocation isn't traced. */
export function currentTraceContext(): TraceContext | undefined {
  try {
    const context = api()?.getActiveSpan()?.spanContext();
    if (!context || !TRACE_ID.test(context.traceId) || !SPAN_ID.test(context.spanId) || ZERO_TRACE.test(context.traceId)) return undefined;
    return { traceId: context.traceId, spanId: context.spanId };
  } catch {
    return undefined;
  }
}

/**
 * Link the active span (or `span`) to the span that started this background
 * work, so the background trace and the tool call's trace point at each other.
 */
export function linkToOrigin(origin: TraceContext | undefined, reason: string, span?: Span): void {
  if (!origin) return;
  try {
    const target = span ?? api()?.getActiveSpan();
    if (!target || typeof target.addLink !== "function") return;
    target.addLink({ context: { traceId: origin.traceId, spanId: origin.spanId, traceFlags: 1 }, attributes: { "stockroom.link": reason } });
  } catch {
    // Best effort, like annotateActiveSpan.
  }
}
