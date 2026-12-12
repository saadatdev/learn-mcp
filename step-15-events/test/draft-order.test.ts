import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import type { Draft, UserState } from "../src/state/user-state";
import { userState } from "../src/state/user-state-client";
import { createOrder } from "../src/tools/create-order";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { callTool } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { ownerClient, readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// Step 11, prompt 4: a draft order built over several messages, kept in the
// user's own UserState Durable Object, and saved to Neon by submit_draft with
// create_order's logic. The draft is cleared only after the order is saved,
// and submitting the same draft twice never makes two orders.

type DraftView = {
  empty: boolean;
  customerEmail: string | null;
  orderDate: string | null;
  lines: Array<{ product: string; quantity: number; unitPrice: number | null; lineTotal: number | null }>;
  estimatedTotal: number;
  expiresAt: string | null;
};
type Saved = { order_no: string; customer: { email: string }; lines: Array<{ product: string; quantity: number; unit_price: number }>; total: number; alreadySaved: boolean };

type User = TestCompany & { userId: string };

let alice: User;
// A second company owner for the later tests: Alice has made close to 20 write
// calls by then, and the write rate limit (20 a minute, prompt 5) counts them all,
// refused ones included.
let dana: User;
let enterprise: User;
let customer: string;
let products: Array<{ name: string; list_price: number }>;

const withUser = (company: TestCompany): User => ({ ...company, userId: String(claimsOf(company.token).sub) });
const add = (args: Record<string, unknown>, user: TestCompany = alice) => callOk<DraftView>("add_to_draft", args, user);
const view = (user: TestCompany = alice) => callOk<DraftView>("view_draft", {}, user);
const orderCount = (orgId: string) =>
  readAsOwner(orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM orders AS o WHERE o.org_id = $1"))[0]!.n);

beforeAll(async () => {
  [alice, dana, enterprise] = (await Promise.all([userWithCompany(true), userWithCompany(true), userWithEnterpriseCompany(true)])).map(withUser) as [User, User, User];
  [customer, products] = await readAsOwner(alice.orgId, async (q) => [
    (await q<{ email: string }>("SELECT cu.email FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 1"))[0]!.email,
    await q<{ name: string; list_price: number }>(
      "SELECT p.name, p.list_price::float8 AS list_price FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 3",
    ),
  ]);
}, 120_000);

describe("draft orders: built over several messages", () => {
  it("adds, adds again, sets and removes lines, keeping them between calls", async () => {
    const [p1, p2, p3] = products as [(typeof products)[0], (typeof products)[0], (typeof products)[0]];
    expect((await view()).data.empty).toBe(true);

    await add({ product: p1.name, quantity: 2 }); // message 1
    await add({ product: p2.name, quantity: 1, customerEmail: customer.toUpperCase() }); // message 2
    await add({ product: p1.name, quantity: 3 }); // message 3: adds to the line
    await add({ product: p3.name, quantity: 4 });
    await add({ product: p3.name, quantity: 0, replace: true }); // removes it
    const { data, text } = await add({ product: p2.name, quantity: 7, replace: true }); // sets it

    expect(data.customerEmail).toBe(customer.toLowerCase());
    expect(data.lines.map(({ product, quantity }) => ({ product, quantity }))).toEqual([
      { product: p1.name, quantity: 5 },
      { product: p2.name, quantity: 7 },
    ]);
    expect(data.estimatedTotal).toBe(p1.list_price * 5 + p2.list_price * 7);
    expect(text).toMatch(/^Updated\. Draft \(for /);

    // A later "message", from a fresh request: the same draft comes back.
    const again = (await view()).data;
    expect(again.lines).toEqual(data.lines);
    expect(Date.parse(again.expiresAt!) - Date.now()).toBeGreaterThan(23 * 3_600_000);
  });

  it("refuses a product or customer the company doesn't have, and leaves the draft as it was", async () => {
    const before = (await view()).data;
    expect(await callError("add_to_draft", { product: "No such widget", quantity: 1 }, alice)).toMatch(
      /^Not found in your company: no product named "No such widget"\. The draft wasn't changed\./,
    );
    expect(await callError("add_to_draft", { product: products[0]!.name, quantity: 1, customerEmail: "nobody@example.com" }, alice)).toContain(
      "no customer with the email nobody@example.com",
    );
    expect(await callError("add_to_draft", { product: products[2]!.name, quantity: 0, replace: true }, alice)).toContain("nothing to remove");
    expect(await callError("add_to_draft", { product: products[0]!.name, quantity: 0 }, alice)).toContain("replace: true");
    expect((await view()).data).toEqual(before);
  });

  it("submits the draft as an order priced from the catalog, then empties it", async () => {
    const before = await orderCount(alice.orgId);
    const draft = (await view()).data;
    const { data, text } = await callOk<Saved>("submit_draft", {}, alice);

    expect(data.order_no).toMatch(/^INV-\d{4,}$/);
    expect(data.alreadySaved).toBe(false);
    expect(data.customer.email).toBe(customer.toLowerCase());
    expect(data.lines.map(({ product, quantity }) => ({ product, quantity })).sort((a, b) => a.product.localeCompare(b.product))).toEqual(
      draft.lines.map(({ product, quantity }) => ({ product, quantity })).sort((a, b) => a.product.localeCompare(b.product)),
    );
    expect(data.total).toBe(draft.estimatedTotal);
    expect(text).toMatch(/^Saved as INV-\d+ for .*The draft is now empty\.$/);
    expect(await orderCount(alice.orgId)).toBe(before + 1);
    expect((await view()).data.empty).toBe(true);
  });

  it("never saves one draft twice: a retry after the clear was lost returns the same order", async () => {
    await add({ product: products[0]!.name, quantity: 1, customerEmail: customer });
    const { stub } = userState(alice);
    const kept = await runInDurableObject(stub, async (_: UserState, state) => state.storage.kv.get<Draft>("draft")!);

    const first = (await callOk<Saved>("submit_draft", {}, alice)).data;
    const count = await orderCount(alice.orgId);
    // As if finishSubmit never ran (the network dropped after Neon committed): the draft is back.
    await runInDurableObject(stub, async (_: UserState, state) => state.storage.kv.put("draft", kept));

    const second = (await callOk<Saved>("submit_draft", {}, alice)).data;
    expect(second.alreadySaved).toBe(true);
    expect(second.order_no).toBe(first.order_no);
    expect(await orderCount(alice.orgId)).toBe(count);
    expect((await view()).data.empty).toBe(true);

    // The same holds for the database step called directly.
    const direct = await createOrder(alice, { customerEmail: customer, lines: kept.lines }, new Date(), { draftId: kept.draftId });
    expect(direct).toMatchObject({ ok: true, alreadySaved: true });
  });

  it("explains what is missing before submitting: no lines, or no customer", async () => {
    expect(await callError("submit_draft", {}, alice)).toMatch(/^The draft has no lines yet/);
    await add({ product: products[0]!.name, quantity: 1 }); // the previous draft's customer was cleared with it
    expect(await callError("submit_draft", {}, alice)).toMatch(/^The draft has no customer/);
    // Giving the customer at submission works too.
    const { data } = await callOk<Saved>("submit_draft", { customerEmail: customer }, alice);
    expect(data.customer.email).toBe(customer.toLowerCase());
  });

  it("clear_draft throws the draft away and saves nothing; clearing again is harmless", async () => {
    await add({ product: products[1]!.name, quantity: 2, customerEmail: customer }, dana);
    const before = await orderCount(dana.orgId);
    expect((await callOk<{ cleared: boolean }>("clear_draft", {}, dana)).data.cleared).toBe(true);
    expect((await callOk<{ cleared: boolean }>("clear_draft", {}, dana)).data.cleared).toBe(false);
    expect((await view(dana)).data.empty).toBe(true);
    expect(await orderCount(dana.orgId)).toBe(before);
  });
});

describe("draft orders: each user's own, in their own company", () => {
  it("gives two members of one company two separate drafts, and a member may submit", async () => {
    const bobEmail = `bob-${crypto.randomUUID()}@example.com`;
    const bobFirst = await connect({ name: "Bob", email: bobEmail });
    await auth.api.addMember({ body: { userId: bobFirst.userId, role: "member", organizationId: dana.orgId } });
    const bobLogin = await connect({ email: bobEmail, existing: true, chooseCompany: dana.orgId });
    const bob: User = { token: bobLogin.accessToken, ...sharedTenant(dana.orgId), userId: bobLogin.userId };

    await add({ product: products[0]!.name, quantity: 9 }, dana);
    expect((await view(bob)).data.empty).toBe(true);
    await add({ product: products[1]!.name, quantity: 2, customerEmail: customer }, bob);
    expect((await view(dana)).data.lines).toHaveLength(1);
    expect((await callOk<Saved>("submit_draft", {}, bob)).data.lines).toEqual([expect.objectContaining({ product: products[1]!.name, quantity: 2 })]);
    expect((await view(dana)).data.lines[0]!.quantity).toBe(9); // Dana's draft is untouched
    await callOk("clear_draft", {}, dana);
  });

  it("ignores an orgId or userId smuggled into the arguments: the object comes from the token", async () => {
    await callTool("add_to_draft", { product: products[0]!.name, quantity: 1, orgId: enterprise.orgId, userId: enterprise.userId, org_id: enterprise.orgId }, {
      token: dana.token,
    });
    expect((await view(enterprise)).data.empty).toBe(true);
    expect((await view(dana)).data.lines).toHaveLength(1);
    await callOk("clear_draft", {}, dana);
  });

  it("an enterprise company's drafts check its own catalog, not the shared one", async () => {
    // A product only the shared company has is "not found" for the enterprise user.
    await inOwnerTransaction(async (client) => {
      await client.query("UPDATE products SET name = name || ' (shared only)' WHERE org_id = $1 AND name = $2", [alice.orgId, products[2]!.name]);
    });
    expect(await callError("add_to_draft", { product: `${products[2]!.name} (shared only)`, quantity: 1 }, enterprise)).toMatch(/^Not found in your company/);
    // Its own catalog (a copy of the demo data in the dedicated database) works,
    // and the order lands in that database, not the shared one.
    const { data } = await add({ product: products[0]!.name, quantity: 1, customerEmail: customer }, enterprise);
    expect(data.lines).toHaveLength(1);
    const saved = (await callOk<Saved>("submit_draft", {}, enterprise)).data;
    expect(saved.order_no).toMatch(/^INV-/);
    expect(await orderCount(enterprise.orgId)).toBe(0); // the shared database has none of it
    const client = await ownerClient("enterprise");
    try {
      const { rows } = await client.query("SELECT 1 FROM orders AS o WHERE o.org_id = $1 AND o.order_no = $2", [enterprise.orgId, saved.order_no]);
      expect(rows).toHaveLength(1);
    } finally {
      await client.end();
    }
  });
});

describe("draft tools: how they present themselves", () => {
  it("annotates each tool for what it does", async () => {
    const { listTools } = await import("./mcp");
    const tools = Object.fromEntries((await listTools(undefined, alice.token)).map((t) => [t.name, t.annotations]));
    expect(tools.add_to_draft).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tools.view_draft).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tools.clear_draft).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(tools.submit_draft).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });
});
