import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { ownerClient } from "./owner-db";
import { sharedTenant } from "./tenants";

// Two roles (migration 0005, book lessons 19.8 to 19.10):
//  - neondb_owner runs migrations and owns the schema;
//  - mcp_connector is the only role the Worker uses. It may read the business
//    tables and add orders, and nothing else, and it has no BYPASSRLS, so the
//    row-level security policies always apply to it.
// These read the catalog as the owner, so they check what the database itself
// will allow, not what the code happens to do today.

const CONNECTOR = "mcp_connector";
const ALPHA = sharedTenant("org_alpha");

/** Every right the connector should have, and nothing more. */
const EXPECTED_RIGHTS: Record<string, string[]> = {
  // Step 20: the plans catalog is read-only; a company's plan row is written only by the
  // Stripe webhook (never deleted); checkout sessions are recorded and then only their
  // status columns change (column grants); processed Stripe events are append-only.
  "public.billing_checkout_sessions": ["INSERT", "SELECT"],
  "public.billing_events": ["INSERT", "SELECT"],
  "public.billing_plans": ["SELECT"],
  "public.categories": ["SELECT"],
  "public.company_plans": ["INSERT", "SELECT", "UPDATE"],
  // Step 7: a company's own settings row may be read, created and changed (never deleted).
  "public.company_settings": ["INSERT", "SELECT", "UPDATE"],
  // Step 10: the company's playbook row, read, created and changed like its settings (never deleted).
  "public.company_playbooks": ["INSERT", "SELECT", "UPDATE"],
  "public.customers": ["SELECT"],
  // Step 15: the events outbox is append-only: events are added and read, never changed or deleted.
  "public.events": ["INSERT", "SELECT"],
  // Step 12: imports are read and added; their progress columns may change (column
  // grants, checked below; has_table_privilege counts table-wide rights only).
  "public.import_rows": ["INSERT", "SELECT"],
  "public.imports": ["INSERT", "SELECT"],
  "public.order_items": ["INSERT", "SELECT"],
  "public.orders": ["INSERT", "SELECT"],
  // Step 8: add_policy_document upserts a document and replaces its passages.
  // Documents are never deleted; passages are deleted only to be replaced.
  "public.policy_documents": ["INSERT", "SELECT", "UPDATE"],
  "public.policy_passages": ["DELETE", "INSERT", "SELECT"],
  "public.products": ["SELECT"],
  // Step 13: reports are read and added; only a run's progress and result may change (column grants, below).
  "public.reports": ["INSERT", "SELECT"],
  "staging.flat_sales": ["SELECT"],
};
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"];

async function asOwner<T>(work: (query: <R>(sql: string, params?: unknown[]) => Promise<R[]>) => Promise<T>): Promise<T> {
  const client = await ownerClient();
  try {
    return await work(async (sql, params = []) => (await client.query(sql, params)).rows);
  } finally {
    await client.end();
  }
}

/** Run `sql` as the connector, in a writable transaction, and return its Postgres error code. */
async function connectorErrorCode(sql: string): Promise<string | undefined> {
  return forTenant(ALPHA, (_query, catalog) => catalog(sql), { write: true }).then(
    () => undefined,
    (error: { code?: string }) => error.code,
  );
}

