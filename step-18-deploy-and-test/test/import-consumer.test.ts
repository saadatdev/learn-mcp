import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { DEAD_LETTER_REASON, processImportMessage, retryDelay } from "../src/imports/consumer";
import { importDlq } from "../src/imports/messages";
import { inOwnerTransaction, userWithCompany, userWithEnterpriseCompany } from "./companies";
import { type Importer, deliver, importedOrders, orderCount, prepareImport, statusOf, validLines } from "./imports";
import { claimsOf, connect } from "./oauth";
import { ownerClient, readAsOwner } from "./owner-db";
import { enterpriseTenant, sharedTenant } from "./tenants";

// Step 12, prompt 5: the queue consumer. Each test records an import and hands
// its batches to the Worker's queue() handler itself (test/imports.ts), so it
// controls the order, the repeats, and what changes between batches.

let alice: Importer; // admin of company A (seeded)
let other: Importer; // admin of company B (seeded)
let customers: string[];
let products: Array<{ name: string; list_price: number }>;
let names: string[];

const asImporter = async (seeded: boolean): Promise<Importer> => {
  const company = await userWithCompany(seeded);
  return { ...company, userId: String(claimsOf(company.token).sub) };
};

/** A second admin (or member) of A's company, signed in to it. */
async function joinA(role: "admin" | "member", name: string): Promise<Importer> {
  const email = `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`;
  const first = await connect({ name, email });
  await auth.api.addMember({ body: { userId: first.userId, role, organizationId: alice.orgId } });
  const here = await connect({ email, existing: true, chooseCompany: alice.orgId });
  return { token: here.accessToken, ...sharedTenant(alice.orgId), userId: here.userId };
}

const importRow = (orgId: string, importId: string) =>
  readAsOwner(orgId, async (q) => (await q<{ status: string; reason: string | null }>("SELECT i.status, i.reason FROM imports AS i WHERE i.org_id = $1 AND i.import_id = $2::uuid", [importId]))[0]);

beforeAll(async () => {
  [alice, other] = await Promise.all([asImporter(true), asImporter(true)]);
  [customers, products] = await readAsOwner(alice.orgId, async (q) => [
    (await q<{ email: string }>("SELECT cu.email FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 4")).map((c) => c.email),
    await q<{ name: string; list_price: number }>("SELECT p.name, p.list_price::float8 AS list_price FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 4"),
  ]);
  names = products.map((p) => p.name);
}, 120_000);

describe("the consumer: one batch", () => {
  it("imports the valid rows at the catalog price, records each bad row with its reason, and acknowledges the message", async () => {
    const before = await orderCount(alice.orgId);
    const { importId, messages } = await prepareImport(
      alice,
      [
        `2026-12-01,${customers[0]},"${names[0]}",3`,
        `2026-12-02,${customers[1]},"Golden hammer",1`, // row 3: unknown product
        `2026-12-03,${customers[2]},"${names[1]}",0`, // row 4: bad quantity
        `2026-12-04,${customers[3]!.toUpperCase()},"${names[2]}",5`,
        `2026-12-05,${customers[0]},"${names[3]}"`, // row 6: a value missing
      ],
      "first.csv",
    );
    expect((await statusOf(alice, importId)).status).toBe("queued");

    const { ids, result } = await deliver(messages);
    // Bad rows are not a reason to retry: the message is acknowledged.
    expect(result.explicitAcks).toEqual(ids);
    expect(result.retryMessages).toEqual([]);

    const orders = await importedOrders(alice.orgId, importId);
    expect(orders.map(({ import_row, email, product, quantity, order_date }) => ({ import_row, email, product, quantity, order_date }))).toEqual([
      { import_row: 2, email: customers[0], product: names[0], quantity: 3, order_date: "2026-12-01" },
      { import_row: 5, email: customers[3], product: names[2], quantity: 5, order_date: "2026-12-04" },
    ]);
    // Priced from the catalog, never from the file; numbered after the company's last order.
    for (const order of orders) expect(order.unit_price).toBe(order.list_price);
    expect(await orderCount(alice.orgId)).toBe(before + 2);

    const status = await statusOf(alice, importId);
    expect(status).toMatchObject({ status: "finished", finished: true, totalRows: 5, imported: 2, failed: 3, notProcessed: 0, label: "first.csv", moreFailures: 0 });
    expect(status.failures).toEqual([
      { row: 3, reason: expect.stringMatching(/^Unknown product: no product named "Golden hammer"/) },
      { row: 4, reason: expect.stringMatching(/^Bad quantity: quantity "0" must be a whole number/) },
      { row: 6, reason: "Wrong number of values: the row has 3 values but the header has 4 columns." },
    ]);
    expect(status.finishedAt).toMatch(/Z$/);
  });

  it("stays running until every batch has been processed, in any order, then finishes", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(60, customers, names));
    expect(messages.map((m) => m.rows.length)).toEqual([50, 10]);

    await deliver([messages[1]]); // the second batch first: queues don't promise order
    expect(await statusOf(alice, importId)).toMatchObject({ status: "running", finished: false, imported: 10, notProcessed: 50 });
    await deliver([messages[0]]);
    expect(await statusOf(alice, importId)).toMatchObject({ status: "finished", finished: true, imported: 60, failed: 0 });

    const numbers = (await importedOrders(alice.orgId, importId)).map((o) => o.order_no);
    expect(new Set(numbers).size).toBe(60);
  });
});

