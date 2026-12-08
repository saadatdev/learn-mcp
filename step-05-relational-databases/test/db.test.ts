import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { newClient, readForCompany, withReadOnlyTransaction } from "../src/db/client";

// The Worker's connection to Neon, run inside the Workers runtime against the
// real test branch (step-05-test): pg over Cloudflare's TCP sockets, TLS and
// all. These would pass against a mock and still fail in production, which is
// why they use a real database.

describe("connecting to Neon from the Worker", () => {
  it("runs queries in a READ ONLY transaction with a statement timeout", async () => {
    const settings = await withReadOnlyTransaction(async (client) => {
      const { rows } = await client.query<{ read_only: string; timeout: string; version: string }>(
        `SELECT current_setting('transaction_read_only') AS read_only,
                current_setting('statement_timeout') AS timeout,
                current_setting('server_version') AS version`,
      );
      return rows[0]!;
    });
    expect(settings.read_only).toBe("on");
    expect(settings.timeout).toBe("5s");
    expect(Number.parseInt(settings.version, 10)).toBeGreaterThanOrEqual(15);
  });

  it("lets Postgres refuse any write, so a read-only tool can never change data", async () => {
    await expect(
      withReadOnlyTransaction((client) => client.query("CREATE TABLE public.must_not_exist (id integer)")),
    ).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction

    const exists = await withReadOnlyTransaction(
      async (client) => (await client.query<{ found: boolean }>(`SELECT to_regclass('public.must_not_exist') IS NOT NULL AS found`)).rows[0]!.found,
    );
    expect(exists).toBe(false);
  });

  it("always binds the caller's company as $1, ahead of the query's own parameters", async () => {
    const row = await readForCompany({ orgId: "org_alpha" }, async (query) => {
      const rows = await query<{ org_id: string; n: number }>("SELECT $1::text AS org_id, $2::int AS n", [7]);
      return rows[0]!;
    });
    expect(row).toEqual({ org_id: "org_alpha", n: 7 });
  });

  it("logs a dropped connection instead of crashing the request", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = newClient(env.DATABASE_URL);
    expect(client.listenerCount("error")).toBe(1);
    // What pg does when Neon closes an idle connection. Without a listener this would throw.
    expect(() => client.emit("error", Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" }))).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"event":"db_connection_error"'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"code":"57P01"'));
    log.mockRestore();
  });

  it("fails cleanly when the database can't be reached, without echoing the password", async () => {
    const error: unknown = await withReadOnlyTransaction(
      () => Promise.resolve("never reached"),
      "postgresql://someone:not-a-real-password@127.0.0.1:1/nowhere",
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain("not-a-real-password");
  });
});

describe("channel binding (the channel_binding=require in Neon's connection strings)", () => {
  it("is ignored by pg when it is only in the URL, so the Worker connects with plain SCRAM over TLS", () => {
    const url = new URL(env.DATABASE_URL);
    url.searchParams.set("channel_binding", "require");
    // pg reads channel binding from its enableChannelBinding option only, never from the URL.
    const client = newClient(url.href) as Client & { enableChannelBinding: boolean };
    expect(client.enableChannelBinding).toBe(false);
  });

  it("can't be turned on inside the Workers runtime: Workers' TLS sockets don't expose the server certificate", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = new Client({ connectionString: env.DATABASE_URL, enableChannelBinding: true, connectionTimeoutMillis: 5_000 });
    client.on("error", () => {});
    // Neon offers SCRAM-SHA-256-PLUS, pg picks it, and then needs getPeerCertificate(),
    // which pg-cloudflare's socket doesn't have. (In Node, the migration scripts can use it.)
    await expect(client.connect()).rejects.toThrow(/SCRAM-SHA-256-PLUS requires a certificate/);
    await client.end().catch(() => {});
    log.mockRestore();
  });
});
