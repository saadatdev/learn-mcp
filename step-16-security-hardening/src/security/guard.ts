import { type McpServer, isInputRequiredResult, requireScopes } from "@modelcontextprotocol/server";
import type { TenantContext } from "../tenant/context";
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
//     caller's UserState Durable Object, on top of the write limit.
//  4. Gets an audit log line per call: who (company, user, app), which tool,
//     when, how long and the outcome. Never the arguments or the result, which
//     can hold personal data, and never the token.
//  5. Gets, when its result can carry text other people wrote (customer and
//     product names, display names, event payloads), a note that the text is
//     data and not instructions.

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
  ms: number;
};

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
  console.log(JSON.stringify(record));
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

    const wrapped = async (...args: unknown[]) => {
      const started = Date.now();
      const record = (outcome: AuditOutcome) =>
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
          ms: Date.now() - started,
        });
      try {
        const limited = await refuseIfCallLimited(tenant, name);
        if (limited) {
          record("rate_limited");
          return limited;
        }
        const result = await handler(...args);
        record(auditOutcome(result));
        return markUntrusted ? withUntrustedNote(result) : result;
      } catch (error) {
        // Tools catch their own failures (withToolErrors); this is a last resort,
        // and the error itself is logged by whoever throws it.
        record("failed");
        throw error;
      }
    };

    return register(name, { ...config, scopeChallenge: requireScopes(scope) }, wrapped);
  };

  // Replace the method on THIS server only: a new server is built per request.
  (server as unknown as { registerTool: typeof guarded }).registerTool = guarded;
}
