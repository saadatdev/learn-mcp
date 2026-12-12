import { DurableObject } from "cloudflare:workers";
import { SERVICE } from "../security/service-identity";
import { MAX_LINES, MAX_QUANTITY } from "../contracts/order-form";
import { tenantObjectName } from "../tenant/keys";
import { log } from "../observability/log";

// UserState (step 11): one Durable Object per signed-in user in a company,
// named org:<orgId>:user:<userId> by src/state/user-state-client.ts from the
// VERIFIED tenant context. It holds small state that must be strongly
// consistent for that one user, and nothing else:
//
//   draft   the order the user is building over several messages (prompt 4)
//   writes  the times of their recent write-tool calls, for the rate limit (prompt 5)
//
// Orders themselves stay in Neon, under row-level security: this is not a
// business database.
//
// Storage is the object's own SQLite database, used through the synchronous
// key-value API (ctx.storage.kv). A method that only makes synchronous
// storage calls runs start to finish before any other call to this object
// begins, so "read, check, write" can't be raced (prompt 5 relies on this).
// Class fields would be lost whenever the object is evicted, so none are used.

/** Who an object belongs to. Every call says who it is for, and the object checks. */
export type Owner = { orgId: string; userId: string };

/** One line of a draft: a product by its exact catalog name, and how many. */
export type DraftLine = { product: string; quantity: number };

export type Draft = {
  /** Fixed for the life of the draft; the order saved from it records it, so a retried submit can't save it twice. */
  draftId: string;
  customerEmail: string | null;
  orderDate: string | null;
  lines: DraftLine[];
  createdAt: number;
  updatedAt: number;
};

const OWNER = "owner";
const DRAFT = "draft";
const WRITES = "writes";
/** Step 15: events/subscribe and events/unsubscribe have their own window, apart from the write tools'. */
const EVENT_SUBSCRIPTIONS = "event-subscriptions";
const CALLS = "calls";

/** Which sliding window a call counts against. */
/** Step 16 adds "calls": every tool call, reads included (src/security/guard.ts). */
export type LimitBucket = "writes" | "event-subscriptions" | "calls";

/** A draft nobody has touched for this long is cleared by the alarm (prompt 6). */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** The longest rate-limit window the settings allow (src/tools/rate-limit.ts): older call times never matter. */
const MAX_WINDOW_MS = 86_400 * 1000;

/** One change to the draft, already checked against the catalog by the tool. */
export type DraftChange = {
  product: string;
  quantity: number;
  /** false: add to the line's quantity. true: set it (0 removes the line). */
  replace: boolean;
  customerEmail?: string;
  orderDate?: string;
};

export type DraftResult = { ok: true; draft: Draft | null };
export type DraftRefusal = { ok: false; reason: "too-many-lines" | "quantity-too-high" | "nothing-to-remove"; message: string };

/** The answer to "may this user make one more write call now?". */
export type WriteAllowance =
  | { ok: true; allowed: true; used: number; remaining: number }
  | { ok: true; allowed: false; used: number; retryAfterMs: number };

/** What every method answers when the object belongs to someone else. Returned, not thrown, so it reads clearly at the caller. */
export type NotYours = { ok: false; reason: "not-yours" };
export const NOT_YOURS: NotYours = { ok: false, reason: "not-yours" };

export class UserState extends DurableObject<Env> {
  /**
   * Refuse a call meant for someone else. The name already comes from the
   * verified IDs, so this "can't happen"; it is a second, independent check
   * that the object a caller reached really is theirs, and a test proves it.
   */
  protected isOwner(owner: Owner): boolean {
    const kv = this.ctx.storage.kv;
    const stored = kv.get<Owner>(OWNER);
    if (!stored) {
      kv.put(OWNER, { orgId: owner.orgId, userId: owner.userId });
      return true;
    }
    return tenantObjectName(stored) === tenantObjectName(owner);
  }

  /** Check (and on first use record) the owner, and return who the object belongs to. */
  claim(owner: Owner): { ok: true; owner: Owner } | NotYours {
    if (!this.isOwner(owner)) return NOT_YOURS;
    return { ok: true, owner: this.ctx.storage.kv.get<Owner>(OWNER)! };
  }

  // ---- The draft order (prompt 4) ----

  getDraft(owner: Owner, now = Date.now()): DraftResult | NotYours {
    if (!this.isOwner(owner)) return NOT_YOURS;
    return { ok: true, draft: this.liveDraft(now) };
  }

  /**
   * The draft, unless it has gone 24 hours untouched. The alarm normally
   * clears it on time; this covers the moments before a late alarm runs, so
   * an expired draft is never shown, extended or submitted.
   */
  protected liveDraft(now: number): Draft | null {
    const kv = this.ctx.storage.kv;
    const draft = kv.get<Draft>(DRAFT) ?? null;
    if (draft && now - draft.updatedAt >= DRAFT_TTL_MS) {
      kv.delete(DRAFT);
      return null;
    }
    return draft;
  }

