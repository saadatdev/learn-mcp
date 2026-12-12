import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/client";
import { SETTINGS_SQL } from "../../src/company/settings";
import { FIND_CUSTOMER_SQL, FIND_PRODUCTS_SQL } from "../../src/sales/create-order";
import { ORDER_DETAIL_SQL, ORDER_LINES_SQL, ORDER_PAGE_SQL, ORDER_TOTALS_SQL, filterParams } from "../../src/sales/orders";
import { HAS_SALES_SQL, QUESTIONS, QUESTION_NAMES } from "../../src/sales/questions";
import { SUMMARY_GROUPS, SUMMARY_SQL, SUMMARY_TOTALS_SQL } from "../../src/sales/summary";
import { enterpriseTenant } from "../tenants";
import { B_CUSTOMER_EMAIL, B_ORDER, B_PRODUCT, type Tenancy, mentionsB, ownerCounts, twoCompanies } from "./fixtures";

// The cross-tenant suite, part 2: the tool's own WHERE clause is gone.
//
// Every tool query filters by "<alias>.org_id = $1" (the static check in
// test/sales-sql.test.ts makes sure). Here that filter is cut out of each
// query, as a careless edit would, and the query runs anyway. Row-level
// security must still keep B's rows out:
//  - as A on the shared database, where A normally runs;
//  - as A on B's DEDICATED database, as if the router had sent A to the wrong
//    database. The company set for the transaction is still A, so the policy
//    still shows A none of B's rows, even though they are all in that database.

/** The query with every company filter replaced by something always true ($1 stays bound). */
function withoutCompanyFilter(sql: string): string {
  const stripped = sql.replace(/\b[a-z]+\.org_id = \$1\b/g, "$1::text IS NOT NULL");
  if (stripped === sql) throw new Error(`No company filter found in: ${sql.slice(0, 80)}`);
  return stripped;
}

type Probe = [name: string, sql: string, params: unknown[]];
const PROBES: Probe[] = [
  ...QUESTION_NAMES.map((name): Probe => [name, QUESTIONS[name].sql, QUESTIONS[name].ranked ? [50] : []]),
  ["has sales", HAS_SALES_SQL, []],
  ["list_orders page", ORDER_PAGE_SQL, [...filterParams({}), null, null, 100]],
  ["list_orders totals", ORDER_TOTALS_SQL, filterParams({})],
  ...SUMMARY_GROUPS.map((group): Probe => [`get_sales_summary by ${group}`, SUMMARY_SQL[group], [null, null, 50]]),
  ["get_sales_summary totals", SUMMARY_TOTALS_SQL, [null, null]],
  ["get_order order (B's number)", ORDER_DETAIL_SQL, [B_ORDER]],
  ["get_order lines (B's number)", ORDER_LINES_SQL, [B_ORDER]],
  ["create_order customer (B's email)", FIND_CUSTOMER_SQL, [B_CUSTOMER_EMAIL]],
  ["create_order products (B's product)", FIND_PRODUCTS_SQL, [[B_PRODUCT]]],
  ["get_company_settings", SETTINGS_SQL, []],
];

const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items", "company_settings", "staging.flat_sales"];

let t: Tenancy;
beforeAll(async () => {
  t = await twoCompanies();
}, 120_000);

describe("a query with its WHERE clause removed: row-level security still blocks it", () => {
  it("B's rows are really there in its database (otherwise the probes would prove nothing)", async () => {
    expect(await ownerCounts(t.b.orgId, "enterprise")).toMatchObject({ company_settings: 1 });
    expect((await ownerCounts(t.b.orgId, "enterprise")).orders).toBeGreaterThan(1);
  });

  it.each(PROBES)("%s, unfiltered, as A on the shared database: exactly A's own answer, nothing of B's", async (_name, sql, params) => {
    const [filtered, unfiltered] = await Promise.all([
      forTenant(t.a, (query) => query(sql, params)),
      forTenant(t.a, (query) => query(withoutCompanyFilter(sql), params)),
    ]);
    expect(unfiltered).toEqual(filtered);
    expect(mentionsB(unfiltered)).toBe(false);
  });

  it.each(PROBES)("%s, unfiltered, as A sent to B's dedicated database by mistake: nothing at all of B's", async (_name, sql, params) => {
    // A's company, B's database: what a router bug would do.
    const misrouted = enterpriseTenant(t.a.orgId);
    const rows = await forTenant(misrouted, (query) => query(withoutCompanyFilter(sql), params));
    expect(mentionsB(rows)).toBe(false);
    // The same query for A with its filter in place, in that database: A has nothing there.
    expect(rows).toEqual(await forTenant(misrouted, (query) => query(sql, params)));
  });

  it.each(BUSINESS_TABLES)("SELECT * FROM %s with no WHERE at all, as A in B's database, returns no rows", async (table) => {
    const rows = await forTenant(enterpriseTenant(t.a.orgId), (_query, catalog) => catalog(`SELECT * FROM ${table}`));
    expect(rows).toEqual([]);
  });

  it.each(BUSINESS_TABLES)("SELECT * FROM %s with no WHERE, as B in its own database, returns only B's rows", async (table) => {
    const rows = await forTenant(t.b, (_query, catalog) => catalog<{ org_id: string }>(`SELECT * FROM ${table}`));
    expect(new Set(rows.map((row) => row.org_id))).toEqual(rows.length ? new Set([t.b.orgId]) : new Set());
  });

  it("an UPDATE with no WHERE, as A in B's database, changes none of B's rows", async () => {
    const touched = await forTenant(
      enterpriseTenant(t.a.orgId),
      (_query, catalog) => catalog("UPDATE company_settings SET currency = 'XXX' RETURNING org_id"),
      { write: true },
    );
    expect(touched).toEqual([]);
    expect((await forTenant(t.b, (query) => query<{ currency: string }>(SETTINGS_SQL)))[0]?.currency).toBe("EUR");
  });

  it("an INSERT of a row for B, as A in B's database, is refused by the policy (42501)", async () => {
    const code = await forTenant(
      enterpriseTenant(t.a.orgId),
      (_query, catalog) => catalog("INSERT INTO categories (org_id, name) VALUES ($1, 'planted by A')", [t.b.orgId]),
      { write: true },
    ).then(
      () => "written",
      (error: { code?: string }) => error.code,
    );
    expect(code).toBe("42501");
  });
});
