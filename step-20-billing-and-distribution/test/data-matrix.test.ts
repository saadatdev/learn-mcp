import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, newClient } from "../src/db/client";
import { QUESTION_NAMES } from "../src/sales/questions";
import type { TenantRoute } from "../src/db/client";
import { type TestCompany, callError, callOk } from "./companies";
import { sharedTenant } from "./tenants";
import { callTool } from "./mcp";
import { A_POLICY_QUESTION, A_PRODUCT_REQUEST, A_REPORT, B_DOCUMENT, B_IMPORT, type MatrixCompanies, matrixCompanies, mentionsA } from "./matrix-companies";
import { ownerClient } from "./owner-db";

// The data matrix (book lesson 19.12): act as one company against every
// business table and every tool, and check it gets exactly its own rows,
// nothing of anyone else's, and nothing at all when no company is set.
//
// What this matrix can and can't catch is recorded in NOTES.md:
//  - a policy whose WITH CHECK is true: caught (policy rows and write probes);
//  - a query run outside forTenant(): caught (A sees nothing of its own);
//  - a query that forgets "org_id = $1": NOT caught, because row-level
//    security still hides the other company's rows. test/query-check.test.ts
//    and test/sales-sql.test.ts catch that one.

const CONNECTOR = "mcp_connector";
const POLICY_EXPRESSION = "(org_id = current_setting('app.tenant_id'::text, true))";

/** Every table with an org_id column. A new one must be added here, and gets checked. */
const BUSINESS_TABLES = [
  // Step 20: billing (migration 0016). billing_plans has no org_id: it is the same for every company.
  "public.billing_checkout_sessions",
  "public.billing_events",
  "public.categories",
  "public.company_plans",
  "public.company_playbooks",
  "public.company_settings",
  "public.customers",
  "public.events",
  "public.import_rows",
  "public.imports",
  "public.order_items",
  "public.orders",
  "public.policy_documents",
  "public.policy_passages",
  "public.products",
  "public.reports",
  "staging.flat_sales",
  "staging.order_lines_2nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.sales_1nf",
] as const;
type Table = (typeof BUSINESS_TABLES)[number];

/**
 * Step 20: the one table with a second policy. The Stripe webhook arrives with
 * no company, so it finds the company from a checkout session or subscription
 * ID: stripe_lookup shows, for SELECT only, the rows holding exactly the ID in
 * app.billing_lookup (set only by src/db/client.ts, lookupBillingCompany).
 * With neither setting, it shows nothing (the "no company" check below).
 */
const STRIPE_LOOKUP_EXPRESSION =
  "((current_setting('app.billing_lookup'::text, true) IS NOT NULL) AND (current_setting('app.billing_lookup'::text, true) <> ''::text) AND " +
  "((session_id = current_setting('app.billing_lookup'::text, true)) OR (stripe_subscription_id = current_setting('app.billing_lookup'::text, true))))";
const EXTRA_POLICIES: Partial<Record<Table, Array<{ name: string; cmd: string; roles: string[]; using: string | null; check: string | null }>>> = {
  "public.billing_checkout_sessions": [{ name: "stripe_lookup", cmd: "SELECT", roles: ["public"], using: STRIPE_LOOKUP_EXPRESSION, check: null }],
};

type TableFacts = {
  name: string;
  enabled: boolean;
  forced: boolean;
  can_read: boolean;
  can_insert: boolean;
  policies: Array<{ name: string; cmd: string; roles: string[]; using: string | null; check: string | null }>;
};

let companies: MatrixCompanies;
let facts: Map<string, TableFacts>;
/** How many rows each company owns in each table, counted as the owner (who bypasses row-level security). */
let ownerCounts: Map<string, Record<string, number>>;
/** For the write probes: one of B's customers, and one of B's orders with a product it doesn't contain yet. */
let bRefs: { customer_id: number; order_id: number; product_id: number };

