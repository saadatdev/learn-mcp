import { describe, expect, it } from "vitest";
import { DEMO_ORG_ID } from "../scripts/lib/seed";
import { forTenant } from "../src/db/client";
import { ownerClient } from "./owner-db";
import { sharedTenant } from "./tenants";

// forTenant() sets the company for exactly one transaction (book lesson 19.9).
// Hyperdrive and Neon's pooler hand the same server connection to one request
// after another, so anything set for the whole session would be inherited by
// the next caller, who may be another company.

const ALPHA = sharedTenant("org_alpha");
const READ_TENANT = "SELECT current_setting('app.tenant_id', true) AS tenant";

describe("forTenant", () => {
  it("sets app.tenant_id to the company from the token, inside the transaction", async () => {
    const tenant = await forTenant(ALPHA, async (_query, catalog) => (await catalog<{ tenant: string }>(READ_TENANT))[0]!.tenant);
    expect(tenant).toBe("org_alpha");
  });

  it("refuses a missing or malformed company before it connects", async () => {
    // An unreachable database: if forTenant tried to connect, the error would be a connection error instead.
    const nowhere = { connectionString: "postgresql://nobody:nothing@127.0.0.1:1/nowhere" };
    for (const orgId of ["", "org alpha", "org';--", "x".repeat(65)]) {
      await expect(forTenant(sharedTenant(orgId), () => Promise.resolve(), nowhere)).rejects.toThrow(/verified token/);
    }
  });

  it("undoes every write when the work fails, so a tool never half-succeeds", async () => {
    const orderNo = `TEST-ROLLBACK-${Date.now()}`;
    await expect(
      forTenant(
        sharedTenant(DEMO_ORG_ID),
        async (query) => {
          await query("INSERT INTO public.orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, 1, DATE '2026-12-01')", [orderNo]);
          throw new Error("a later step failed");
        },
        { write: true },
      ),
    ).rejects.toThrow("a later step failed");

    const client = await ownerClient();
    try {
      const { rowCount } = await client.query("SELECT FROM public.orders WHERE order_no = $1", [orderNo]);
      expect(rowCount).toBe(0);
    } finally {
      await client.end();
    }
  });
});

describe("why the company is set per transaction, on one pooled connection", () => {
  // One connection, several transactions in a row: what a pool does.
  it("forgets a transaction-local setting at COMMIT, so the next caller starts with no company", async () => {
    const client = await ownerClient();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org_alpha"]);
      expect((await client.query(READ_TENANT)).rows[0].tenant).toBe("org_alpha");
      await client.query("COMMIT");

      // Empty, not org_alpha. No row has an empty org_id (a CHECK forbids it),
      // so a policy comparing org_id with this matches nothing: it fails closed.
      expect((await client.query(READ_TENANT)).rows[0].tenant || null).toBeNull();
    } finally {
      await client.end();
    }
  });

  it("would leak a session-level setting into the next transaction (the bug forTenant avoids)", async () => {
    const client = await ownerClient();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, false)", ["org_alpha"]); // false = whole session
      await client.query("COMMIT");

      // The next request on this connection, for any company, still sees org_alpha.
      await client.query("BEGIN");
      expect((await client.query(READ_TENANT)).rows[0].tenant).toBe("org_alpha");
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  });
});
