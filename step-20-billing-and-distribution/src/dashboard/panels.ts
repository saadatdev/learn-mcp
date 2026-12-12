import type { ServerContext } from "@modelcontextprotocol/server";
import { EARLIEST_ORDER_DATE, FORM_LIST_LIMIT } from "../contracts/order-form";
import type { KpiMetric, PanelResult, PanelSpec, PanelType, ResolvedPeriod } from "../contracts/dashboard";
import { forTenant } from "../db/client";
import { log } from "../observability/log";
import { findReport } from "../reports/runs";
import { FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL } from "../sales/order-form";
import { ORDER_PAGE_SQL, ORDER_TOTALS_SQL, type OrderRow, filterParams } from "../sales/orders";
import { SUMMARY_SQL, SUMMARY_TOTALS_SQL, type SummaryRow, type SummaryTotals } from "../sales/summary";
import { WRITE, grantedScopes } from "../security/scopes";
import { userState } from "../state/user-state-client";
import type { TenantContext } from "../tenant/context";
import { orderWriterRole, utcDates } from "../tools/create-order";
import { viewOf } from "../tools/draft-order";
import { importStatus } from "../tools/get-import-status";

// Step 19: fill one dashboard panel for one caller. Every panel reads only the
// caller's company, through the same helpers the single-purpose tools use, so
// a panel can never show what the matching tool wouldn't:
//
//   kpis, chart, table   Neon, inside forTenant (row-level security + org_id)
//   report               findReport: the caller's own reports, or all for an admin
//   draft                the caller's UserState Durable Object (org:<orgId>:user:<userId>)
//   imports              importStatus: the caller's own newest import; admins only
//   order_form           the company's customers and products; only for a token
//                        with stockroom:write and a role that may create orders
//
// Who may see what is decided HERE, on the server (book lesson 20.4): a panel
// the caller may not see comes back "not_allowed" with no data at all, never
// with data for the widget to hide. Each panel runs on its own, so one that
// fails is reported "unavailable" while the rest still show.

/** What every panel builder gets: who is calling, for which period, compared with what. */
export type PanelContext = {
  tenant: TenantContext;
  /** The request's MCP context, for the token's scopes. */
  ctx: Pick<ServerContext, "http">;
  period: ResolvedPeriod;
  comparison: ResolvedPeriod | null;
};

/** The heading a panel gets when the model gave none. */
export const DEFAULT_TITLES: Record<PanelType, string> = {
  kpis: "Headline numbers",
  chart: "Sales chart",
  table: "Table",
  report: "Sales report",
  draft: "Your draft order",
  imports: "Your latest import",
  order_form: "New order",
};

const KPI_LABELS: Record<KpiMetric, string> = {
  revenue: "Revenue",
  orders: "Orders",
  units: "Units",
  average_order_value: "Average order",
  active_customers: "Active customers",
};

const CHART_TITLES = { month: "Sales by month", product: "Top products", customer: "Top customers" } as const;
const TABLE_TITLES = { orders: "Orders", top_products: "Top products", top_customers: "Top customers" } as const;

