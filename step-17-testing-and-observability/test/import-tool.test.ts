import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { bulkImportOrdersHandler } from "../src/tools/bulk-import-orders";
import { MAX_LISTED_FAILURES } from "../src/tools/get-import-status";
import { copyDemoCompany } from "../scripts/lib/seed";
import { callError, callOk, inOwnerTransaction } from "./companies";
import { HEADER, type Importer, contextOf, deliver, orderCount, prepareImport, validLines } from "./imports";
import { claimsOf, connect } from "./oauth";
import { readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// Step 12, prompts 4 and 6: bulk_import_orders and get_import_status through
// /mcp, as signed-in users. One test runs an import end to end through
// Miniflare's real queue (producer -> queue -> consumer), like production.

type Started = { importId: string; status: string; totalRows: number; batches: number; label: string | null; nextStep: string };
type Status = {
  importId: string;
  status: string;
  finished: boolean;
  totalRows: number;
  imported: number;
  failed: number;
  notProcessed: number;
  failures: Array<{ row: number; reason: string }>;
  moreFailures: number;
  failuresByKind: Array<{ kind: string; rows: number }>;
};

let admin: Importer;
let member: Importer;
let customers: string[];
let names: string[];

beforeAll(async () => {
  const alice = await connect({ name: "Alice" });
  const orgId = String(claimsOf(alice.accessToken).org_id);
  await inOwnerTransaction(async (client) => void (await copyDemoCompany(client, orgId)));
  const bobEmail = `bob-${crypto.randomUUID()}@example.com`;
  const bobFirst = await connect({ name: "Bob", email: bobEmail });
  await auth.api.addMember({ body: { userId: bobFirst.userId, role: "member", organizationId: orgId } });
  const bob = await connect({ email: bobEmail, existing: true, chooseCompany: orgId });
  admin = { token: alice.accessToken, ...sharedTenant(orgId), userId: alice.userId };
  member = { token: bob.accessToken, ...sharedTenant(orgId), userId: bob.userId };
  [customers, names] = await readAsOwner(orgId, async (q) => [
    (await q<{ email: string }>("SELECT cu.email FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 3")).map((c) => c.email),
    (await q<{ name: string }>("SELECT p.name FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 3")).map((p) => p.name),
  ]);
}, 120_000);

const csv = (lines: string[]) => [HEADER, ...lines].join("\n");

describe("bulk_import_orders", () => {
  it("runs end to end through the real queue: queued at once, then finished with the bad rows reported", async () => {
    const before = await orderCount(admin.orgId);
    const { data, text } = await callOk<Started>(
      "bulk_import_orders",
      {
        csv: csv([
          `2026-12-01,${customers[0]},"${names[0]}",2`,
          `2026-12-01,${customers[1]},"Golden hammer",1`,
          `2026-12-02,${customers[2]},"${names[1]}",many`,
          `2026-12-03,${customers[0]},"${names[2]}",4`,
        ]),
        label: "december.csv",
      },
      admin,
    );
    // It returns before anything is written.
    expect(data).toMatchObject({ status: "queued", totalRows: 4, batches: 1, label: "december.csv" });
    expect(text).toMatch(/^Import [0-9a-f-]{36} \("december\.csv"\) queued: 4 rows in 1 batch\. Nothing is imported yet\./);

    // Ask get_import_status until the consumer (run by Miniflare) has finished it.
    let status: Status | undefined;
    for (let i = 0; i < 60 && !status?.finished; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 1_000));
      status = (await callOk<Status>("get_import_status", { importId: data.importId }, admin)).data;
    }
    expect(status).toMatchObject({ status: "finished", finished: true, imported: 2, failed: 2, notProcessed: 0 });
    expect(status!.failures.map((f) => f.row)).toEqual([3, 4]);
    expect(await orderCount(admin.orgId)).toBe(before + 2);

    // With no importId it shows the newest; the text names the failed rows.
    const { text: summary } = await callOk<Status>("get_import_status", {}, admin);
    expect(summary).toMatch(/^Import "december\.csv" \([0-9a-f-]{36}\) is finished: 2 of 4 rows imported, 2 failed\. Failed rows: Row 3: Unknown product: .* Row 4: Bad quantity: /);
  }, 90_000);

  it("refuses a CSV with a bad header, saying what the columns are, and records nothing", async () => {
    const message = await callError("bulk_import_orders", { csv: "date,email,item,qty\n2026-12-01,a@b.co,P,1" }, admin);
    expect(message).toMatch(/^The header \(line 1\) has unknown columns "date", "email", "item", "qty"; missing columns order_date, customer_email, product, quantity\./);
    expect(message).toContain("Fix the CSV and call bulk_import_orders again.");
  });

  it("is for admins only: a member is refused and nothing is recorded", async () => {
    const message = await callError("bulk_import_orders", { csv: csv(validLines(1, customers, names)) }, member);
    expect(message).toMatch(/^Only company admins can import orders/);
    const imports = await readAsOwner(admin.orgId, async (q) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM imports AS i WHERE i.org_id = $1 AND i.started_by = $2", [member.userId]))[0]!.n);
    expect(imports).toBe(0);
  });

  it("re-checks the role right before recording: an admin removed after /mcp let them in is refused", async () => {
    const carol = await connect({ name: "Carol" });
    await auth.api.addMember({ body: { userId: carol.userId, role: "admin", organizationId: admin.orgId } });
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(carol.userId, admin.orgId).run();
    const result = await bulkImportOrdersHandler(contextOf({ ...admin, userId: carol.userId }))({ csv: csv(validLines(1, customers, names)) });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Only company admins can import orders/) }] });
  });

  it("marks the import failed, with a reason, if its batches can't be queued", async () => {
    const brokenQueue = { send: async () => {}, sendBatch: async () => { throw new Error("queue unavailable"); } } as unknown as Queue;
    const result = await bulkImportOrdersHandler(contextOf(admin), brokenQueue)({ csv: csv(validLines(2, customers, names)) });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/couldn't be queued, so it was stopped/) }] });
    const { data } = await callOk<Status & { reason: string }>("get_import_status", {}, admin);
    expect(data).toMatchObject({ status: "failed", finished: true, imported: 0, notProcessed: 2, reason: expect.stringMatching(/couldn't be queued/) });
  });
});

describe("get_import_status", () => {
  it("shows only the signed-in user's own imports: another member of the same company can't see them", async () => {
    const { importId } = await prepareImport(admin, validLines(1, customers, names));
    await callOk("get_import_status", { importId }, admin);
    const message = await callError("get_import_status", { importId }, member);
    expect(message).toBe(`No import with the ID ${importId} among your imports in this company. Check the ID bulk_import_orders returned, or leave importId out for your newest import.`);
    expect(await callError("get_import_status", {}, member)).toMatch(/^You haven't started any order imports in this company yet\./);
  });

  it("stays small when many rows fail: the first ten with reasons, the rest counted by kind", async () => {
    const bad = [
      ...Array.from({ length: 8 }, (_, i) => `2026-12-01,${customers[0]},"No such product ${i}",1`),
      ...Array.from({ length: 6 }, () => `2026-12-01,${customers[0]},"${names[0]}",0`),
      `2026-13-45,${customers[0]},"${names[0]}",1`,
    ];
    const { importId, messages } = await prepareImport(admin, [...validLines(2, customers, names), ...bad]);
    await deliver(messages);
    const { data, text } = await callOk<Status>("get_import_status", { importId }, admin);
    expect(data).toMatchObject({ imported: 2, failed: 15, moreFailures: 15 - MAX_LISTED_FAILURES });
    expect(data.failures).toHaveLength(MAX_LISTED_FAILURES);
    expect(data.failures[0]!.row).toBe(4);
    expect(data.failuresByKind).toEqual([
      { kind: "Unknown product", rows: 8 },
      { kind: "Bad quantity", rows: 6 },
      { kind: "Bad date", rows: 1 },
    ]);
    expect(text).toContain("…and 5 more failed rows (Unknown product: 8, Bad quantity: 6, Bad date: 1).");
    expect(text.length).toBeLessThan(2_500);
  });
});
