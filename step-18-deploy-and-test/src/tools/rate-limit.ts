import { env } from "cloudflare:workers";
import { userState } from "../state/user-state-client";
import type { TenantContext } from "../tenant/context";
import { type ToolError, toolError } from "./errors";
import { log } from "../observability/log";

// The write rate limit (step 11): at most WRITE_LIMIT write-tool calls per
// user per WRITE_WINDOW_SECONDS (20 per 60 seconds, set in cloudflare.config.ts).
//
// The count lives in the caller's own UserState Durable Object
// (org:<orgId>:user:<userId>), so it is one strongly consistent counter per
// user, wherever the request lands: no Worker copy keeps its own count, and
// nothing is kept in memory. Every write tool is wrapped in limitWrites(), so
// the limit is checked first, before any validation, role check or database
// work. Read-only tools are never limited.

const DEFAULT_LIMIT = 20;
const DEFAULT_WINDOW_SECONDS = 60;

/** A whole number in a sensible range, or the default (a typo in a var must never turn the limit off). */
function setting(value: string | undefined, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
}

/** The limit in force: from cloudflare.config.ts env, with safe defaults. */
export function writeLimit(): { limit: number; windowSeconds: number } {
  const vars = env as unknown as Record<string, string | undefined>;
  return {
    limit: setting(vars.WRITE_LIMIT, DEFAULT_LIMIT, 10_000),
    windowSeconds: setting(vars.WRITE_WINDOW_SECONDS, DEFAULT_WINDOW_SECONDS, 86_400),
  };
}

/** The error a limited call gets: what happened, that nothing was done, and exactly when to retry. */
export function rateLimitMessage(tool: string, limit: number, windowSeconds: number, retryAfterMs: number, now = Date.now()): string {
  const seconds = Math.ceil(retryAfterMs / 1000);
  const at = new Date(now + seconds * 1000).toISOString().slice(11, 19);
  return (
    `Rate limit reached: you can make at most ${limit} changes (write-tool calls such as ${tool}) every ${windowSeconds} seconds, ` +
    `and you have made ${limit} in the last ${windowSeconds} seconds. Nothing was done by this call. ` +
    `Try again in ${seconds} second${seconds === 1 ? "" : "s"} (after ${at} UTC); calling sooner gets this same answer. ` +
    "Read-only tools such as view_draft and list_orders still work now. Tell the user, and wait before retrying."
  );
}

/** Count one write call for this user, or return the rate-limit error. */
export async function refuseIfRateLimited(tenant: Pick<TenantContext, "orgId" | "userId">, tool: string): Promise<ToolError | null> {
  const { limit, windowSeconds } = writeLimit();
  const { stub, owner } = userState(tenant);
  const now = Date.now();
  const answer = await stub.hitWriteLimit(owner, limit, windowSeconds * 1000, now);
  if (!answer.ok) return toolError("Your account's state couldn't be opened. Nothing was done. Reconnect this server and try again.");
  if (answer.allowed) return null;
  log.info({ event: "rate_limited", tool, org: tenant.orgId, retryAfterMs: answer.retryAfterMs });
  return { ...toolError(rateLimitMessage(tool, limit, windowSeconds, answer.retryAfterMs, now)), _meta: { "stockroom/rateLimited": { bucket: "writes", retryAfterMs: answer.retryAfterMs } } };
}

// ---- Step 16: a limit on ALL tool calls ----
//
// The write limit leaves reads unlimited, so one user (or one app with their
// token) could still run search, summaries and listings without end, each one
// a database query and maybe an embedding. This counts every tool call, reads
// included, in the same UserState object under its own key: CALL_LIMIT calls
// per CALL_WINDOW_SECONDS (120 per 60 seconds by default). guardTools() in
// src/security/guard.ts checks it before every tool, so no tool can skip it.

const DEFAULT_CALL_LIMIT = 120;

/** The all-calls limit in force: from cloudflare.config.ts env, with safe defaults. */
export function callLimit(): { limit: number; windowSeconds: number } {
  const vars = env as unknown as Record<string, string | undefined>;
  return {
    limit: setting(vars.CALL_LIMIT, DEFAULT_CALL_LIMIT, 1_000_000),
    windowSeconds: setting(vars.CALL_WINDOW_SECONDS, DEFAULT_WINDOW_SECONDS, 86_400),
  };
}

/** The error a call over the all-calls limit gets. */
export function callLimitMessage(tool: string, limit: number, windowSeconds: number, retryAfterMs: number): string {
  const seconds = Math.ceil(retryAfterMs / 1000);
  return (
    `Rate limit reached: you can make at most ${limit} tool calls (of any kind) every ${windowSeconds} seconds, and you have ` +
    `made ${limit}. Nothing was done by this ${tool} call. Try again in ${seconds} second${seconds === 1 ? "" : "s"}; calling ` +
    "sooner gets this same answer. Tell the user, and wait before retrying."
  );
}

/** Count one tool call of any kind for this user, or return the rate-limit error. */
export async function refuseIfCallLimited(tenant: Pick<TenantContext, "orgId" | "userId">, tool: string): Promise<ToolError | null> {
  const { limit, windowSeconds } = callLimit();
  const { stub, owner } = userState(tenant);
  const answer = await stub.hitWriteLimit(owner, limit, windowSeconds * 1000, Date.now(), "calls");
  if (!answer.ok) return toolError("Your account's state couldn't be opened. Nothing was done. Reconnect this server and try again.");
  if (answer.allowed) return null;
  log.info({ event: "rate_limited", bucket: "calls", tool, org: tenant.orgId, retryAfterMs: answer.retryAfterMs });
  return { ...toolError(callLimitMessage(tool, limit, windowSeconds, answer.retryAfterMs)), _meta: { "stockroom/rateLimited": { bucket: "calls", retryAfterMs: answer.retryAfterMs } } };
}

/**
 * Wrap a write tool's handler so every call is counted against the caller's
 * limit before it does anything. Put it inside withToolErrors, so a failure
 * reaching the object still becomes a clean error.
 */
export function limitWrites<Args extends unknown[], Result>(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  tool: string,
  handler: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | ToolError> {
  return async (...args) => (await refuseIfRateLimited(tenant, tool)) ?? handler(...args);
}