/** The default title for a spec, using its settings where they tell more than its type. */
export function defaultTitle(spec: PanelSpec): string {
  if (spec.type === "chart") return CHART_TITLES[spec.groupBy];
  if (spec.type === "table") return TABLE_TITLES[spec.source];
  return DEFAULT_TITLES[spec.type];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function kpiValue(metric: KpiMetric, totals: SummaryTotals): number {
  switch (metric) {
    case "revenue":
      return round2(totals.revenue);
    case "orders":
      return totals.orders;
    case "units":
      return totals.units;
    case "active_customers":
      return totals.customers;
    case "average_order_value":
      return totals.orders === 0 ? 0 : round2(totals.revenue / totals.orders);
  }
}

/** The period's totals: the same query, and so the same revenue definition, as get_sales_summary. */
function totalsFor(tenant: TenantContext, period: ResolvedPeriod): Promise<SummaryTotals> {
  return forTenant(tenant, async (query) => (await query<SummaryTotals>(SUMMARY_TOTALS_SQL, [period.from, period.to]))[0]!);
}

/** The change as a fraction, or null when there is nothing to compare with. */
export function changeOf(value: number, previous: number | null): number | null {
  if (previous === null || previous === 0) return null;
  return Math.round(((value - previous) / previous) * 1000) / 1000;
}

type Built = Pick<PanelResult, "status" | "message"> & { data: unknown };

const ok = (data: unknown): Built => ({ status: "ok", message: null, data });
const empty = (message: string): Built => ({ status: "empty", message, data: null });
const notAllowed = (message: string): Built => ({ status: "not_allowed", message, data: null });

async function kpis(spec: Extract<PanelSpec, { type: "kpis" }>, c: PanelContext): Promise<Built> {
  const now = await totalsFor(c.tenant, c.period);
  const before = c.comparison ? await totalsFor(c.tenant, c.comparison) : null;
  if (now.orders === 0 && (before === null || before.orders === 0)) return empty(`No sales in ${c.period.label}.`);
  return ok({
    metrics: spec.metrics.map((metric) => {
      const value = kpiValue(metric, now);
      const previous = before ? kpiValue(metric, before) : null;
      return {
        metric,
        label: KPI_LABELS[metric],
        format: metric === "revenue" || metric === "average_order_value" ? "money" : "count",
        value,
        previous,
        change: changeOf(value, previous),
      };
    }),
  });
}

async function chart(spec: Extract<PanelSpec, { type: "chart" }>, c: PanelContext): Promise<Built> {
  const { totals, rows } = await forTenant(c.tenant, async (query) => ({
    totals: (await query<SummaryTotals>(SUMMARY_TOTALS_SQL, [c.period.from, c.period.to]))[0]!,
    rows: await query<SummaryRow>(SUMMARY_SQL[spec.groupBy], [c.period.from, c.period.to, spec.limit]),
  }));
  if (totals.orders === 0) return empty(`No sales in ${c.period.label}.`);
  const groups = spec.groupBy === "month" ? totals.months : spec.groupBy === "product" ? totals.products : totals.customers;
  // Only what the chart draws: one number per bar, totalled on the server (never the orders behind it).
  const bars = rows.map((row) => ({ key: row.key, label: row.label, value: spec.metric === "revenue" ? round2(row.revenue) : row[spec.metric] }));
  // A ranking picks its top rows by revenue, then shows them largest first by the chosen metric,
  // so a chart of units reads top to bottom. Months stay in date order (newest first).
  if (spec.groupBy !== "month") bars.sort((a, b) => b.value - a.value);
  return ok({
    groupBy: spec.groupBy,
    metric: spec.metric,
    rows: bars,
    groups,
    more: groups > rows.length,
  });
}

/** The columns of each table source. The server picks them: the model can't ask for another column. */
const ORDER_COLUMNS = [
  { key: "order_no", label: "Order", format: "text" },
  { key: "order_date", label: "Date", format: "date" },
  { key: "customer", label: "Customer", format: "text" },
  { key: "city", label: "City", format: "text" },
  { key: "total", label: "Total", format: "money" },
] as const;
const RANKING_COLUMNS = (what: string) =>
  [
    { key: "label", label: what, format: "text" },
    { key: "orders", label: "Orders", format: "count" },
    { key: "units", label: "Units", format: "count" },
    { key: "revenue", label: "Revenue", format: "money" },
    { key: "share", label: "Share", format: "percent" },
  ] as const;

async function table(spec: Extract<PanelSpec, { type: "table" }>, c: PanelContext): Promise<Built> {
  if (spec.source === "orders") {
    const params = filterParams({ from: c.period.from ?? undefined, to: c.period.to ?? undefined, customer: spec.customer, product: spec.product });
    const { matching, rows } = await forTenant(c.tenant, async (query) => ({
      matching: (await query<{ orders: number; revenue: number }>(ORDER_TOTALS_SQL, params))[0]!,
      rows: await query<OrderRow>(ORDER_PAGE_SQL, [...params, null, null, spec.limit]),
    }));
    if (matching.orders === 0) return empty(`No orders in ${c.period.label}${spec.customer || spec.product ? " match those filters" : ""}.`);
    return ok({
      source: spec.source,
      columns: ORDER_COLUMNS,
      // The internal order_id stays on the server; people know orders by their number.
      rows: rows.map((row) => ({ order_no: row.order_no, order_date: row.order_date, customer: row.customer, city: row.city, total: round2(row.total) })),
      totalRows: matching.orders,
      more: matching.orders > rows.length,
    });
  }
  if (spec.customer || spec.product) {
    return { status: "unavailable", message: "Customer and product filters only apply to the orders table.", data: null };
  }
  const groupBy = spec.source === "top_products" ? "product" : "customer";
  const { totals, rows } = await forTenant(c.tenant, async (query) => ({
    totals: (await query<SummaryTotals>(SUMMARY_TOTALS_SQL, [c.period.from, c.period.to]))[0]!,
    rows: await query<SummaryRow>(SUMMARY_SQL[groupBy], [c.period.from, c.period.to, spec.limit]),
  }));
  if (totals.orders === 0) return empty(`No sales in ${c.period.label}.`);
  const count = groupBy === "product" ? totals.products : totals.customers;
  return ok({
    source: spec.source,
    columns: RANKING_COLUMNS(groupBy === "product" ? "Product" : "Customer"),
    // The label only: a customer's email (the summary's key) isn't needed to read a ranking.
    rows: rows.map((row) => ({
      label: row.label,
      orders: row.orders,
      units: row.units,
      revenue: round2(row.revenue),
      share: totals.revenue > 0 ? Math.round((row.revenue / totals.revenue) * 1000) / 1000 : 0,
    })),
    totalRows: count,
    more: count > rows.length,
  });
}

async function report(c: PanelContext): Promise<Built> {
  const found = await findReport(c.tenant, undefined);
  if (!found) return empty("No sales reports yet. Ask to generate one (generate_sales_report).");
  const summary = found.summary;
  return ok({
    reportId: found.report_id,
    from: found.period_from ?? summary?.from ?? `${found.year}-01`,
    to: found.period_to ?? summary?.to ?? `${found.year}-12`,
    stage: found.stage,
    finished: ["published", "refused", "expired", "cancelled", "failed"].includes(found.stage),
    ordersRead: found.orders_read,
    startedByYou: found.started_by === c.tenant.userId,
    totals: summary ? { orders: summary.orders, units: summary.units, revenue: round2(summary.revenue) } : null,
    topProducts: (summary?.topProducts ?? []).slice(0, 5).map((p) => ({ name: p.name, revenue: round2(p.revenue) })),
    startedAt: found.created_at,
  });
}

async function draft(c: PanelContext): Promise<Built> {
  const { stub, owner } = userState(c.tenant);
  const result = await stub.getDraft(owner);
  if (!result.ok) return { status: "unavailable", message: "Your draft couldn't be opened. Reconnect this server and try again.", data: null };
  const view = await viewOf(c.tenant, result.draft);
  if (view.empty) return empty("Your draft order is empty. Ask to add products to it.");
  return ok({
    customerEmail: view.customerEmail,
    orderDate: view.orderDate,
    lines: view.lines,
    estimatedTotal: view.estimatedTotal,
    expiresAt: view.expiresAt,
  });
}

async function imports(c: PanelContext): Promise<Built> {
  // Bulk imports are an admin's job (bulk_import_orders); a member has none to show.
  if (c.tenant.role !== "admin") return notAllowed("Only company admins run bulk imports, so there are none to show you.");
  const status = await importStatus(c.tenant, undefined);
  if (!status) return empty("You haven't run a bulk import yet.");
  return ok({
    importId: status.importId,
    label: status.label,
    status: status.status,
    finished: status.finished,
    totalRows: status.totalRows,
    imported: status.imported,
    failed: status.failed,
    notProcessed: status.notProcessed,
    reason: status.reason,
    startedAt: status.startedAt,
  });
}

async function orderForm(c: PanelContext): Promise<Built> {
  // Two ceilings, both checked here and again by create_order when the form submits:
  // what the user let this app do (the token's scopes) and what the company lets the user do (role in D1, now).
  if (!grantedScopes(c.ctx).includes(WRITE)) {
    return notAllowed("This app wasn't given permission to create orders. Reconnect it and allow creating orders to use the form.");
  }
  if ((await orderWriterRole(c.tenant)) === null) return notAllowed("Your role can't create orders in this company. Ask a company admin.");
  const dates = utcDates();
  const { customers, products } = await forTenant(c.tenant, async (query) => ({
    customers: await query<{ email: string; name: string; city: string }>(FORM_CUSTOMERS_SQL, [FORM_LIST_LIMIT + 1]),
    products: await query<{ name: string; category: string; list_price: number }>(FORM_PRODUCTS_SQL, [FORM_LIST_LIMIT + 1]),
  }));
  if (customers.length === 0 || products.length === 0) return empty("Add customers and products before entering orders.");
  return ok({
    customers: customers.slice(0, FORM_LIST_LIMIT),
    products: products.slice(0, FORM_LIST_LIMIT),
    moreCustomers: customers.length > FORM_LIST_LIMIT,
    moreProducts: products.length > FORM_LIST_LIMIT,
    dates: { earliest: EARLIEST_ORDER_DATE, latest: dates.tomorrow, today: dates.today },
  });
}

function build(spec: PanelSpec, c: PanelContext): Promise<Built> {
  switch (spec.type) {
    case "kpis":
      return kpis(spec, c);
    case "chart":
      return chart(spec, c);
    case "table":
      return table(spec, c);
    case "report":
      return report(c);
    case "draft":
      return draft(c);
    case "imports":
      return imports(c);
    case "order_form":
      return orderForm(c);
  }
}

/**
 * Fill one panel. A failure becomes an "unavailable" panel with a reference
 * the logs can find, so one broken source never blanks the whole dashboard.
 */
export async function buildPanel(spec: PanelSpec, index: number, c: PanelContext): Promise<PanelResult> {
  const title = spec.title ?? defaultTitle(spec);
  try {
    const built = await build(spec, c);
    return { type: spec.type, index, title, ...built } as PanelResult;
  } catch (error) {
    const reference = crypto.randomUUID().slice(0, 8);
    log.error({ event: "dashboard_panel_error", panel: spec.type, index, reference, orgId: c.tenant.orgId, requestId: c.tenant.requestId, error });
    return { type: spec.type, index, title, status: "unavailable", message: `This panel couldn't be loaded (reference ${reference}). Try again.`, data: null } as PanelResult;
  }
}
