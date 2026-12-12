import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { ANOMALY_SQL } from "../src/sales/compare";
import { FIND_CUSTOMER_SQL, FIND_PRODUCTS_SQL, NEXT_ORDER_NO_SQL, ORDER_FOR_DRAFT_SQL } from "../src/sales/create-order";
import { DRAFT_PRODUCTS_SQL } from "../src/sales/draft";
import { ORDER_DETAIL_SQL, ORDER_LINES_SQL, ORDER_PAGE_SQL, ORDER_TOTALS_SQL, filterParams } from "../src/sales/orders";
import { FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL } from "../src/sales/order-form";
import { HAS_SALES_SQL, QUESTIONS, QUESTION_NAMES } from "../src/sales/questions";
import { ROW_COUNT_SQL } from "../src/sales/schema";
import { SUMMARY_GROUPS, SUMMARY_SQL, SUMMARY_TOTALS_SQL } from "../src/sales/summary";
import { SETTINGS_SQL } from "../src/company/settings";
import { PLAYBOOK_SQL } from "../src/company/playbook";
import { COUNT_PASSAGES_SQL, COUNT_PRODUCT_EMBEDDINGS_SQL, FIND_PRODUCTS_SQL as FIND_PRODUCTS_BY_MEANING_SQL, SEARCH_POLICY_SQL } from "../src/search/sql";
import { TEST_EMBEDDER, testEmbed, toPgVector } from "../src/search/vectors";
import type { TestCompany } from "./companies";
import { DONE_ROWS_SQL, FIND_CUSTOMERS_SQL, IMPORT_COUNTS_SQL, IMPORT_FAILURES_SQL, IMPORT_FAILURE_KINDS_SQL, IMPORT_FOR_USER_SQL } from "../src/imports/sql";
import { CUSTOMER_NAMES_SQL, PAGE_LINES_SQL, PAGE_ORDERS_SQL, PRODUCT_NAMES_SQL, REPORT_FOR_CALLER_SQL, TASK_FOR_CALLER_SQL } from "../src/reports/sql";
import { A_IMPORT, A_REPORT, type MatrixCompanies, matrixCompanies } from "./matrix-companies";
import { claimsOf } from "./oauth";
import { ownerClient } from "./owner-db";

// The check that catches what row-level security hides: a query that forgets
// "org_id = $1". Under row-level security such a query still returns only the
// caller's rows, so every tool test and the data matrix stay green. That's a
// trap: the query is wrong, and one policy change away from a leak.
//
// So each tool query runs twice for the same company, with the same parameters:
//  - as the OWNER, which on Neon has BYPASSRLS: here only the query's own
//    "org_id = $1" filters keep other companies out;
//  - as the CONNECTOR through forTenant(), where row-level security applies.
// A correct query gives the same answer both ways. One that forgets the
// company gets other companies' rows as the owner, and the answers differ.
// The database holds other companies (B, the demo company, the other test
// files' companies), so there is always something to leak.

type Entry = [name: string, sql: string, params: unknown[]];