describe("the consumer: retries are safe (keyed by import ID and row number)", () => {
  it("a message delivered again later writes nothing new", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(3, customers, names));
    await deliver(messages);
    const first = await importedOrders(alice.orgId, importId);
    const again = await processImportMessage(messages[0]);
    // The import is finished, so the copy stops before touching any row.
    expect(again).toEqual({ kind: "already_stopped", status: "finished" });
    expect(await importedOrders(alice.orgId, importId)).toEqual(first);
  });

  it("a copy of a batch whose import is still running skips the rows already done", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(51, customers, names));
    await deliver([messages[0]]);
    expect(await processImportMessage(messages[0])).toEqual({ kind: "processed", imported: 0, failed: 0, skipped: 50, status: "running" });
    expect(await importedOrders(alice.orgId, importId)).toHaveLength(50);
  });

  it("two copies of one message running at the same moment make each row's order once", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(20, customers, names));
    const outcomes = await Promise.all([processImportMessage(messages[0]), processImportMessage(messages[0]), processImportMessage(messages[0])]);
    // The lock on the import makes them take turns: one writes, the others find it done.
    expect(outcomes.filter((o) => o.kind === "processed" && o.imported === 20)).toHaveLength(1);
    expect(await importedOrders(alice.orgId, importId)).toHaveLength(20);
    expect(await statusOf(alice, importId)).toMatchObject({ status: "finished", imported: 20 });
  });

  it("the database refuses a second order for the same import row, whatever the code does", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(1, customers, names));
    await deliver(messages);
    const client = await ownerClient();
    try {
      const error = await client
        .query(
          `INSERT INTO orders (org_id, order_no, customer_id, order_date, import_id, import_row)
           SELECT o.org_id, 'DUP-1', o.customer_id, o.order_date, o.import_id, o.import_row FROM orders AS o WHERE o.org_id = $1 AND o.import_id = $2::uuid`,
          [alice.orgId, importId],
        )
        .then(() => null, (e: { code?: string; constraint?: string }) => e);
      expect(error).toMatchObject({ code: "23505", constraint: "orders_org_import_row_key" });
    } finally {
      await client.end();
    }
  });
});

