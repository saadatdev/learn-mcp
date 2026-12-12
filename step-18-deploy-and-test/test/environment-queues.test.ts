import { beforeAll, describe, expect, it } from "vitest";
import { ENVIRONMENTS } from "../environments";
import { importQueue } from "../src/imports/messages";
import { userWithCompany } from "./companies";
import { type Importer, deliver, orderCount, prepareImport, statusOf, validLines } from "./imports";
import { claimsOf } from "./oauth";
import { readAsOwner } from "./owner-db";

// Step 18: a Worker consumes only its OWN environment's queues. If a batch from
// another environment's queue ever reached production (a mis-set consumer, a
// copied config), it must touch no data: it is left on its queue for a fixed
// deploy, never processed with production's databases. The Worker under test
// is production-shaped (mode "test"), so staging's queues are "the other one".

let alice: Importer;
let customers: string[];
let products: string[];

beforeAll(async () => {
  const company = await userWithCompany(true);
  alice = { ...company, userId: String(claimsOf(company.token).sub) };
  [customers, products] = await readAsOwner(alice.orgId, async (q) => [
    (await q<{ email: string }>("SELECT cu.email FROM customers AS cu WHERE cu.org_id = $1 ORDER BY cu.customer_id LIMIT 2")).map((c) => c.email),
    (await q<{ name: string }>("SELECT p.name FROM products AS p WHERE p.org_id = $1 ORDER BY p.product_id LIMIT 2")).map((p) => p.name),
  ]);
}, 120_000);

describe("a batch from another environment's queue", () => {
  for (const [label, queue] of [
    ["staging's order-imports queue", ENVIRONMENTS.staging.queues.orderImports],
    ["staging's order-imports dead-letter queue", ENVIRONMENTS.staging.queues.orderImportsDlq],
    ["staging's events queue", ENVIRONMENTS.staging.queues.events],
    ["step 17's order-imports queue", "learn-mcp-step-17-order-imports"],
  ] as const) {
    it(`is refused by production without touching data: ${label}`, async () => {
      const before = await orderCount(alice.orgId);
      // A perfectly valid message for a real company: only the queue is wrong.
      const { importId, messages } = await prepareImport(alice, validLines(3, customers, products));
      const { result } = await deliver(messages, { queue });
      // Left on its queue (retried later), never acknowledged as done.
      expect(result.explicitAcks).toEqual([]);
      expect(result.retryBatch.retry).toBe(true);
      expect(await orderCount(alice.orgId)).toBe(before);
      expect((await statusOf(alice, importId)).status).toBe("queued");
    });
  }

  it("while the same message on production's own queue is imported (the control)", async () => {
    const before = await orderCount(alice.orgId);
    const { importId, messages } = await prepareImport(alice, validLines(3, customers, products));
    const { ids, result } = await deliver(messages, { queue: importQueue() });
    expect(result.explicitAcks).toEqual(ids);
    expect(await orderCount(alice.orgId)).toBe(before + 3);
    expect((await statusOf(alice, importId)).status).toBe("finished");
  });
});