const ENTRIES: Entry[] = [
  ...QUESTION_NAMES.flatMap((name): Entry[] => {
    const q = QUESTIONS[name];
    const params = q.ranked ? [50] : [];
    return [[`${name} (normalized)`, q.sql, params], ...("sql" in q.flat ? [[`${name} (flat)`, q.flat.sql, params] as Entry] : [])];
  }),
  ["anomalies", ANOMALY_SQL, []],
  ["row counts", ROW_COUNT_SQL, []],
  ["has sales", HAS_SALES_SQL, []],
  ["list_orders page", ORDER_PAGE_SQL, [...filterParams({}), null, null, 51]],
  ["list_orders page, filtered", ORDER_PAGE_SQL, [...filterParams({ from: "2026-07-01", customer: "a", product: "e" }), null, null, 51]],
  ["list_orders totals", ORDER_TOTALS_SQL, filterParams({})],
  ...SUMMARY_GROUPS.map((group): Entry => [`get_sales_summary by ${group}`, SUMMARY_SQL[group], [null, null, 50]]),
  ["get_sales_summary totals", SUMMARY_TOTALS_SQL, [null, null]],
  ["create_order customer", FIND_CUSTOMER_SQL, ["bilal@bilalhardware.example"]],
  ["create_order products", FIND_PRODUCTS_SQL, [["Copper wire 2.5mm (90m coil)", "Emulsion paint white 4L"]]],
  ["create_order next number", NEXT_ORDER_NO_SQL, []],
  ["get_company_settings", SETTINGS_SQL, []],
  // Step 11: the draft tools' catalog check (A's marker product and a demo one), and
  // submit_draft's "already saved?" lookup.
  ["draft products and prices", DRAFT_PRODUCTS_SQL, [["Copper wire 2.5mm (90m coil)", "MATRIX-A widget"]]],
  ["submit_draft order for draft", ORDER_FOR_DRAFT_SQL, ["00000000-0000-4000-8000-000000000000"]],
  // Step 10: the company-playbook skill's data.
  ["company playbook", PLAYBOOK_SQL, []],
  ["get_order order", ORDER_DETAIL_SQL, ["INV-1001"]],
  ["get_order lines", ORDER_LINES_SQL, ["INV-1001"]],
  ["open_order_form customers", FORM_CUSTOMERS_SQL, [201]],
  ["open_order_form products", FORM_PRODUCTS_SQL, [201]],
  // Step 8. A has a marker passage and product made by the test embedder; other
  // companies in the database have passages too, so a forgotten filter leaks.
  ["search_sales_policy", SEARCH_POLICY_SQL, [toPgVector(testEmbed(["What discount needs the owner's approval?"])[0]!), TEST_EMBEDDER]],
  ["search_sales_policy passage count", COUNT_PASSAGES_SQL, [TEST_EMBEDDER]],
  ["find_products", FIND_PRODUCTS_BY_MEANING_SQL, [toPgVector(testEmbed(["something to seal a leaking pipe joint"])[0]!), TEST_EMBEDDER, 10]],
  ["find_products embedded count", COUNT_PRODUCT_EMBEDDINGS_SQL, [TEST_EMBEDDER]],
  // Step 12: the import consumer's reads (its locking read runs FOR UPDATE, which a
  // read-only check can't, so tool tests cover it) and get_import_status, all asked
  // about A's marker import: C forgetting the company would see A's rows.
  ["import consumer rows already done", DONE_ROWS_SQL, [A_IMPORT, [2, 3]]],
  ["import consumer customers", FIND_CUSTOMERS_SQL, [["bilal@bilalhardware.example", "matrix-a@example.com"]]],
  ["get_import_status counts", IMPORT_COUNTS_SQL, [A_IMPORT]],
  ["get_import_status failures", IMPORT_FAILURES_SQL, [A_IMPORT, 10]],
  ["get_import_status failures by kind", IMPORT_FAILURE_KINDS_SQL, [A_IMPORT]],
  // Step 13: the report Workflow's reads (A's marker orders are dated 2026-11-30), and
  // the report lookup as an admin (every run in the company) for A's marker report.
  ["report page of orders", PAGE_ORDERS_SQL, ["2026-01-01", "2027-01-01", null, null, 200]],
  ["report page of orders, after a cursor", PAGE_ORDERS_SQL, ["2026-01-01", "2027-01-01", "2026-06-01", 0, 200]],
  ["report page lines", PAGE_LINES_SQL, [Array.from({ length: 5000 }, (_, i) => i + 1)]],
  ["report product names", PRODUCT_NAMES_SQL, [Array.from({ length: 5000 }, (_, i) => i + 1)]],
  ["report customer names", CUSTOMER_NAMES_SQL, [Array.from({ length: 5000 }, (_, i) => i + 1)]],
  ["get_report_status report, as an admin", REPORT_FOR_CALLER_SQL, [A_REPORT, "nobody", true]],
  // Step 14: task lookup as an admin (must filter by org_id = $1 even without RLS).
  ["tasks/get task, as an admin", TASK_FOR_CALLER_SQL, [A_REPORT, "nobody", true]],
];

let companies: MatrixCompanies;

/** Rows in a fixed order, so two runs compare equal whatever order ties come back in. */
const canonical = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();

async function asOwner(company: TestCompany, sql: string, params: unknown[]): Promise<string[]> {
  const client = await ownerClient();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    return canonical((await client.query(sql, [company.orgId, ...params])).rows);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

const asConnector = async (company: TestCompany, sql: string, params: unknown[]) =>
  canonical(await forTenant(company, (query) => query(sql, params)));

beforeAll(async () => {
  companies = await matrixCompanies();
}, 120_000);

describe("query check: each tool query filters by the company itself", () => {
  it("runs as an owner that really bypasses row-level security (or the check would prove nothing)", async () => {
    const client = await ownerClient();
    try {
      const { rows } = await client.query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user");
      expect(rows[0]!.rolbypassrls).toBe(true);
    } finally {
      await client.end();
    }
  });

  it.each(ENTRIES)("%s: the same answer with and without row-level security", async (_name, sql, params) => {
    // A has data, C has none: an EXISTS or max() that forgets the company shows up for C.
    for (const company of [companies.a, companies.c]) {
      expect(await asOwner(company, sql, params)).toEqual(await asConnector(company, sql, params));
    }
  });

  it("get_import_status import: the same answer with and without row-level security, for A's user", async () => {
    // Asked with A's user ID: as C, a query that forgot the company would find A's import.
    const params = [String(claimsOf(companies.a.token).sub), null];
    for (const company of [companies.a, companies.c]) {
      expect(await asOwner(company, IMPORT_FOR_USER_SQL, params)).toEqual(await asConnector(company, IMPORT_FOR_USER_SQL, params));
    }
    expect(await asConnector(companies.a, IMPORT_FOR_USER_SQL, params)).toHaveLength(1);
  });

  it("catches a query that forgets the company (the check itself works)", async () => {
    // "Does this company have any sales?" asked with no company at all. For the
    // empty company C, row-level security still answers false; the owner sees
    // everyone's orders and answers true.
    // ($1 stays bound but filters nothing, as in a careless edit.)
    const forgetful = HAS_SALES_SQL.replace("WHERE o.org_id = $1", "WHERE $1::text IS NOT NULL");
    expect(forgetful).not.toBe(HAS_SALES_SQL);
    expect(await asConnector(companies.c, forgetful, [])).toEqual(['{"has_sales":false}']);
    expect(await asOwner(companies.c, forgetful, [])).toEqual(['{"has_sales":true}']);
  });
});
