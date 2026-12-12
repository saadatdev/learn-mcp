import { env } from "cloudflare:workers";
import type { z } from "zod";
import type { TenantContext } from "./context";
import { tenantKey } from "./keys";

// A per-company read cache in Workers KV (book lesson 18.12). This is the only
// module that touches the CACHE binding, and every key it uses is built by
// tenantKey() from the VERIFIED tenant context: org:<orgId>:<part>. So one
// company's cached answer can never be served to another, whatever a tool
// asks for.
//
// KV is a cache here, never the source of truth: Neon is. An entry may be up
// to a minute stale in other locations after a write, so a write clears the
// entry right after it commits, and entries also expire on their own.

/** How long an entry lives without a write clearing it, in seconds (KV's minimum is 60). */
export const CACHE_TTL_SECONDS = 300;

/**
 * Read `part` for the caller's company from KV, or load it, store it and return it.
 * What comes back from KV is checked with `schema`; an entry that doesn't
 * match (an older shape, a corrupted value) is ignored and reloaded, not trusted.
 */
export async function readThrough<T>(
  tenant: Pick<TenantContext, "orgId">,
  part: string,
  schema: z.ZodType<T>,
  load: () => Promise<T>,
): Promise<{ value: T; cached: boolean }> {
  const key = tenantKey(tenant, part);
  const stored = await env.CACHE.get(key, "json");
  const parsed = schema.safeParse(stored);
  if (stored !== null && parsed.success) return { value: parsed.data, cached: true };

  const value = await load();
  await env.CACHE.put(key, JSON.stringify(value), { expirationTtl: CACHE_TTL_SECONDS });
  return { value, cached: false };
}

/** Clear `part` for the caller's company, after the source of truth changed. */
export async function forget(tenant: Pick<TenantContext, "orgId">, part: string): Promise<void> {
  await env.CACHE.delete(tenantKey(tenant, part));
}