async function asOwner<T>(work: (client: Awaited<ReturnType<typeof ownerClient>>) => Promise<T>): Promise<T> {
  const client = await ownerClient();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Run `sql` as the connector for `company`, and report the rows or the Postgres error code. */
async function asConnector(company: TestCompany, sql: string): Promise<{ rows: Array<Record<string, unknown>> } | { code: string }> {
  return forTenant(company, (_query, catalog) => catalog(sql)).then(
    (rows) => ({ rows }),
    (error: { code?: string }) => ({ code: error.code ?? "?" }),
  );
}

/** Run `sql` as the connector with NO company set: straight on a connection, outside forTenant(). */
async function asConnectorWithoutCompany(sql: string): Promise<{ rows: Array<Record<string, unknown>> } | { code: string }> {
  const client = newClient(env.HYPERDRIVE.connectionString);
  try {
    await client.connect();
    await client.query("BEGIN TRANSACTION READ ONLY");
    return { rows: (await client.query(sql)).rows };
  } catch (error) {
    return { code: (error as { code?: string }).code ?? "?" };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

/**
 * Try one INSERT as the connector acting for `actingAs`, then always roll it
 * back (by throwing), so a probe never leaves rows behind even when a planted
 * bug lets it through. Returns "written" or the Postgres error code.
 */
async function probeInsert(actingAs: TenantRoute, sql: string, params: unknown[]): Promise<string> {
  const rolledBack = new Error("probe: roll back");
  return forTenant(
    actingAs,
    async (_query, catalog) => {
      await catalog(sql, params);
      throw rolledBack;
    },
    { write: true },
  ).then(
    () => "written",
    (error: { code?: string }) => (error === rolledBack ? "written" : (error.code ?? "?")),
  );
}

/** INSERT statements for the tables the connector may write. A new writable table needs one here. */
const WRITE_PROBES: Partial<Record<Table, (orgId: string) => [string, unknown[]]>> = {
  // Only A has a settings row, so B may still write its own.
  "public.company_settings": (orgId) => ["INSERT INTO public.company_settings (org_id, updated_by) VALUES ($1, 'probe')", [orgId]],
  // Step 20. The matrix companies have no plan row, checkout session or Stripe event of their own.
  "public.company_plans": (orgId) => ["INSERT INTO public.company_plans (org_id, plan_id, updated_by) VALUES ($1, 'pro', 'probe')", [orgId]],
  "public.billing_checkout_sessions": (orgId) => [
    "INSERT INTO public.billing_checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, 'cs_test_matrix_probe', 'pro', 'probe')",
    [orgId],
  ],
  "public.billing_events": (orgId) => [
    "INSERT INTO public.billing_events (org_id, event_id, type, event_created, outcome) VALUES ($1, 'evt_matrix_probe', 'probe', now(), 'ignored')",
    [orgId],
  ],
  // Step 10. Likewise only A has a playbook.
  "public.company_playbooks": (orgId) => ["INSERT INTO public.company_playbooks (org_id, updated_by) VALUES ($1, 'probe')", [orgId]],
  "public.orders": (orgId) => [
    "INSERT INTO public.orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'MX-PROBE', $2, '2026-12-01')",
    [orgId, bRefs.customer_id],
  ],
  // Step 8. B has a document of its own (matrix-companies.ts), so B may add a passage to it.
  "public.policy_documents": (orgId) => ["INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'probe', 'Probe', 'probe')", [orgId]],
  "public.policy_passages": (orgId) => [
    `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     VALUES ($1, '${B_DOCUMENT}', 999, 'probe', array_fill(0.5, ARRAY[1024])::vector, 'probe')`,
    [orgId],
  ],
  // Step 12. B has an import of its own (matrix-companies.ts), so B may add a row outcome to it.
  "public.imports": (orgId) => [
    "INSERT INTO public.imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, gen_random_uuid(), 'probe', 1, 1)",
    [orgId],
  ],
  "public.import_rows": (orgId) => [
    `INSERT INTO public.import_rows (org_id, import_id, row_no, outcome, reason) VALUES ($1, '${B_IMPORT}', 999, 'failed', 'Probe: probe.')`,
    [orgId],
  ],
  // Step 15. An outbox event needs nothing of B's.
  "public.events": (orgId) => [
    "INSERT INTO public.events (org_id, event_id, name, data) VALUES ($1, gen_random_uuid(), 'order.created', '{}'::jsonb)",
    [orgId],
  ],
  // Step 13. A new report row needs nothing of B's.
  "public.reports": (orgId) => ["INSERT INTO public.reports (org_id, report_id, started_by, year) VALUES ($1, gen_random_uuid(), 'probe', 2026)", [orgId]],
  "public.order_items": (orgId) => [
    "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 1)",
    [orgId, bRefs.order_id, bRefs.product_id],
  ],
};

beforeAll(async () => {
  companies = await matrixCompanies();
  const { a, b, c } = companies;
  await asOwner(async (client) => {
    const { rows } = await client.query<TableFacts>(
      `SELECT n.nspname || '.' || c.relname AS name,
              c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              has_table_privilege($1, c.oid, 'SELECT') AS can_read,
              has_table_privilege($1, c.oid, 'INSERT') AS can_insert,
              coalesce((SELECT json_agg(json_build_object('name', p.policyname, 'cmd', p.cmd, 'roles', p.roles,
                                                          'using', p.qual, 'check', p.with_check))
                          FROM pg_policies AS p WHERE p.schemaname = n.nspname AND p.tablename = c.relname), '[]') AS policies
         FROM pg_class AS c
         JOIN pg_namespace AS n ON n.oid = c.relnamespace
         JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
        WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
        ORDER BY 1`,
      [CONNECTOR],
    );
    facts = new Map(rows.map((row) => [row.name, row]));

    ownerCounts = new Map();
    for (const table of BUSINESS_TABLES) {
      const counts = await client.query<{ org_id: string; n: number }>(
        `SELECT t.org_id, count(*)::int AS n FROM ${table} AS t WHERE t.org_id = ANY($1::text[]) GROUP BY t.org_id`,
        [[a.orgId, b.orgId, c.orgId]],
      );
      ownerCounts.set(table, Object.fromEntries(counts.rows.map((r) => [r.org_id, r.n])));
    }

    const { rows: refs } = await client.query<typeof bRefs>(
      `SELECT (SELECT min(cu.customer_id) FROM customers AS cu WHERE cu.org_id = $1) AS customer_id,
              o.order_id, p.product_id
         FROM orders AS o CROSS JOIN products AS p
        WHERE o.org_id = $1 AND p.org_id = $1
          AND NOT EXISTS (SELECT 1 FROM order_items AS i WHERE i.org_id = $1 AND i.order_id = o.order_id AND i.product_id = p.product_id)
        ORDER BY o.order_id, p.product_id LIMIT 1`,
      [b.orgId],
    );
    bRefs = refs[0]!;
  });
}, 120_000);

describe("data matrix: every business table", () => {
  it("knows every table with an org_id column (a new table must be added to the matrix)", () => {
    expect([...facts.keys()]).toEqual([...BUSINESS_TABLES]);
  });

  it.each(BUSINESS_TABLES)("%s: row-level security is on and forced, with the one tenant policy", (table) => {
    const t = facts.get(table)!;
    expect({ enabled: t.enabled, forced: t.forced }).toEqual({ enabled: true, forced: true });
    const expected = [
      { name: "tenant_isolation", cmd: "ALL", roles: ["public"], using: POLICY_EXPRESSION, check: POLICY_EXPRESSION },
      ...(EXTRA_POLICIES[table] ?? []),
    ];
    const byName = (x: { name: string }, y: { name: string }) => x.name.localeCompare(y.name);
    expect([...t.policies].sort(byName)).toEqual(expected.sort(byName));
  });

  it.each(BUSINESS_TABLES)("%s: A sees exactly its own rows, B none of A's, and no company sees nothing", async (table) => {
    const { a, b } = companies;
    // No WHERE clause on purpose: only row-level security decides what comes back.
    const sql = `SELECT t.org_id, count(*)::int AS n FROM ${table} AS t GROUP BY t.org_id ORDER BY 1`;
    const [asA, asB, none] = await Promise.all([asConnector(a, sql), asConnector(b, sql), asConnectorWithoutCompany(sql)]);
    const own = (company: TestCompany) => {
      const n = ownerCounts.get(table)![company.orgId] ?? 0;
      return { rows: n ? [{ org_id: company.orgId, n }] : [] };
    };

    if (!facts.get(table)!.can_read) {
      // The migrations' own staging tables: the connector has no SELECT right at all.
      expect({ asA, asB, none }).toEqual({ asA: { code: "42501" }, asB: { code: "42501" }, none: { code: "42501" } });
      return;
    }
    expect({ asA, asB, none }).toEqual({ asA: own(a), asB: own(b), none: { rows: [] } });
  });

  it.each(BUSINESS_TABLES)("%s: A can't write a row for B (and can for itself, if it may write at all)", async (table) => {
    const { a, b } = companies;
    const t = facts.get(table)!;
    const probe = WRITE_PROBES[table];
    if (!t.can_insert) {
      expect(probe, `${table} has no INSERT right, so it needs no probe`).toBeUndefined();
      return;
    }
    expect(probe, `the connector may INSERT into ${table}: add a write probe for it`).toBeDefined();
    const [sqlForB, paramsForB] = probe!(b.orgId);
    expect({
      // 42501: "new row violates row-level security policy". B's row, A's transaction.
      rowForB: await probeInsert(a, sqlForB, paramsForB),
      // The same row with no company set is refused too.
      rowForBWithNoCompany: await probeInsert(sharedTenant("no_such_company"), sqlForB, paramsForB),
    }).toEqual({ rowForB: "42501", rowForBWithNoCompany: "42501" });
    // Sanity check: B writing its own row is allowed (A's references don't exist for B, so B uses its own).
    expect(await probeInsert(b, sqlForB, paramsForB)).toBe("written");
  });

  it("refuses an UPDATE or DELETE outright (no right), whatever the company", async () => {
    const { a } = companies;
    const codes = await Promise.all(
      ["UPDATE public.orders SET order_date = order_date", "DELETE FROM public.order_items"].map((sql) =>
        forTenant(a, (_q, catalog) => catalog(sql), { write: true }).then(
          () => "allowed",
          (error: { code?: string }) => error.code,
        ),
      ),
    );
    expect(codes).toEqual(["42501", "42501"]);
  });

  it("company_settings: B's UPDATE with no WHERE clause changes none of A's settings", async () => {
    const { a, b } = companies;
    const touched = await forTenant(
      b,
      (_q, catalog) => catalog<{ org_id: string }>("UPDATE public.company_settings SET sales_threshold = 1 RETURNING org_id"),
      { write: true },
    );
    expect(touched).toEqual([]);
    const aRow = await asOwner(
      async (client) =>
        (await client.query<{ t: string }>("SELECT sales_threshold::text AS t FROM company_settings WHERE org_id = $1", [a.orgId])).rows[0],
    );
    expect(aRow).toEqual({ t: "77777.00" });
  });

  it("policy_passages: B's DELETE with no WHERE clause deletes none of A's passages", async () => {
    const { a, b } = companies;
    const passagesOf = (orgId: string) =>
      asOwner(async (client) => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [orgId])).rows[0]!.n);
    const before = await passagesOf(a.orgId);
    expect(before).toBeGreaterThan(0);
    // Rolled back by throwing, so B keeps its own passages for the other tests.
    const rolledBack = new Error("roll back");
    const deleted = await forTenant(
      b,
      async (_q, catalog) => {
        const rows = await catalog<{ org_id: string }>("DELETE FROM public.policy_passages RETURNING org_id");
        throw Object.assign(rolledBack, { rows });
      },
      { write: true },
    ).catch((error: { rows?: Array<{ org_id: string }> }) => error.rows ?? []);
    expect(new Set(deleted.map((row) => row.org_id))).toEqual(new Set([b.orgId]));
    expect(await passagesOf(a.orgId)).toBe(before);
  });

  it("refuses a DELETE of policy documents, and an UPDATE of passages, outright (no right)", async () => {
    const { a } = companies;
    const codes = await Promise.all(
      ["DELETE FROM public.policy_documents", "UPDATE public.policy_passages SET line = line"].map((sql) =>
        forTenant(a, (_q, catalog) => catalog(sql), { write: true }).then(
          () => "allowed",
          (error: { code?: string }) => error.code,
        ),
      ),
    );
    expect(codes).toEqual(["42501", "42501"]);
  });

  it("refuses a DELETE of company settings outright (no right)", async () => {
    const { a } = companies;
    const code = await forTenant(a, (_q, catalog) => catalog("DELETE FROM public.company_settings"), { write: true }).then(
      () => "allowed",
      (error: { code?: string }) => error.code,
    );
    expect(code).toBe("42501");
  });

  it("keeps row values out of the error a refused write gives", async () => {
    const { a, b } = companies;
    const [sql, params] = WRITE_PROBES["public.orders"]!(b.orgId);
    const error = (await forTenant(a, (_q, catalog) => catalog(sql, params), { write: true }).then(
      () => ({}),
      (e: unknown) => e,
    )) as Record<string, unknown>;
    expect(error).toMatchObject({ code: "42501" });
    expect(String(error.message)).toBe('new row violates row-level security policy for table "orders"');
    expect(error.detail).toBeUndefined();
  });
});

// Every tool, as each company. Tools are called with arguments that make each
// one read as much as it can: every question, every grouping.
type Call = { label: string; tool: string; args: Record<string, unknown>; readsSales: boolean };
const CALLS: Call[] = [
  { label: "who_am_i", tool: "who_am_i", args: {}, readsSales: false },
  { label: "list_company_members", tool: "list_company_members", args: {}, readsSales: false },
  { label: "describe_schema", tool: "describe_schema", args: {}, readsSales: true },
  ...QUESTION_NAMES.map((question) => ({ label: `answer_business_question ${question}`, tool: "answer_business_question", args: { question, limit: 50 }, readsSales: true })),
  ...QUESTION_NAMES.map((question) => ({ label: `compare_designs ${question}`, tool: "compare_designs", args: { question }, readsSales: true })),
  { label: "list_orders", tool: "list_orders", args: { limit: 50 }, readsSales: true },
  // Step 7's company tools. A's settings differ from B's defaults, so A's answer differs.
  { label: "list_my_companies", tool: "list_my_companies", args: {}, readsSales: false },
  { label: "get_company_settings", tool: "get_company_settings", args: {}, readsSales: true },
  // A's own marker order: A finds it, B and C get "not found".
  { label: "get_order MX-A-1", tool: "get_order", args: { orderNo: "MX-A-1" }, readsSales: true },
  // Step 9: the OrderForm's pick lists are the caller's customers and products.
  { label: "open_order_form", tool: "open_order_form", args: {}, readsSales: true },
  ...(["month", "product", "customer"] as const).map((groupBy) => ({
    label: `get_sales_summary ${groupBy}`,
    tool: "get_sales_summary",
    args: { groupBy, limit: 50 },
    readsSales: true,
  })),
  // Step 8: search by meaning, asked exactly what A's own marker rule and product answer.
  { label: "search_sales_policy", tool: "search_sales_policy", args: { question: A_POLICY_QUESTION }, readsSales: true },
  { label: "find_products", tool: "find_products", args: { description: A_PRODUCT_REQUEST, limit: 10 }, readsSales: true },
  // Step 10: the company's playbook skill (A has a marker playbook) and the shared skill (the same for all).
  { label: "read_skill company-playbook", tool: "read_skill", args: { skill: "company-playbook" }, readsSales: true },
  { label: "read_skill monthly-sales-review", tool: "read_skill", args: { skill: "monthly-sales-review" }, readsSales: false },
  // Step 11: A has a draft with its marker product in it (added below); B and C have none.
  { label: "view_draft", tool: "view_draft", args: {}, readsSales: true },
  // Step 12: A's user has a marker import; B's has its own; C has none (an error, which must not name A's).
  { label: "get_import_status", tool: "get_import_status", args: {}, readsSales: true },
  { label: "get_import_status A's import ID", tool: "get_import_status", args: { importId: "6a000000-0000-4000-8000-00000000000a" }, readsSales: true },
  // Step 13: A has a marker report; B has its own; C has none. Asked by A's report ID, B and C get "not found".
  { label: "get_report_status", tool: "get_report_status", args: {}, readsSales: true },
  { label: "get_report_status A's report ID", tool: "get_report_status", args: { reportId: A_REPORT }, readsSales: true },
];

async function answer(call: Call, company: TestCompany): Promise<unknown> {
  const reply = await callTool(call.tool, call.args, { token: company.token });
  return reply.result ?? reply.error;
}

describe("data matrix: every tool", () => {
  it("gives B and C nothing of A's, and gives A its own rows (A's answers differ from B's)", async () => {
    const { a, b, c } = companies;
    const matrix: Record<string, { aSeesItsOwnRows: boolean; bSeesA: boolean; cSeesA: boolean }> = {};
    const expected: typeof matrix = {};
    // A's draft lives in A's own Durable Object (org:<A>:user:<A's user>).
    await callOk("add_to_draft", { product: "MATRIX-A widget", quantity: 1, customerEmail: "matrix-a@example.com" }, a);
    for (const call of CALLS) {
      const [asA, asB, asC] = await Promise.all([answer(call, a), answer(call, b), answer(call, c)]);
      matrix[call.label] = {
        // A is B's data plus its own markers, so a tool that reads A's rows answers differently.
        aSeesItsOwnRows: call.readsSales ? JSON.stringify(asA) !== JSON.stringify(asB) : true,
        bSeesA: mentionsA(asB),
        cSeesA: mentionsA(asC),
      };
      expected[call.label] = { aSeesItsOwnRows: true, bSeesA: false, cSeesA: false };
    }
    expect(matrix).toEqual(expected);
  }, 300_000);

  it("create_order as B with A's customer or product: the same 'not found' as for nothing, and no rows written", async () => {
    const { a, b } = companies;
    const count = () =>
      asOwner(async (client) =>
        (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = ANY($1::text[])", [[a.orgId, b.orgId]])).rows[0]!.n,
      );
    const before = await count();
    const product = await callError("create_order", { customerEmail: "bilal@bilalhardware.example", lines: [{ product: "MATRIX-A widget", quantity: 1 }] }, b);
    const nothing = await callError("create_order", { customerEmail: "bilal@bilalhardware.example", lines: [{ product: "MATRIX-B nothing", quantity: 1 }] }, b);
    expect(product.replace("MATRIX-A widget", "X")).toBe(nothing.replace("MATRIX-B nothing", "X"));
    const customer = await callError("create_order", { customerEmail: "matrix-a@example.com", lines: [{ product: "Copper wire 2.5mm (90m coil)", quantity: 1 }] }, b);
    expect(customer).toMatch(/^Not found in your company: no customer with the email matrix-a@example\.com\./);
    expect(await count()).toBe(before);
  });
});
