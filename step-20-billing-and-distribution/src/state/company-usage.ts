import { DurableObject } from "cloudflare:workers";
import { TENANT_ID } from "../tenant/context";

// Step 20: CompanyUsage, one Durable Object per company, named org:<orgId> by
// src/state/user-state-client.ts (companyUsage) from the VERIFIED company. It
// counts the company's usage this calendar month (UTC), per meter:
//
//   calls          every tool call, reads included (src/billing/meter.ts, from guard.ts)
//   report_months  months covered by the sales reports started this month
//
// Why a Durable Object and not KV or a Neon count: one object per company is
// one strongly consistent counter, wherever the request lands. consume() makes
// only synchronous storage calls, so it runs start to finish before any other
// call to this object begins: "read, check, add" can't be raced, and twenty
// calls at once can't pass the limit (README prompt 5). KV could be a minute
// stale, and counting rows in Neon on every call races without a lock.
//
// Why per company and not per user: the plan is the company's, so all its
// members share one allowance, and one company's usage never counts against
// another's (a different object). Every call states the company too, and the
// object refuses another one, as EventHub does.
//
// Only the current and the previous month are kept; older months are dropped.

export const METERS = ["calls", "report_months"] as const;
export type Meter = (typeof METERS)[number];

/** "YYYY-MM", the month a call counts in (UTC). */
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export type NotYours = { ok: false };
const NOT_YOURS: NotYours = { ok: false };

export type Consumed = { ok: true; allowed: boolean; used: number; limit: number; remaining: number };
export type Usage = { ok: true; month: string; calls: number; reportMonths: number };

const ORG = "org";
const key = (month: string, meter: Meter) => `usage:${month}:${meter}`;

export class CompanyUsage extends DurableObject<Env> {
  /** The first call names the company; every later call must name the same one. */
  private isCompany(orgId: string): boolean {
    if (!TENANT_ID.test(orgId)) return false;
    const kv = this.ctx.storage.kv;
    const stored = kv.get<string>(ORG);
    if (stored === undefined) {
      kv.put(ORG, orgId);
      return true;
    }
    return stored === orgId;
  }

  /** Drop every month except `month` and the one before it. */
  private prune(month: string): void {
    const [y, m] = month.split("-").map(Number) as [number, number];
    const previous = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
    for (const [k] of this.ctx.storage.kv.list({ prefix: "usage:" })) {
      const keyMonth = k.split(":")[1];
      if (keyMonth !== month && keyMonth !== previous) this.ctx.storage.kv.delete(k);
    }
  }

  /**
   * Count `amount` against `meter` this month, only if it fits in `limit`.
   * All or nothing: a call that would go past the limit adds nothing.
   */
  consume(orgId: string, month: string, meter: Meter, amount: number, limit: number): Consumed | NotYours {
    if (!this.isCompany(orgId) || !MONTH.test(month) || !METERS.includes(meter)) return NOT_YOURS;
    if (!Number.isInteger(amount) || amount < 1 || !Number.isInteger(limit) || limit < 0) return NOT_YOURS;
    const kv = this.ctx.storage.kv;
    const used = kv.get<number>(key(month, meter)) ?? 0;
    if (used + amount > limit) return { ok: true, allowed: false, used, limit, remaining: Math.max(0, limit - used) };
    if (used === 0) this.prune(month);
    kv.put(key(month, meter), used + amount);
    return { ok: true, allowed: true, used: used + amount, limit, remaining: limit - used - amount };
  }

  /** Give back what consume() took for work that then didn't start (never below zero). */
  refund(orgId: string, month: string, meter: Meter, amount: number): { ok: true } | NotYours {
    if (!this.isCompany(orgId) || !MONTH.test(month) || !METERS.includes(meter) || !Number.isInteger(amount) || amount < 1) return NOT_YOURS;
    const kv = this.ctx.storage.kv;
    kv.put(key(month, meter), Math.max(0, (kv.get<number>(key(month, meter)) ?? 0) - amount));
    return { ok: true };
  }

  /** This month's counts, changing nothing. */
  usage(orgId: string, month: string): Usage | NotYours {
    if (!this.isCompany(orgId) || !MONTH.test(month)) return NOT_YOURS;
    const kv = this.ctx.storage.kv;
    return { ok: true, month, calls: kv.get<number>(key(month, "calls")) ?? 0, reportMonths: kv.get<number>(key(month, "report_months")) ?? 0 };
  }
}