  /**
   * Add a line, change its quantity or remove it, and optionally set the
   * customer and date. Synchronous storage only, so two changes arriving at
   * once are applied one after the other, never interleaved.
   */
  async addToDraft(owner: Owner, change: DraftChange, now = Date.now()): Promise<DraftResult | DraftRefusal | NotYours> {
    if (!this.isOwner(owner)) return NOT_YOURS;
    const kv = this.ctx.storage.kv;
    const draft: Draft = this.liveDraft(now) ?? {
      draftId: crypto.randomUUID(),
      customerEmail: null,
      orderDate: null,
      lines: [],
      createdAt: now,
      updatedAt: now,
    };
    const lines = draft.lines.map((line) => ({ ...line }));
    const at = lines.findIndex((line) => line.product === change.product);
    const current = at === -1 ? 0 : lines[at]!.quantity;
    const quantity = change.replace ? change.quantity : current + change.quantity;

    if (quantity > MAX_QUANTITY) {
      return { ok: false, reason: "quantity-too-high", message: `That would make ${quantity} of "${change.product}"; a line can have at most ${MAX_QUANTITY}.` };
    }
    if (quantity === 0 && at === -1) {
      return { ok: false, reason: "nothing-to-remove", message: `"${change.product}" isn't in the draft, so there is nothing to remove.` };
    }
    if (at === -1 && lines.length >= MAX_LINES) {
      return { ok: false, reason: "too-many-lines", message: `The draft already has ${MAX_LINES} lines, the most one order can have. Submit it first, or remove a line.` };
    }
    if (quantity === 0) lines.splice(at, 1);
    else if (at === -1) lines.push({ product: change.product, quantity });
    else lines[at] = { product: change.product, quantity };

    const next: Draft = {
      ...draft,
      lines,
      customerEmail: change.customerEmail ?? draft.customerEmail,
      orderDate: change.orderDate ?? draft.orderDate,
      updatedAt: now,
    };
    kv.put(DRAFT, next);
    await this.scheduleCleanup(next);
    return { ok: true, draft: next };
  }

  /** Throw the draft away. Answers whether there was one. */
  async clearDraft(owner: Owner): Promise<{ ok: true; cleared: boolean } | NotYours> {
    if (!this.isOwner(owner)) return NOT_YOURS;
    const cleared = this.ctx.storage.kv.delete(DRAFT);
    if (cleared) await this.ctx.storage.deleteAlarm(); // nothing left to clean up
    return { ok: true, cleared };
  }

  /**
   * Called by submit_draft only AFTER the order is saved in Neon. Clears the
   * draft only if it is still the one that was submitted (same draftId), so a
   * draft started afresh in the meantime is never lost.
   */
  async finishSubmit(owner: Owner, draftId: string): Promise<{ ok: true; cleared: boolean } | NotYours> {
    if (!this.isOwner(owner)) return NOT_YOURS;
    const kv = this.ctx.storage.kv;
    const draft = kv.get<Draft>(DRAFT);
    const cleared = draft?.draftId === draftId ? kv.delete(DRAFT) : false;
    if (cleared) await this.ctx.storage.deleteAlarm();
    return { ok: true, cleared };
  }

  // ---- The write rate limit (prompt 5) ----

  /**
   * Record one write call if the user has made fewer than `limit` in the last
   * `windowMs`, or refuse it and say when the oldest one leaves the window.
   *
   * A sliding window over the times of the allowed calls (at most `limit` of
   * them are ever stored). Refused calls aren't recorded, so hammering the
   * tool doesn't push the retry time further away.
   *
   * Deliberately synchronous, with no await: the read, the check and the
   * write run as one step, so 25 calls arriving at the same instant are
   * answered one after another and exactly `limit` of them get through.
   */
  hitWriteLimit(owner: Owner, limit: number, windowMs: number, now = Date.now(), bucket: LimitBucket = "writes"): WriteAllowance | NotYours {
    if (!this.isOwner(owner)) return NOT_YOURS;
    const kv = this.ctx.storage.kv;
    const key = bucket === "writes" ? WRITES : bucket === "calls" ? CALLS : EVENT_SUBSCRIPTIONS;
    const recent = (kv.get<number[]>(key) ?? []).filter((at) => at > now - windowMs);
    if (recent.length >= limit) {
      kv.put(key, recent);
      return { ok: true, allowed: false, used: recent.length, retryAfterMs: Math.max(1, recent[recent.length - limit]! + windowMs - now) };
    }
    recent.push(now);
    kv.put(key, recent);
    return { ok: true, allowed: true, used: recent.length, remaining: limit - recent.length };
  }

  // ---- Cleaning up an abandoned draft (prompt 6) ----

  /**
   * Every change to the draft moves the alarm to 24 hours after that change.
   * An object has one alarm; setting it again replaces the old time.
   */
  protected async scheduleCleanup(draft: Draft): Promise<void> {
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  /**
   * Runs when the alarm time comes, even if no request has reached the object
   * for a day: Cloudflare starts the object just for this. Safe to run more
   * than once (alarms are retried if they throw).
   *
   *  - a draft untouched for 24 hours is deleted; a draft changed since the
   *    alarm was set gets a new alarm instead;
   *  - rate-limit times older than the longest window are dropped;
   *  - if nothing is left but the owner record, all storage is deleted, so an
   *    idle user's object holds nothing at all. The next request recreates it.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const kv = this.ctx.storage.kv;
    const draft = kv.get<Draft>(DRAFT);
    if (draft && now - draft.updatedAt < DRAFT_TTL_MS) {
      await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
      return;
    }
    if (draft) {
      kv.delete(DRAFT);
      log.info({ event: "draft_expired", actor: SERVICE.draftCleanup, lines: draft.lines.length, idleHours: Math.floor((now - draft.updatedAt) / 3_600_000) });
    }
    const recent = (kv.get<number[]>(WRITES) ?? []).filter((at) => at > now - MAX_WINDOW_MS);
    if (recent.length) kv.put(WRITES, recent);
    else kv.delete(WRITES);
    if (!kv.get(DRAFT) && !kv.get(WRITES)) await this.ctx.storage.deleteAll();
  }

  /** Whose object this is, if anyone has used it yet (tests). */
  whoseIsThis(): Owner | null {
    return this.ctx.storage.kv.get<Owner>(OWNER) ?? null;
  }
}
