import { describe, expect, it } from "vitest";
import { ANOMALY_SQL, diffRows } from "../src/sales/compare";
import {
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_LINES_SQL,
  INSERT_ORDER_SQL,
  LOCK_ORDER_NUMBERS_SQL,
  NEXT_ORDER_NO_SQL,
  ORDER_FOR_DRAFT_SQL,
} from "../src/sales/create-order";
import { DRAFT_PRODUCTS_SQL } from "../src/sales/draft";
import { HAS_SALES_SQL, QUESTIONS, QUESTION_NAMES } from "../src/sales/questions";
import { ORDER_DETAIL_SQL, ORDER_LINES_SQL, ORDER_PAGE_SQL, ORDER_TOTALS_SQL } from "../src/sales/orders";
import { FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL } from "../src/sales/order-form";
import { ROW_COUNT_SQL } from "../src/sales/schema";
import { SETTINGS_SQL, UPSERT_SETTINGS_SQL } from "../src/company/settings";
import { PLAYBOOK_SQL, UPSERT_PLAYBOOK_SQL } from "../src/company/playbook";
import { SUMMARY_GROUPS, SUMMARY_SQL, SUMMARY_TOTALS_SQL } from "../src/sales/summary";
import {
  COUNT_PASSAGES_SQL,
  COUNT_PRODUCT_EMBEDDINGS_SQL,
  DELETE_PASSAGES_SQL,
  FIND_PRODUCTS_SQL as FIND_PRODUCTS_BY_MEANING_SQL,
  INSERT_PASSAGES_SQL,
  SEARCH_POLICY_SQL,
  UPSERT_DOCUMENT_SQL,
} from "../src/search/sql";
import {
  DONE_ROWS_SQL,
  FAIL_IMPORT_SQL,
  FIND_CUSTOMERS_SQL,
  IMPORT_COUNTS_SQL,
  IMPORT_FAILURES_SQL,
  IMPORT_FAILURE_KINDS_SQL,
  IMPORT_FOR_USER_SQL,
  INSERT_IMPORTED_LINES_SQL,
  INSERT_IMPORTED_ORDERS_SQL,
  INSERT_IMPORT_ROWS_SQL,
  INSERT_IMPORT_SQL,
  LOCK_IMPORT_SQL,
  REFUSE_IMPORT_SQL,
  UPDATE_PROGRESS_SQL,
} from "../src/imports/sql";
import {
  CUSTOMER_NAMES_SQL,
  INSERT_PERIOD_REPORT_SQL,
  INSERT_REPORT_SQL,
  LOCK_REPORT_SQL,
  PAGE_LINES_SQL,
  PAGE_ORDERS_SQL,
  PRODUCT_NAMES_SQL,
  PUBLISH_REPORT_SQL,
  REPORT_FOR_CALLER_SQL,
  SAVE_REPORT_SQL,
  SET_STAGE_SQL,
  TASK_FOR_CALLER_SQL,
  UPDATE_PROGRESS_SQL as UPDATE_REPORT_PROGRESS_SQL,
} from "../src/reports/sql";

// The fixed SQL behind the sales tools, checked as text: every table a query
// reads must be filtered by "<alias>.org_id = $1". This catches a new query
// that forgets the company before it ever runs.

const TABLE = /\b(?:FROM|JOIN)\s+(staging\.flat_sales|categories|customers|products|orders|order_items|company_settings|company_playbooks|policy_documents|policy_passages|imports|import_rows|reports)\s+(?:AS\s+)?([a-z_]+)/gi;

/** The table references in `sql` whose alias is never filtered by org_id = $1. */
function unscoped(sql: string): string[] {
  return [...sql.matchAll(TABLE)]
    .filter(([, , alias]) => !new RegExp(`\\b${alias}\\.org_id = \\$1\\b`).test(sql))
    .map(([, table, alias]) => `${table} ${alias}`);
}

