import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { forTenant } from "../src/db/client";
import { ORDER_WRITERS, createOrder, createOrderHandler, orderWriterRole, utcDates } from "../src/tools/create-order";
import { copyDemoCompany } from "../scripts/lib/seed";
import { sharedTenant } from "./tenants";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany } from "./companies";
import { callTool } from "./mcp";
import { claimsOf, connect } from "./oauth";
import { readAsOwner } from "./owner-db";

// create_order through /mcp as signed-in users: the server's first write.
// "seeded" holds a copy of the demo data (customers, products, 121 orders);
// "other" is a second company with one customer and one product of its own.

type Line = { product: string; quantity: number; unit_price: number; line_total: number };
type Order = { order_no: string; order_date: string; customer: { name: string; email: string; city: string }; lines: Line[]; total: number };

type Member = TestCompany & { userId: string };

let admin: Member;
let member: Member;
let other: TestCompany;
let customer: { email: string; name: string; city: string };
let products: Array<{ name: string; list_price: number }>;

const OTHER_PRODUCT = "Gold-plated widget (other company)";
const OTHER_EMAIL = "only-in-other@example.com";

/** Alice owns a seeded company; Bob is added to it as a plain member. */
async function seededCompanyWithMember(): Promise<{ admin: Member; member: Member }> {
  const alice = await connect({ name: "Alice" });
  const orgId = String(claimsOf(alice.accessToken).org_id);
  await inOwnerTransaction(async (client) => void (await copyDemoCompany(client, orgId)));
  const bobEmail = `bob-${crypto.randomUUID()}@example.com`;
  const bobFirst = await connect({ name: "Bob", email: bobEmail });
  await auth.api.addMember({ body: { userId: bobFirst.userId, role: "member", organizationId: orgId } });
  const bob = await connect({ email: bobEmail, existing: true, chooseCompany: orgId });
  return {
    admin: { token: alice.accessToken, ...sharedTenant(orgId), userId: alice.userId },
    member: { token: bob.accessToken, ...sharedTenant(orgId), userId: bob.userId },
  };
}