describe("the consumer: which errors retry", () => {
  it("retries a message when the platform fails (here: the company's database can't be reached), with a growing delay", async () => {
    const broken = await asImporter(true);
    // Every demo copy has the same customers and products, so A's names work here too.
    const { importId, messages } = await prepareImport(broken, validLines(2, customers, names));
    // The registry now routes the company to a database binding this Worker doesn't have.
    await env.AUTH_DB.prepare("INSERT INTO tenant (org_id, tier, database_binding) VALUES (?, 'enterprise', 'HYPERDRIVE_GONE')").bind(broken.orgId).run();
    try {
      const firstTry = await deliver(messages, { attempts: 1 });
      expect(firstTry.result.explicitAcks).toEqual([]);
      // Miniflare's getQueueResult reports which messages were retried, not their
      // delay, so the delay schedule itself is checked through retryDelay below.
      expect(firstTry.result.retryMessages.map((m) => m.msgId)).toEqual(firstTry.ids);
      const thirdTry = await deliver(messages, { attempts: 3 });
      expect(thirdTry.result.retryMessages.map((m) => m.msgId)).toEqual(thirdTry.ids);
      expect(thirdTry.result.explicitAcks).toEqual([]);
      expect([1, 2, 3, 4, 10].map(retryDelay)).toEqual([5, 10, 20, 40, 60]);
    } finally {
      await env.AUTH_DB.prepare("DELETE FROM tenant WHERE org_id = ?").bind(broken.orgId).run();
    }
    // Nothing was written by the failed tries; once the database is back, it imports.
    expect(await importedOrders(broken.orgId, importId)).toEqual([]);
    await deliver(messages);
    expect(await importedOrders(broken.orgId, importId)).toHaveLength(2);
  });

  it("acknowledges (never retries) a malformed message, and writes nothing", async () => {
    const before = await orderCount(alice.orgId);
    const { ids, result } = await deliver([{ hello: "world" }, "not json at all", { v: 1, envelope: { orgId: alice.orgId, userId: alice.userId, requestId: "r", role: "admin" }, importId: crypto.randomUUID(), batch: 1, rows: [] }]);
    expect(result.explicitAcks).toEqual(ids);
    expect(result.retryMessages).toEqual([]);
    expect(await orderCount(alice.orgId)).toBe(before);
  });
});

describe("tenant isolation: a message can only ever write into its own company's import", () => {
  it("another company's admin, with A's import ID in their own envelope, finds nothing and writes nothing", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(2, customers, names));
    const [beforeA, beforeB] = await Promise.all([orderCount(alice.orgId), orderCount(other.orgId)]);
    const forged = { ...messages[0]!, envelope: { orgId: other.orgId, userId: other.userId, requestId: "forged" } };

    expect(await processImportMessage(forged)).toEqual({ kind: "not_found" });
    expect([await orderCount(alice.orgId), await orderCount(other.orgId)]).toEqual([beforeA, beforeB]);
    // A's import is untouched, and still imports when its own message comes.
    expect(await importRow(alice.orgId, importId)).toEqual({ status: "queued", reason: null });
    await deliver(messages);
    expect(await importedOrders(alice.orgId, importId)).toHaveLength(2);
  });

  it("a message naming A's company but another company's user is ignored, not even recorded as a refusal", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(2, customers, names));
    const forged = { ...messages[0]!, envelope: { orgId: alice.orgId, userId: other.userId, requestId: "forged" } };
    expect(await processImportMessage(forged)).toEqual({ kind: "not_found" });
    expect(await importRow(alice.orgId, importId)).toEqual({ status: "queued", reason: null });
    expect(await importedOrders(alice.orgId, importId)).toEqual([]);
  });

  it("A's rows can't name B's customers or products: they fail as unknown, exactly like ones that don't exist", async () => {
    // B's demo copy has the same emails as A's; add one that only B has.
    await inOwnerTransaction(async (client) => {
      await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Only B', 'only-b@example.com', 'Lahore')", [other.orgId]);
    });
    const { importId, messages } = await prepareImport(alice, [`2026-12-01,only-b@example.com,"${names[0]}",1`, `2026-12-01,never-anywhere@example.com,"${names[0]}",1`]);
    await deliver(messages);
    const { failures } = await statusOf(alice, importId);
    expect(failures.map((f) => f.reason.replace(/"[^"]+"/, "X"))).toEqual([
      "Unknown customer: no customer with the email X in your company.",
      "Unknown customer: no customer with the email X in your company.",
    ]);
  });

  it("an enterprise company's import is written to its own database, never the shared one", async () => {
    const company = await userWithEnterpriseCompany(true);
    const ent: Importer = { ...company, ...enterpriseTenant(company.orgId), userId: String(claimsOf(company.token).sub) };
    const { importId, messages } = await prepareImport(ent, validLines(2, customers, names));
    await deliver(messages);
    expect(await statusOf(ent, importId)).toMatchObject({ status: "finished", imported: 2 });
    // The shared database has no trace of it.
    const shared = await readAsOwner(ent.orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM imports AS i WHERE i.org_id = $1"))[0]!.n);
    expect(shared).toBe(0);
  });
});