const ALL_SQL: Array<[string, string]> = [
  ...QUESTION_NAMES.flatMap((name): Array<[string, string]> => {
    const q = QUESTIONS[name];
    return [[`${name} (normalized)`, q.sql], ...("sql" in q.flat ? [[`${name} (flat)`, q.flat.sql] as [string, string]] : [])];
  }),
  ["anomalies", ANOMALY_SQL],
  ["row counts", ROW_COUNT_SQL],
  ["has sales", HAS_SALES_SQL],
  ["list_orders page", ORDER_PAGE_SQL],
  ["list_orders totals", ORDER_TOTALS_SQL],
  ...SUMMARY_GROUPS.map((group): [string, string] => [`get_sales_summary by ${group}`, SUMMARY_SQL[group]]),
  ["get_sales_summary totals", SUMMARY_TOTALS_SQL],
  ["create_order customer", FIND_CUSTOMER_SQL],
  ["create_order products", FIND_PRODUCTS_SQL],
  ["create_order next number", NEXT_ORDER_NO_SQL],
  ["create_order lines", INSERT_LINES_SQL],
  ["get_company_settings", SETTINGS_SQL],
  // Step 11: the draft tools' catalog check, and submit_draft's "already saved?" lookup.
  ["draft products and prices", DRAFT_PRODUCTS_SQL],
  ["submit_draft order for draft", ORDER_FOR_DRAFT_SQL],
  // Step 10: the company-playbook skill's data.
  ["company playbook", PLAYBOOK_SQL],
  ["get_order order", ORDER_DETAIL_SQL],
  ["get_order lines", ORDER_LINES_SQL],
  ["open_order_form customers", FORM_CUSTOMERS_SQL],
  ["open_order_form products", FORM_PRODUCTS_SQL],
  // Step 8: search by meaning, and add_policy_document's delete.
  ["search_sales_policy", SEARCH_POLICY_SQL],
  ["search_sales_policy passage count", COUNT_PASSAGES_SQL],
  ["find_products", FIND_PRODUCTS_BY_MEANING_SQL],
  ["find_products embedded count", COUNT_PRODUCT_EMBEDDINGS_SQL],
  ["add_policy_document delete old passages", DELETE_PASSAGES_SQL],
  // Step 12: the bulk import, its queue consumer and get_import_status.
  ["import consumer lock import", LOCK_IMPORT_SQL],
  ["import consumer rows already done", DONE_ROWS_SQL],
  ["import consumer customers", FIND_CUSTOMERS_SQL],
  ["import consumer lines", INSERT_IMPORTED_LINES_SQL],
  ["import progress", UPDATE_PROGRESS_SQL],
  ["get_import_status import", IMPORT_FOR_USER_SQL],
  ["get_import_status counts", IMPORT_COUNTS_SQL],
  ["get_import_status failures", IMPORT_FAILURES_SQL],
  ["get_import_status failures by kind", IMPORT_FAILURE_KINDS_SQL],
  // Step 13: the sales-report Workflow's steps and the report tools.
  ["report lock", LOCK_REPORT_SQL],
  ["report page of orders", PAGE_ORDERS_SQL],
  ["report page lines", PAGE_LINES_SQL],
  ["report product names", PRODUCT_NAMES_SQL],
  ["report customer names", CUSTOMER_NAMES_SQL],
  ["get_report_status report", REPORT_FOR_CALLER_SQL],
  // Step 14: MCP Tasks lookup.
  ["tasks/get task", TASK_FOR_CALLER_SQL],
];

// Step 13: the report UPDATEs, each limited to one of the company's own reports.
const REPORT_UPDATES: Array<[string, string]> = [
  ["report stage", SET_STAGE_SQL],
  ["report progress", UPDATE_REPORT_PROGRESS_SQL],
  ["report save", SAVE_REPORT_SQL],
  ["report publish", PUBLISH_REPORT_SQL],
];

// Step 12: the UPDATEs read no table through FROM/JOIN (except the progress
// count, checked above), so they are checked by their own WHERE.
const UPDATES: Array<[string, string]> = [
  ["bulk_import_orders mark failed", FAIL_IMPORT_SQL],
  ["import consumer refuse", REFUSE_IMPORT_SQL],
  ["import progress", UPDATE_PROGRESS_SQL],
];