/** The company's orders, as the owner sees them (bypassing the tools). */
const orderCount = (orgId: string) =>
  readAsOwner(orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM orders AS o WHERE o.org_id = $1"))[0]!.n);

/** One order's stored lines, as the owner sees them. */
const storedLines = (orgId: string, orderNo: string) =>
  readAsOwner(orgId, (q) =>
    q<{ name: string; quantity: number; unit_price: number }>(
      `SELECT p.name, oi.quantity, oi.unit_price::float8 AS unit_price
         FROM orders AS o
         JOIN order_items AS oi ON oi.org_id = $1 AND oi.order_id = o.order_id
         JOIN products AS p ON p.org_id = $1 AND p.product_id = oi.product_id
        WHERE o.org_id = $1 AND o.order_no = $2
        ORDER BY p.name`,
      [orderNo],
    ),
  );

const create = (args: Record<string, unknown>, company: TestCompany = admin) => callOk<Order>("create_order", args, company);

beforeAll(async () => {
  [{ admin, member }, other] = await Promise.all([seededCompanyWithMember(), userWithCompany(false)]);
  await inOwnerTransaction(async (client) => {
    const { rows } = await client.query<{ category_id: number }>(
      "INSERT INTO categories (org_id, name) VALUES ($1, 'Other') RETURNING category_id",
      [other.orgId],
    );
    await client.query("INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 5000)", [
      other.orgId,
      rows[0]!.category_id,
      OTHER_PRODUCT,
    ]);
    await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Other Co', $2, 'Quetta')", [other.orgId, OTHER_EMAIL]);
  });
  [customer, products] = await readAsOwner(admin.orgId, async (q) => [
    (await q<{ email: string; name: string; city: string }>("SELECT cu.email, cu.name, cu.city FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 1"))[0]!,
    await q<{ name: string; list_price: number }>(
      "SELECT p.name, p.list_price::float8 AS list_price FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 3",
    ),
  ]);
}, 90_000);

describe("create_order: one order, priced from the catalog", () => {
  it("saves the order and its lines with unit_price copied from the product's list price", async () => {
    const [first, second] = products;
    const before = await orderCount(admin.orgId);
    const { data, text } = await create({
      customerEmail: customer.email.toUpperCase(), // emails match whatever their case
      lines: [
        { product: first!.name, quantity: 3 },
        { product: second!.name, quantity: 1 },
      ],
    });

    expect(data.order_no).toMatch(/^INV-\d{4,}$/);
    expect(data.order_date).toBe(utcDates().today);
    expect(data.customer).toEqual(customer);
    expect(data.lines).toEqual([
      { product: first!.name, quantity: 3, unit_price: first!.list_price, line_total: first!.list_price * 3 },
      { product: second!.name, quantity: 1, unit_price: second!.list_price, line_total: second!.list_price },
    ]);
    expect(data.total).toBe(first!.list_price * 3 + second!.list_price);
    expect(text).toMatch(new RegExp(`^Created ${data.order_no} for `));

    // What Postgres stored, read as the owner: one order, both lines, catalog prices.
    expect(await orderCount(admin.orgId)).toBe(before + 1);
    expect(await storedLines(admin.orgId, data.order_no)).toEqual(
      [
        { name: first!.name, quantity: 3, unit_price: first!.list_price },
        { name: second!.name, quantity: 1, unit_price: second!.list_price },
      ].sort((a, b) => a.name.localeCompare(b.name)),
    );
  });

  it("keeps the order's price when the catalog price changes later (the copy on purpose)", async () => {
    const product = products[2]!;
    const { data: before } = await create({ customerEmail: customer.email, lines: [{ product: product.name, quantity: 2 }] });
    await inOwnerTransaction(async (client) => {
      await client.query("UPDATE products SET list_price = list_price + 100 WHERE org_id = $1 AND name = $2", [admin.orgId, product.name]);
    });
    const { data: after } = await create({ customerEmail: customer.email, lines: [{ product: product.name, quantity: 2 }] });

    expect(after.lines[0]!.unit_price).toBe(product.list_price + 100);
    // The earlier order still has the old price, in the database too.
    expect((await storedLines(admin.orgId, before.order_no))[0]!.unit_price).toBe(product.list_price);
  });

  it("numbers orders one after another, even when several arrive at once", async () => {
    const highest = await readAsOwner(admin.orgId, async (q) =>
      (await q<{ n: number }>("SELECT max(substring(o.order_no FROM 5)::int)::int AS n FROM orders AS o WHERE o.org_id = $1"))[0]!.n,
    );
    const args = { customerEmail: customer.email, lines: [{ product: products[0]!.name, quantity: 1 }] };
    // The advisory lock makes these wait for each other instead of picking the same number.
    const numbers = (await Promise.all([create(args), create(args), create(args)])).map(({ data }) => data.order_no).sort();
    expect(numbers).toEqual([1, 2, 3].map((k) => `INV-${highest + k}`));
  });

  it("lets a plain member create orders, not only admins", async () => {
    expect(ORDER_WRITERS).toEqual(["admin", "member"]);
    const { data } = await create({ customerEmail: customer.email, lines: [{ product: products[0]!.name, quantity: 5 }] }, member);
    expect(data.lines[0]!.quantity).toBe(5);
  });

  it("needs no right on the identity sequences: the connector has none, and its inserts above worked", async () => {
    const rights = await readAsOwner(admin.orgId, (q) =>
      q<{ seq: string; usage: boolean }>(
        `SELECT s.seq, has_sequence_privilege('mcp_connector', s.seq, 'USAGE') AS usage
           FROM (VALUES (pg_get_serial_sequence('public.orders', 'order_id'))) AS s(seq)
          WHERE $1::text IS NOT NULL`,
      ),
    );
    expect(rights).toEqual([{ seq: "public.orders_order_id_seq", usage: false }]);
  });
});

describe("create_order: nothing is saved unless all of it is", () => {
  it("rolls back the order when a line fails after the order row was written", async () => {
    const before = await orderCount(admin.orgId);
    // Quantity 0 gets past nothing in the tool (Zod refuses it), so call the
    // database step directly: the order row goes in, then the CHECK on
    // order_items.quantity fails, and the whole transaction is undone.
    await expect(
      createOrder(admin, {
        customerEmail: customer.email,
        lines: [
          { product: products[0]!.name, quantity: 1 },
          { product: products[1]!.name, quantity: 0 },
        ],
      }),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await orderCount(admin.orgId)).toBe(before);
  });

  it("refuses an unknown customer or product with the same words as another company's, and saves nothing", async () => {
    const before = await orderCount(admin.orgId);
    const line = (product: string) => [{ product, quantity: 1 }];

    const missingProduct = await callError("create_order", { customerEmail: customer.email, lines: line("No such widget") }, admin);
    const othersProduct = await callError("create_order", { customerEmail: customer.email, lines: line(OTHER_PRODUCT) }, admin);
    expect(missingProduct).toMatch(/^Not found in your company: no product named "No such widget"\. Nothing was saved\./);
    expect(othersProduct.replace(OTHER_PRODUCT, "No such widget")).toBe(missingProduct);

    const missingCustomer = await callError("create_order", { customerEmail: "nobody@example.com", lines: line(products[0]!.name) }, admin);
    const othersCustomer = await callError("create_order", { customerEmail: OTHER_EMAIL, lines: line(products[0]!.name) }, admin);
    expect(missingCustomer).toMatch(/^Not found in your company: no customer with the email nobody@example\.com\./);
    expect(othersCustomer.replace(OTHER_EMAIL, "nobody@example.com")).toBe(missingCustomer);

    // Nothing of the other company's leaks into the message: not its price, not its city.
    expect(othersProduct).not.toMatch(/5,?000|Quetta/);
    expect(await orderCount(admin.orgId)).toBe(before);
  });

  it("names every problem a person can fix: repeated products and dates out of range", async () => {
    const { today, tomorrow } = utcDates();
    const dayAfter = utcDates(new Date(Date.now() + 86_400_000)).tomorrow;
    const name = products[0]!.name;

    const repeated = await callError(
      "create_order",
      { customerEmail: customer.email, lines: [{ product: name, quantity: 1 }, { product: name, quantity: 2 }] },
      admin,
    );
    expect(repeated).toContain(`combine the quantities for: "${name}"`);
    expect(await callError("create_order", { customerEmail: customer.email, orderDate: dayAfter, lines: [{ product: name, quantity: 1 }] }, admin)).toContain(
      `it can be at most ${tomorrow} (today in UTC plus one day)`,
    );
    expect(await callError("create_order", { customerEmail: customer.email, orderDate: "1999-12-31", lines: [{ product: name, quantity: 1 }] }, admin)).toContain(
      "before 2000-01-01",
    );

    // Tomorrow (UTC) is allowed: early morning in Karachi is still yesterday in UTC.
    expect((await create({ customerEmail: customer.email, orderDate: tomorrow, lines: [{ product: name, quantity: 1 }] })).data.order_date).toBe(tomorrow);
    expect((await create({ customerEmail: customer.email, orderDate: today, lines: [{ product: name, quantity: 1 }] })).data.order_date).toBe(today);
  });

  it("refuses arguments outside the schema before running anything", async () => {
    const before = await orderCount(admin.orgId);
    const name = products[0]!.name;
    const cases = [
      { customerEmail: "not-an-email", lines: [{ product: name, quantity: 1 }] },
      { customerEmail: customer.email, lines: [] },
      { customerEmail: customer.email, lines: [{ product: name, quantity: 0 }] },
      { customerEmail: customer.email, lines: [{ product: name, quantity: 1.5 }] },
      { customerEmail: customer.email, lines: [{ product: name, quantity: 10_001 }] },
      { customerEmail: customer.email, lines: [{ product: "", quantity: 1 }] },
      { customerEmail: customer.email, orderDate: "2026-02-30", lines: [{ product: name, quantity: 1 }] },
      { customerEmail: customer.email, lines: Array.from({ length: 51 }, (_, i) => ({ product: `p${i}`, quantity: 1 })) },
    ];
    for (const args of cases) {
      const reply = await callTool("create_order", args, { token: admin.token });
      expect(reply.error ?? reply.result?.isError, JSON.stringify(args).slice(0, 80)).toBeTruthy();
    }
    expect(await orderCount(admin.orgId)).toBe(before);
  });

  it("never takes a price from the arguments: a unit_price the model adds is dropped, not used", async () => {
    const product = products[0]!;
    const reply = await callTool(
      "create_order",
      { customerEmail: customer.email, lines: [{ product: product.name, quantity: 1, unit_price: 1 }] },
      { token: admin.token },
    );
    // Zod drops unknown keys; if a future SDK refuses them instead, that's fine too.
    if (reply.error || reply.result?.isError) return;
    expect((reply.result?.structuredContent as Order).lines[0]!.unit_price).not.toBe(1);
  });
});

describe("create_order: the role is re-checked right before writing", () => {
  it("refuses someone removed from the company after /mcp let the request in, and saves nothing", async () => {
    // Carol is a member, then is removed. The handler is called directly with
    // her identity, as if the removal happened between protectMcp and the write.
    const carol = await connect({ name: "Carol" });
    await auth.api.addMember({ body: { userId: carol.userId, role: "member", organizationId: admin.orgId } });
    const carolHere = { ...sharedTenant(admin.orgId), userId: carol.userId };
    expect(await orderWriterRole(carolHere)).toBe("member");

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(carol.userId, admin.orgId).run();
    expect(await orderWriterRole(carolHere)).toBeNull();

    const before = await orderCount(admin.orgId);
    const result = await createOrderHandler(carolHere)({ customerEmail: customer.email, lines: [{ product: products[0]!.name, quantity: 1 }] });
    expect(result).toMatchObject({ isError: true });
    expect((result as { content: Array<{ text: string }> }).content[0]!.text).toMatch(/^You no longer have permission to create orders/);
    expect(await orderCount(admin.orgId)).toBe(before);
  });

  // /mcp's own refusal of a removed member (403) is tested in protect-mcp.test.ts.
});

describe("create_order: only ever in the caller's company", () => {
  it("writes the caller's company on every row, and the other company sees none of it", async () => {
    const { data } = await create({ customerEmail: customer.email, lines: [{ product: products[0]!.name, quantity: 1 }] });
    const rows = await readAsOwner(admin.orgId, (q) =>
      q<{ org_id: string }>(
        `SELECT o.org_id FROM orders AS o WHERE o.org_id = $1 AND o.order_no = $2
         UNION ALL
         SELECT oi.org_id FROM order_items AS oi JOIN orders AS o ON o.org_id = $1 AND o.order_id = oi.order_id
          WHERE oi.org_id = $1 AND o.order_no = $2`,
        [data.order_no],
      ),
    );
    expect(rows.length).toBe(2);
    // The same number in the other company doesn't exist, and its lists stay empty.
    const elsewhere = await readAsOwner(other.orgId, (q) =>
      q("SELECT 1 FROM orders AS o WHERE o.org_id = $1 AND o.order_no = $2", [data.order_no]),
    );
    expect(elsewhere).toEqual([]);
    const { data: page } = await callOk<{ companyHasSalesData: boolean }>("list_orders", {}, other);
    expect(page.companyHasSalesData).toBe(false);
  });

  it("can't be pointed at another company: the company comes from the token, never the arguments", async () => {
    const reply = await callTool(
      "create_order",
      { customerEmail: OTHER_EMAIL, lines: [{ product: OTHER_PRODUCT, quantity: 1 }], orgId: other.orgId, org_id: other.orgId },
      { token: admin.token },
    );
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
    expect(await orderCount(other.orgId)).toBe(0);
  });

  it("leaves forTenant read-only unless a tool asks to write, as only create_order does", async () => {
    // The catalog query runs with no bound company, which SHOW needs.
    const mode = (write: boolean) =>
      forTenant(admin, async (_, catalog) => (await catalog<{ transaction_read_only: string }>("SHOW transaction_read_only"))[0]!.transaction_read_only, { write });
    expect(await mode(false)).toBe("on");
    expect(await mode(true)).toBe("off");
  });
});