describe("authority at run time: the user's right is re-checked before every batch", () => {
  it("a user removed mid-import gets the remaining batches refused; what was imported before stays", async () => {
    const carol = await joinA("admin", "Carol");
    const { importId, messages } = await prepareImport(carol, validLines(101, customers, names), "carol.csv");
    expect(messages).toHaveLength(3);

    await deliver([messages[0]]);
    expect(await statusOf(carol, importId)).toMatchObject({ status: "running", imported: 50 });

    // Carol is removed from the company while batches 2 and 3 are still queued.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(carol.userId, alice.orgId).run();

    const { ids, result } = await deliver([messages[1], messages[2]]);
    expect(result.explicitAcks).toEqual(ids); // refused is final: no retry
    const status = await statusOf(carol, importId);
    expect(status).toMatchObject({ status: "refused", finished: true, imported: 50, failed: 0, notProcessed: 51 });
    expect(status.reason).toMatch(/^Refused from batch 2: the user who started this import is no longer a member of the company/);
    expect(await importedOrders(alice.orgId, importId)).toHaveLength(50);
  });

  it("a user demoted from admin to member mid-import gets the remaining batches refused", async () => {
    const dave = await joinA("admin", "Dave");
    const { importId, messages } = await prepareImport(dave, validLines(60, customers, names));
    await deliver([messages[0]]);

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(dave.userId, alice.orgId).run();

    expect(await processImportMessage(messages[1])).toMatchObject({ kind: "refused", reason: expect.stringMatching(/is no longer an admin of the company \(only admins may import orders\)/) });
    expect(await statusOf(dave, importId)).toMatchObject({ status: "refused", imported: 50, notProcessed: 10 });
    expect(await importedOrders(alice.orgId, importId)).toHaveLength(50);
    // Made admin again, the refused import stays refused: the user starts a new one.
    await env.AUTH_DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?").bind(dave.userId, alice.orgId).run();
    expect(await processImportMessage(messages[1])).toEqual({ kind: "already_stopped", status: "refused" });
  });
});

describe("the dead-letter queue", () => {
  it("marks a dead batch's unprocessed rows failed with a reason, so the import still finishes", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(52, customers, names));
    await deliver([messages[0]]);
    const { ids, result } = await deliver([messages[1]], { queue: importDlq(), attempts: 1 });
    expect(result.explicitAcks).toEqual(ids);

    const status = await statusOf(alice, importId);
    expect(status).toMatchObject({ status: "finished", finished: true, imported: 50, failed: 2, notProcessed: 0 });
    expect(status.failures).toEqual([
      { row: 52, reason: DEAD_LETTER_REASON },
      { row: 53, reason: DEAD_LETTER_REASON },
    ]);
    expect(status.failuresByKind).toEqual([{ kind: "Not processed", rows: 2 }]);
  });

  it("leaves rows that were processed alone, and a finished import as it is", async () => {
    const { importId, messages } = await prepareImport(alice, validLines(2, customers, names));
    await deliver(messages);
    await deliver(messages, { queue: importDlq() });
    expect(await statusOf(alice, importId)).toMatchObject({ status: "finished", imported: 2, failed: 0 });
  });

  it("re-checks the user too: a removed user's dead batch refuses the import instead", async () => {
    const erin = await joinA("admin", "Erin");
    const { importId, messages } = await prepareImport(erin, validLines(2, customers, names));
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(erin.userId, alice.orgId).run();
    await deliver(messages, { queue: importDlq() });
    expect(await statusOf(erin, importId)).toMatchObject({ status: "refused", imported: 0, failed: 0, notProcessed: 2 });
  });
});