// The writes read no table, so they're checked by what they write: every row
// they insert gets the caller's company, $1, and nothing else as its org_id.
const WRITES: Array<[string, string]> = [
  ["create_order order", INSERT_ORDER_SQL],
  ["create_order lines", INSERT_LINES_SQL],
  ["update_company_settings", UPSERT_SETTINGS_SQL],
  ["update_company_playbook", UPSERT_PLAYBOOK_SQL],
  ["add_policy_document document", UPSERT_DOCUMENT_SQL],
  ["add_policy_document passages", INSERT_PASSAGES_SQL],
  ["bulk_import_orders import", INSERT_IMPORT_SQL],
  ["import consumer orders", INSERT_IMPORTED_ORDERS_SQL],
  ["import consumer lines", INSERT_IMPORTED_LINES_SQL],
  ["import consumer row outcomes", INSERT_IMPORT_ROWS_SQL],
  ["start_sales_report report", INSERT_REPORT_SQL],
  ["generate_sales_report period report", INSERT_PERIOD_REPORT_SQL],
];

describe("every company query is scoped to the caller's company", () => {
  it.each(ALL_SQL)("%s filters every table it reads by the company parameter", (_, sql) => {
    expect([...sql.matchAll(TABLE)].length).toBeGreaterThan(0);
    expect(unscoped(sql)).toEqual([]);
  });

  it.each(WRITES)("%s writes the company parameter as org_id", (_, sql) => {
    const insert = /INSERT INTO \w+(?: AS \w+)? \(org_id,[^)]*\)\s*(?:VALUES \(\$1,|SELECT \$1,)/;
    expect(sql).toMatch(insert);
  });

  it.each(UPDATES)("%s changes only the company's own rows", (_, sql) => {
    expect(sql).toMatch(/UPDATE imports AS i\b[\s\S]*WHERE i\.org_id = \$1 AND i\.import_id = \$2::uuid/);
  });

  it.each(REPORT_UPDATES)("%s changes only one of the company's own reports", (_, sql) => {
    expect(sql).toMatch(/UPDATE reports AS r\b[\s\S]*WHERE r\.org_id = \$1 AND r\.report_id = \$2::uuid/);
  });

  it("locks order numbers per company ($1), never one lock for everyone", () => {
    expect(LOCK_ORDER_NUMBERS_SQL).toContain("$1");
  });

  it("catches a query that forgets the company (the check itself works)", () => {
    expect(unscoped("SELECT * FROM orders AS o JOIN customers AS cu ON cu.customer_id = o.customer_id WHERE o.org_id = $1")).toEqual([
      "customers cu",
    ]);
    expect(unscoped("SELECT count(*) FROM orders WHERE org_id = $1")).toEqual(["orders WHERE"]);
  });

  it.each(QUESTION_NAMES)("%s takes a row limit ($2) only if it is ranked", (name) => {
    const q = QUESTIONS[name];
    expect(q.sql.includes("$2")).toBe(q.ranked);
    if ("sql" in q.flat) expect(q.flat.sql.includes("$2")).toBe(q.ranked);
  });
});

describe("diffRows", () => {
  const key = ["city"];

  it("matches rows by key and counts the ones that agree", () => {
    const rows = [{ city: "Karachi", revenue: 100 }];
    expect(diffRows(key, rows, rows)).toEqual({ same: 1, differences: [] });
  });

  it("treats amounts within half a paisa as equal", () => {
    expect(diffRows(key, [{ city: "Karachi", revenue: 100.001 }], [{ city: "Karachi", revenue: 100 }]).same).toBe(1);
  });

  it("reports rows that differ, and rows found on one side only", () => {
    const flat = [
      { city: "Lahore", revenue: 300 },
      { city: "Fastners", revenue: 1 },
    ];
    const normalized = [
      { city: "Lahore", revenue: 200 },
      { city: "Islamabad", revenue: 100 },
    ];
    expect(diffRows(key, flat, normalized).differences).toEqual([
      { key: "Lahore", kind: "different", flat: flat[0], normalized: normalized[0] },
      { key: "Islamabad", kind: "only_in_normalized", flat: null, normalized: normalized[1] },
      { key: "Fastners", kind: "only_in_flat", flat: flat[1], normalized: null },
    ]);
  });

  it("compares a one-row answer as a whole", () => {
    const result = diffRows([], [{ orders: 121, revenue: 1 }], [{ orders: 121, revenue: 2 }]);
    expect(result.differences.map((d) => d.key)).toEqual(["(whole answer)"]);
  });
});
