import { type McpServer, isInputRequiredResult, requireScopes } from "@modelcontextprotocol/server";
import { refuseIfOverPlan } from "../billing/meter";
import { log } from "../observability/log";
import { recordMetric } from "../observability/metrics";
import { currentTraceContext, inSpan, tenantAttributes } from "../observability/trace";
import type { TenantContext } from "../tenant/context";
import { errorTypeOf } from "../tools/errors";
import { refuseIfCallLimited } from "../tools/rate-limit";
import { TOOL_SCOPES } from "./scopes";
import { UNTRUSTED_TEXT_NOTE, UNTRUSTED_TEXT_TOOLS } from "./untrusted";

// Step 16: the checks every tool gets, in ONE place, so no tool can forget
// one and a new tool can't ship without them.
//
// guardTools() wraps this request's server.registerTool (registerAppTool goes
// through it too), so every registration, before it reaches the SDK:
//
//  1. Must have a scope in TOOL_SCOPES, or registration throws (fail closed).
//     The SDK's requireScopes() becomes the tool's scopeChallenge: a token
//     without the scope gets HTTP 403 with WWW-Authenticate:
//     Bearer error="insufficient_scope", scope="...", before the tool runs.
//  2. Must, if it is marked destructive, be one of CONFIRMED_TOOLS, which call
//     confirmDestructive() before they change anything.
//  3. Gets a per-user limit on ALL tool calls (reads included), counted in the
//     caller's UserState Durable Object, on top of the write limit. Step 20
//     adds the company's monthly plan allowance, counted in its CompanyUsage
//     Durable Object (src/billing/meter.ts).
//  4. Gets an audit log line per call: who (company, user, app), which tool,
//     when, how long and the outcome. Never the arguments or the result, which
//     can hold personal data, and never the token.
//  5. Gets, when its result can carry text other people wrote (customer and
//     product names, display names, event payloads), a note that the text is
//     data and not instructions.
//
// Step 17 makes the audit line the tool-call log too (one line per call, so
// there is one record to search, not two that can disagree): it adds the
// errorType and the trace ID. Each call also runs in its own span,
// "execute_tool <name>" (OpenTelemetry's GenAI naming), with the tenant IDs,
// outcome and error type as attributes, and writes one metrics data point
// (src/observability/metrics.ts).
//
// What the guard can't see: a call refused BEFORE the handler runs, by the
// SDK (arguments that fail the input schema, an unknown tool) or by the scope
// challenge (HTTP 403). Those write no audit line; the request's root span
// and Cloudflare's invocation log still record the request.

/**
 * Destructive tools that ask the user to confirm (src/security/confirm.ts).
 * A tool annotated destructiveHint: true that isn't listed here can't be
 * registered, so "destructive" and "confirmed" can't drift apart.
 */
export const CONFIRMED_TOOLS: ReadonlySet<string> = new Set([
  "remove_member",
  "clear_draft",
  "cancel_sales_report",
  "add_policy_document",
  "update_company_settings",
  "update_company_playbook",
]);

/** The outcome an audit line records: a category, never the content. */
export type AuditOutcome = "ok" | "error" | "rate_limited" | "confirmation_needed" | "input_required" | "task_created" | "failed";

/**
 * Step 17: what kind of failure an outcome was (null when the call worked).
 * "refused", "forbidden" and "internal" are marked on the tool's result
 * (src/tools/errors.ts); "rate_limited" and "confirmation_needed" come from
 * the result's _meta; "exception" means the handler threw past withToolErrors.
 */
export type AuditErrorType = "refused" | "forbidden" | "internal" | "rate_limited" | "confirmation_needed" | "exception" | null;

/** One audit record. Every field is an ID, a name or a number: no arguments, no results, no secrets. */
export type AuditRecord = {
  event: "audit";
  at: string;
  tool: string;
  scope: string;
  orgId: string;
  userId: string;
  clientId: string;
  requestId: string;
  outcome: AuditOutcome;
  /** Step 17: the kind of failure, or null. */
  errorType: AuditErrorType;
  ms: number;
  /** Step 17: the trace this call belongs to, or null when the request isn't traced (tests, cf dev, not sampled). */
  traceId: string | null;
};

/** The errorType for an outcome and the result that produced it. */
export function auditErrorType(outcome: AuditOutcome, result: unknown): AuditErrorType {
  switch (outcome) {
    case "ok":
    case "input_required":
    case "task_created":
      return null;
    case "rate_limited":
      return "rate_limited";
    case "confirmation_needed":
      return "confirmation_needed";
    case "failed":
      return "exception";
    case "error":
      return errorTypeOf(result) ?? "refused";
  }
}

