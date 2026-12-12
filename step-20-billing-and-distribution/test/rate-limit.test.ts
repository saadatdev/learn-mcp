import { beforeAll, describe, expect, it } from "vitest";
import { userState } from "../src/state/user-state-client";
import { rateLimitMessage, writeLimit } from "../src/tools/rate-limit";
import { type TestCompany, callOk, userWithCompany } from "./companies";
import { callTool, listTools, textOf } from "./mcp";
import { claimsOf } from "./oauth";
import { readAsOwner } from "./owner-db";

// Step 11, prompt 5: at most 20 write-tool calls per user per minute, counted
// in the user's own UserState Durable Object and checked first in every write
// tool. The object answers one call at a time, so even calls that arrive at
// the same instant can't slip past the limit.

const LIMIT = 20;
const WINDOW_MS = 60_000;
const unique = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const freshOwner = () => ({ orgId: `org${unique()}`, userId: `user${unique()}` });

type User = TestCompany & { userId: string };
let user: User;
let product: string;
let customer: string;

beforeAll(async () => {
  const company = await userWithCompany(true);
  user = { ...company, userId: String(claimsOf(company.token).sub) };
  [product, customer] = await readAsOwner(user.orgId, async (q) => [
    (await q<{ name: string }>("SELECT p.name FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 1"))[0]!.name,
    (await q<{ email: string }>("SELECT cu.email FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 1"))[0]!.email,
  ]);
}, 120_000);

describe("the limit in the object", () => {
  it("deploys as 20 calls per 60 seconds (cloudflare.config.ts env)", () => {
    expect(writeLimit()).toEqual({ limit: LIMIT, windowSeconds: 60 });
  });

  it("lets exactly 20 of 25 truly simultaneous calls through", async () => {
    const { stub, owner } = userState(freshOwner());
    const now = Date.now();
    // All 25 are sent before any answer comes back.
    const answers = await Promise.all(Array.from({ length: 25 }, () => stub.hitWriteLimit(owner, LIMIT, WINDOW_MS, now)));
    const allowed = answers.filter((a) => a.ok && a.allowed);
    const refused = answers.filter((a) => a.ok && !a.allowed);
    expect(allowed).toHaveLength(LIMIT);
    expect(refused).toHaveLength(5);
    // Every allowed call saw a different count: they really were answered one at a time.
    expect(new Set(allowed.map((a) => a.ok && a.used)).size).toBe(LIMIT);
    expect(refused.every((a) => a.ok && !a.allowed && a.retryAfterMs === WINDOW_MS)).toBe(true);
  });

  it("slides: a slot comes back exactly when the oldest call is 60 seconds old", async () => {
    const { stub, owner } = userState(freshOwner());
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < LIMIT; i++) await stub.hitWriteLimit(owner, LIMIT, WINDOW_MS, t0 + i * 1000); // one a second
    const early = await stub.hitWriteLimit(owner, LIMIT, WINDOW_MS, t0 + 30_000);
    expect(early).toMatchObject({ ok: true, allowed: false, retryAfterMs: 30_000 });
    // Refused calls aren't counted, so asking again doesn't push the time back.
    expect(await stub.hitWriteLimit(owner, LIMIT, WINDOW_MS, t0 + 59_999)).toMatchObject({ allowed: false, retryAfterMs: 1 });
    expect(await stub.hitWriteLimit(owner, LIMIT, WINDOW_MS, t0 + 60_000)).toMatchObject({ allowed: true, remaining: 0 });
    // The next slot is the second call's, one second later.
    expect(await stub.hitWriteLimit(owner, LIMIT, WINDOW_MS, t0 + 60_500)).toMatchObject({ allowed: false, retryAfterMs: 500 });
  });

  it("counts each user separately: the same user ID in another company has its own limit", async () => {
    const a = freshOwner();
    const b = { orgId: `org${unique()}`, userId: a.userId };
    const now = Date.now();
    for (let i = 0; i < LIMIT; i++) await userState(a).stub.hitWriteLimit(userState(a).owner, LIMIT, WINDOW_MS, now);
    expect(await userState(a).stub.hitWriteLimit(userState(a).owner, LIMIT, WINDOW_MS, now)).toMatchObject({ allowed: false });
    expect(await userState(b).stub.hitWriteLimit(userState(b).owner, LIMIT, WINDOW_MS, now)).toMatchObject({ allowed: true, used: 1 });
  });

  it("refuses to count for anyone but the object's owner", async () => {
    const { stub, owner } = userState(freshOwner());
    await stub.claim(owner);
    expect(await stub.hitWriteLimit({ ...owner, orgId: `org${unique()}` }, LIMIT, WINDOW_MS)).toEqual({ ok: false, reason: "not-yours" });
  });

  it("says what happened, that nothing was done, and exactly when to retry", () => {
    const now = Date.UTC(2026, 11, 11, 14, 2, 0);
    const text = rateLimitMessage("add_to_draft", 20, 60, 36_200, now);
    expect(text).toBe(
      "Rate limit reached: you can make at most 20 changes (write-tool calls such as add_to_draft) every 60 seconds, " +
        "and you have made 20 in the last 60 seconds. Nothing was done by this call. " +
        "Try again in 37 seconds (after 14:02:37 UTC); calling sooner gets this same answer. " +
        "Read-only tools such as view_draft and list_orders still work now. Tell the user, and wait before retrying.",
    );
  });
});

