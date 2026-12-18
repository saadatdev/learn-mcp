import { ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { log } from "../observability/log";

// Step 16: OAuth scopes, the token's half of least privilege.
//
// Two independent questions are asked on every call, and both must say yes:
//
//   1. Did the person let THIS APP do this kind of thing? (the token's scopes)
//      They chose that on the consent page when they connected the app, and
//      it is fixed for the token's life. Checked here, before the tool runs.
//   2. May THIS PERSON do it in this company right now? (their role in D1)
//      Re-read on every request (src/tenant/context.ts) and again right before
//      every director-only answer (refuseUnlessDirector). Scopes never
//      replace this check: a demoted director's old token can't still
//      read the budget.
//
// So a scope is a ceiling the user put on the app, and the role is a ceiling
// the company put on the user.

/** Read the nonprofit's program, grant and budget numbers, funder guidelines, prompts and skills. */
export const READ = "missionhours:read";
/** Log a question the data couldn't answer (note_unanswered), the one write in v1. */
export const WRITE = "missionhours:write";

export type MissionHoursScope = typeof READ | typeof WRITE;

/** The scopes this server's tools use, in the order the consent page lists them. */
export const MISSION_HOURS_SCOPES: readonly MissionHoursScope[] = [READ, WRITE];

/** What each scope lets the app do, in the words the consent page shows. */
export const SCOPE_DESCRIPTIONS: Record<MissionHoursScope, string> = {
  [READ]: "Read your nonprofit's program numbers, classes, grants, funders and (directors only) budget, as totals: never a child's details",
  [WRITE]: "Log questions the data couldn't answer, for your director to review",
};

/**
 * The scope every tool needs. Every tool the server registers MUST be in this
 * table: src/security/guard.ts refuses to register a tool that isn't, so a new
 * tool can't ship without someone deciding what it needs.
 *
 * Mission Hours v1 has no admin scope: nothing a director can do needs more
 * than reading. The director-only parts (budget_check, the budget tables in
 * explore_data, the open-questions list in todays_brief) are checked by ROLE,
 * re-read from D1, not by scope: a scope is what the person let the app do,
 * the role is what the nonprofit lets the person see.
 */
export const TOOL_SCOPES: Readonly<Record<string, MissionHoursScope>> = {
  who_am_i: READ,
  todays_brief: READ,
  program_numbers: READ,
  class_status: READ,
  term_numbers: READ,
  demographics: READ,
  grant_deadlines: READ,
  grant_money: READ,
  funder_history: READ,
  budget_check: READ, // directors only, by role
  explore_data: READ, // budget tables: directors only, by role
  read_skill: READ,
  note_unanswered: WRITE,
};

/**
 * The scope each non-tool MCP method needs. tools/call, resources/read and
 * prompts/get are checked by the SDK's scope challenge (an HTTP 403 before
 * the handler runs); the skills extension methods are registered with
 * setRequestHandler, which has no scope hook, so their handlers call
 * requireScope() themselves.
 */
export const METHOD_SCOPES: Readonly<Record<string, MissionHoursScope>> = {
  "skills/list": READ,
  "skills/get": READ,
};

/** The JSON-RPC error code for a token missing a scope (this server's own range, beside -32024/-32025). */
export const INSUFFICIENT_SCOPE = -32026;

/** The scopes the request's verified token carries (protectMcp put them in authInfo). */
export function grantedScopes(ctx: Pick<ServerContext, "http">): string[] {
  return ctx.http?.authInfo?.scopes ?? [];
}

/** The refusal text for a token without the scope: what is missing and how to get it. */
export function insufficientScopeMessage(what: string, scope: string): string {
  return (
    `403 Forbidden (insufficient_scope): ${what} needs the OAuth scope "${scope}", and the access token this app holds ` +
    "wasn't granted it. Nothing was done. Disconnect this server in the app and connect again, allowing that access on the consent page."
  );
}

/**
 * Refuse a non-tool method whose token lacks its scope. Throws a JSON-RPC
 * error the client shows as-is; a method missing from METHOD_SCOPES is refused
 * too (fail closed), so a new method can't skip the check by accident.
 */
export function requireScope(ctx: Pick<ServerContext, "http">, method: string): void {
  const scope = METHOD_SCOPES[method];
  if (scope === undefined) {
    throw new ProtocolError(ProtocolErrorCode.InternalError, `${method} has no scope in METHOD_SCOPES, so it is refused.`);
  }
  // Requests without auth never reach the server (protectMcp answers 401 first);
  // treat a missing authInfo as no scopes at all.
  if (!grantedScopes(ctx).includes(scope)) {
    log.warn({ event: "insufficient_scope", method, needed: scope });
    throw new ProtocolError(INSUFFICIENT_SCOPE, insufficientScopeMessage(method, scope), { error: "insufficient_scope", scope });
  }
}