/** What happened, read from a tool's result without looking at its data. */
export function auditOutcome(result: unknown): AuditOutcome {
  if (isInputRequiredResult(result)) return "input_required";
  if (typeof result !== "object" || result === null) return "ok";
  const r = result as { isError?: boolean; task?: unknown; _meta?: Record<string, unknown> };
  if (r._meta?.["stockroom/confirmation"] !== undefined) return "confirmation_needed";
  if (r._meta?.["stockroom/rateLimited"] !== undefined) return "rate_limited";
  if (r.isError === true) return "error";
  if (r.task !== undefined) return "task_created";
  return "ok";
}

/** Write one audit line to the Worker's logs (Workers Logs / OpenTelemetry export). */
export function audit(record: AuditRecord): void {
  log.info(record);
}

type Content = { type: string; text?: string };

/** Add the untrusted-data note to a successful result that has text content. */
function withUntrustedNote(result: unknown): unknown {
  if (typeof result !== "object" || result === null || isInputRequiredResult(result)) return result;
  const r = result as { isError?: boolean; content?: Content[]; _meta?: Record<string, unknown> };
  if (r.isError === true || !Array.isArray(r.content) || r.content.length === 0) return result;
  return {
    ...r,
    content: [...r.content, { type: "text", text: UNTRUSTED_TEXT_NOTE }],
    _meta: { ...r._meta, "stockroom/untrustedText": true },
  };
}

/** Install the guards on this request's server. Call it before any tool is registered. */
export function guardTools(server: McpServer, tenant: TenantContext): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => ReturnType<McpServer["registerTool"]>;

  const guarded = (name: string, config: Record<string, unknown>, handler: (...args: unknown[]) => unknown) => {
    const scope = TOOL_SCOPES[name];
    if (scope === undefined) {
      throw new Error(`Tool ${name} has no scope in TOOL_SCOPES (src/security/scopes.ts), so it can't be registered.`);
    }
    const annotations = config.annotations as { destructiveHint?: boolean } | undefined;
    if (annotations?.destructiveHint === true && !CONFIRMED_TOOLS.has(name)) {
      throw new Error(`Tool ${name} is destructive but isn't in CONFIRMED_TOOLS (src/security/guard.ts), so it can't be registered.`);
    }
    const markUntrusted = UNTRUSTED_TEXT_TOOLS.has(name);

    const wrapped = (...args: unknown[]) =>
      inSpan(
        `execute_tool ${name}`,
        { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "stockroom.scope": scope, ...tenantAttributes(tenant) },
        async (span) => {
          const started = Date.now();
          const record = (outcome: AuditOutcome, result?: unknown) => {
            const ms = Date.now() - started;
            const errorType = auditErrorType(outcome, result);
            span?.setAttributes({ "stockroom.outcome": outcome, "error.type": errorType ?? undefined });
            // A confirmation request is the tool working as designed, not a failure.
            if (errorType !== null && errorType !== "confirmation_needed") span?.setStatus({ code: "error" });
            audit({
              event: "audit",
              at: new Date(started).toISOString(),
              tool: name,
              scope,
              orgId: tenant.orgId,
              userId: tenant.userId,
              clientId: tenant.clientId,
              requestId: tenant.requestId,
              outcome,
              errorType,
              ms,
              traceId: currentTraceContext()?.traceId ?? null,
            });
            recordMetric({ kind: "tool", name, outcome, errorType, tier: tenant.tier, ms, orgId: tenant.orgId });
          };
          try {
            const limited = await refuseIfCallLimited(tenant, name);
            if (limited) {
              record("rate_limited", limited);
              return limited;
            }
            // Step 20: the company's monthly plan allowance (src/billing/meter.ts), counted
            // once per call in its CompanyUsage object. get_my_plan and upgrade_plan are
            // exempt, so a company over its limit can still see its plan and upgrade.
            const overPlan = await refuseIfOverPlan(tenant, name);
            if (overPlan) {
              record("rate_limited", overPlan);
              return overPlan;
            }
            const result = await handler(...args);
            record(auditOutcome(result), result);
            return markUntrusted ? withUntrustedNote(result) : result;
          } catch (error) {
            // Tools catch their own failures (withToolErrors); this is a last resort,
            // and the error itself is logged by whoever throws it (inSpan also records it on the span).
            record("failed");
            throw error;
          }
        },
      );

    return register(name, { ...config, scopeChallenge: requireScopes(scope) }, wrapped);
  };

  // Replace the method on THIS server only: a new server is built per request.
  (server as unknown as { registerTool: typeof guarded }).registerTool = guarded;
}