describe("the connector role the Worker uses", () => {
  it("has no BYPASSRLS, so row-level security can never be skipped", async () => {
    const [role] = await asOwner((query) =>
      query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [CONNECTOR]),
    );
    // The one check this step's README asks for: it must fail if this is ever true.
    expect(role, "mcp_connector should exist (migration 0005)").toBeDefined();
    expect(role!.rolbypassrls).toBe(false);
  });

  it("has no other admin attribute and belongs to no role it could borrow rights from", async () => {
    const [role] = await asOwner((query) =>
      query(
        `SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolinherit, rolcanlogin,
                ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                       WHERE m.member = r.oid ORDER BY 1) AS member_of
           FROM pg_roles r WHERE rolname = $1`,
        [CONNECTOR],
      ),
    );
    expect(role).toEqual({
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolinherit: false,
      rolcanlogin: true,
      member_of: [], // in particular, not neon_superuser, which has BYPASSRLS
    });
  });

  it("has exactly the table rights the tools need, on every table in public and staging", async () => {
    const rows = await asOwner((query) =>
      query<{ table_name: string; privilege: string }>(
        `SELECT n.nspname || '.' || c.relname AS table_name, p.privilege
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN unnest($2::text[]) AS p(privilege)
          WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p', 'v', 'm')
            AND has_table_privilege($1, c.oid, p.privilege)
          ORDER BY 1, 2`,
        [CONNECTOR, PRIVILEGES],
      ),
    );
    const granted: Record<string, string[]> = {};
    for (const { table_name, privilege } of rows) (granted[table_name] ??= []).push(privilege);
    expect(granted).toEqual(EXPECTED_RIGHTS);
  });

  it("can't create anything in either schema, or in the database", async () => {
    const [rights] = await asOwner((query) =>
      query(
        `SELECT has_schema_privilege($1, 'public', 'CREATE') AS create_in_public,
                has_schema_privilege($1, 'staging', 'CREATE') AS create_in_staging,
                has_database_privilege($1, current_database(), 'CREATE') AS create_schemas`,
        [CONNECTOR],
      ),
    );
    expect(rights).toEqual({ create_in_public: false, create_in_staging: false, create_schemas: false });
  });

  it("is refused by Postgres when it tries to change the schema", async () => {
    expect(await connectorErrorCode("CREATE TABLE public.not_allowed (id integer)")).toBe("42501");
    expect(await connectorErrorCode("ALTER TABLE public.orders ADD COLUMN not_allowed integer")).toBe("42501");
    expect(await connectorErrorCode("DROP TABLE public.order_items")).toBe("42501");
  });

  it("can't read the migration history or the migrations' own staging tables", async () => {
    expect(await connectorErrorCode("SELECT * FROM public.schema_migrations")).toBe("42501");
    expect(await connectorErrorCode("SELECT * FROM staging.sales_1nf")).toBe("42501");
  });

  it("may change only an import's progress columns, never who started it, its company or its size", async () => {
    const columns = await asOwner((query) =>
      query<{ column_name: string }>(
        `SELECT a.attname AS column_name
           FROM pg_attribute a
          WHERE a.attrelid = 'public.imports'::regclass AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE')
          ORDER BY 1`,
        [CONNECTOR],
      ),
    );
    expect(columns.map((c) => c.column_name)).toEqual(["finished_at", "reason", "status", "updated_at"]);
    expect(await connectorErrorCode("UPDATE public.imports SET started_by = 'someone_else'")).toBe("42501");
    expect(await connectorErrorCode("UPDATE public.imports SET org_id = 'org_beta'")).toBe("42501");
    expect(await connectorErrorCode("DELETE FROM public.import_rows")).toBe("42501");
    expect(await connectorErrorCode("UPDATE public.import_rows SET outcome = 'imported'")).toBe("42501");
  });

  it("may change only a report's progress and result, never its company, who started it or its year", async () => {
    const columns = await asOwner((query) =>
      query<{ column_name: string }>(
        `SELECT a.attname AS column_name
           FROM pg_attribute a
          WHERE a.attrelid = 'public.reports'::regclass AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE')
          ORDER BY 1`,
        [CONNECTOR],
      ),
    );
    expect(columns.map((c) => c.column_name)).toEqual(["approved_by", "finished_at", "orders_read", "pages_read", "reason", "stage", "summary", "updated_at"]);
    expect(await connectorErrorCode("UPDATE public.reports SET started_by = 'someone_else'")).toBe("42501");
    expect(await connectorErrorCode("UPDATE public.reports SET org_id = 'org_beta'")).toBe("42501");
    expect(await connectorErrorCode("UPDATE public.reports SET year = 2001")).toBe("42501");
    expect(await connectorErrorCode("DELETE FROM public.reports")).toBe("42501");
  });

  it("can't update, delete or empty business rows", async () => {
    expect(await connectorErrorCode("UPDATE public.products SET list_price = 0")).toBe("42501");
    expect(await connectorErrorCode("DELETE FROM public.orders")).toBe("42501");
    expect(await connectorErrorCode("TRUNCATE public.orders")).toBe("42501");
  });
});

describe("TRUNCATE (which row-level security doesn't cover)", () => {
  it("is allowed to neither role on any business table", async () => {
    const rows = await asOwner((query) =>
      query<{ table_name: string; role: string }>(
        `SELECT DISTINCT n.nspname || '.' || c.relname AS table_name, r.role
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
           CROSS JOIN (VALUES (current_user::text), ($1::text)) AS r(role)
          WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
            AND has_table_privilege(r.role, c.oid, 'TRUNCATE')`,
        [CONNECTOR],
      ),
    );
    expect(rows).toEqual([]);
  });
});