describe("the limit through the tools", () => {
  it("25 simultaneous add_to_draft calls: 20 are applied, 5 are refused, and none is lost", async () => {
    const replies = await Promise.all(
      Array.from({ length: 25 }, () => callTool("add_to_draft", { product, quantity: 1 }, { token: user.token })),
    );
    const refused = replies.filter((r) => r.result?.isError);
    expect(replies.filter((r) => !r.result?.isError)).toHaveLength(LIMIT);
    expect(refused).toHaveLength(5);
    for (const reply of refused) expect(textOf(reply)).toMatch(/^Rate limit reached: you can make at most 20 changes .* Try again in \d+ seconds? \(after \d\d:\d\d:\d\d UTC\)/);
    // The draft holds exactly the 20 that got through: the object applied them one at a time.
    const { data } = await callOk<{ lines: Array<{ quantity: number }> }>("view_draft", {}, user); // read-only tools still work
    expect(data.lines).toEqual([expect.objectContaining({ product, quantity: LIMIT })]);
  }, 120_000);

  it("is checked first in EVERY write tool: once it is reached, each one refuses and changes nothing", async () => {
    // Top the count up again in case the test above took a while.
    const { stub, owner } = userState(user);
    for (;;) {
      const answer = await stub.hitWriteLimit(owner, LIMIT, WINDOW_MS);
      if (!answer.ok || !answer.allowed) break;
    }

    // The smallest valid arguments for every write tool; a new write tool must be added here.
    const ARGS: Record<string, Record<string, unknown>> = {
      create_order: { customerEmail: customer, lines: [{ product, quantity: 1 }] },
      update_company_settings: { currency: "USD" },
      invite_member: { email: `limited-${unique()}@example.com` },
      remove_member: { email: "nobody@example.com" },
      add_policy_document: { documentId: "limited", text: "# Limited\n1. A rule." },
      update_company_playbook: { monthlyRevenueTarget: 1 },
      add_to_draft: { product, quantity: 1 },
      clear_draft: {},
      submit_draft: { customerEmail: customer },
      bulk_import_orders: { csv: `order_date,customer_email,product,quantity\n2026-01-05,${customer},"${product}",1` },
      // Step 13: no report is started, approved or cancelled (checked below).
      start_sales_report: {},
      approve_report: { reportId: "00000000-0000-4000-8000-000000000000" },
      cancel_sales_report: { reportId: "00000000-0000-4000-8000-000000000000" },
      // Step 14: no report is started either (checked below).
      generate_sales_report: { from: "2025-01", to: "2025-03" },
      // Step 20: nothing is created at Stripe (and billing isn't configured in tests anyway).
      upgrade_plan: { plan: "pro" },
    };
    const writes = (await listTools(undefined, user.token)).filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name).sort();
    expect(writes).toEqual(Object.keys(ARGS).sort());

    const orders = () => readAsOwner(user.orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM orders AS o WHERE o.org_id = $1"))[0]!.n);
    const before = await orders();
    const reports = () => readAsOwner(user.orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM reports AS r WHERE r.org_id = $1"))[0]!.n);
    const reportsBefore = await reports();
    for (const name of writes) {
      const reply = await callTool(name, ARGS[name]!, { token: user.token });
      expect(reply.result?.isError, name).toBe(true);
      expect(textOf(reply), name).toMatch(/^Rate limit reached: .*such as \w+\)/);
      expect(textOf(reply), name).toContain(`such as ${name})`);
    }
    // Nothing happened: no order, and the draft still holds the 20 from before.
    expect(await orders()).toBe(before);
    expect(await reports()).toBe(reportsBefore);
    const { data } = await callOk<{ lines: Array<{ quantity: number }> }>("view_draft", {}, user);
    expect(data.lines[0]!.quantity).toBe(LIMIT);
  }, 120_000);

  it("never limits read-only tools", async () => {
    for (const name of ["view_draft", "who_am_i", "list_orders", "get_company_settings"]) {
      const reply = await callTool(name, {}, { token: user.token });
      expect(reply.result?.isError, name).toBeFalsy();
    }
  });
});
