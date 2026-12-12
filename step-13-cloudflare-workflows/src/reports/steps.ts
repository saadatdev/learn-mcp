import { type TenantQuery, forTenant } from "../db/client";
import { companyRoute, currentMembership } from "../tenant/context";
import { tenantFromEnvelope } from "../tenant/keys";
import { type PageLine, type PageOrder, type PageTotals, type ReportTotals, totalPage } from "./aggregate";
import { PAGE_SIZE, REPORT_APPROVERS, REPORT_STARTERS, type ReportParams, type Stage, approvalSchema, isFinal } from "./params";
import {
  CUSTOMER_NAMES_SQL,
  LOCK_REPORT_SQL,
  PAGE_LINES_SQL,
  PAGE_ORDERS_SQL,
  PRODUCT_NAMES_SQL,
  PUBLISH_REPORT_SQL,
  SAVE_REPORT_SQL,
  SET_STAGE_SQL,
  UPDATE_PROGRESS_SQL,
} from "./sql";

// What each step of the sales-report Workflow does (step 13). The Workflow
// class (workflow.ts) only orders these steps; the work is here, as plain
// async functions, so the tests can also call a step directly and run it
// twice, or after a removal or a demotion.
//
// Every step starts the same way (withReport):
//
//   1. Re-check the person in the run's tenant envelope against D1 NOW: still
//      a member of the company? The role from when the run started is never
//      trusted: they may have been removed or demoted since.
//   2. In ONE transaction for the envelope's company (through the tenant
//      router, row-level security on), lock the report row. It must belong to
//      this company (org_id = $1 and RLS), have been started by THIS user and
//      be for THIS year, or the step writes nothing at all: params can't steer
//      a run into another company's report or another person's.
//   3. A report that already reached a final stage (cancelled, refused, ...)
//      is left alone; if the starter lost the right, the report is marked
//      refused with the reason. Only then does the step's own work run.
//
// Why each step is safe to retry (Workflows retries a step that throws, and
// may run a step again after a crash even if it had finished its work):
//   * the reads (a page of orders) read the same rows again;
//   * progress is SET to the page's numbers, never incremented;
//   * the report is saved with an UPDATE of its one row, keyed by
//     (org_id, report_id) and allowed only from 'reading', so a second run
//     changes nothing and can never create a second report;
//   * publishing moves only a report that is still awaiting approval.
// A failed attempt rolls its transaction back, so a retry always starts clean.

/** Where the run's last page ended: the next page starts after this order. */
export type Cursor = { d: string; id: number };

/** Why a step stopped the run instead of carrying on. Nothing after it runs. */
export type Stopped =
  | { ok: false; outcome: "not_found" }
  | { ok: false; outcome: "no_company" }
  | { ok: false; outcome: "stopped"; stage: Stage }
  | { ok: false; outcome: "refused"; reason: string };

type Locked = { started_by: string; stage: Stage; year: number };

/**
 * Steps 1 to 3 above, shared by every step. `doing` finishes the sentence
 * "...so it was stopped before ..." in the refusal recorded on the report.
 */
async function withReport<T>(
  params: ReportParams,
  doing: string,
  work: (query: TenantQuery, stage: Stage) => Promise<T>,
): Promise<T | Stopped> {
  const { envelope } = params;
  // Step 7's helper: the membership and role, read from D1 again right now.
  const tenant = await tenantFromEnvelope(envelope);
  const allowed = tenant !== null && REPORT_STARTERS.includes(tenant.role);
  // A removed starter has no tenant context; the company's database is still
  // needed to record the refusal, with no user (it grants nothing by itself).
  const route = tenant ?? (await companyRoute(envelope.orgId));
  if (!route) return { ok: false, outcome: "no_company" };

  return forTenant(
    { ...route, requestId: envelope.requestId },
    async (query): Promise<T | Stopped> => {
      const [row] = await query<Locked>(LOCK_REPORT_SQL, [params.reportId]);
      if (!row || row.started_by !== envelope.userId || row.year !== params.year) return { ok: false, outcome: "not_found" };
      if (isFinal(row.stage)) return { ok: false, outcome: "stopped", stage: row.stage };
      if (!allowed) {
        const reason =
          `Refused: the person who started this report is no longer a member of the company, so it was stopped before ${doing}. ` +
          "A current member can start a new report.";
        await query(SET_STAGE_SQL, [params.reportId, "refused", reason]);
        return { ok: false, outcome: "refused", reason };
      }
      return work(query, row.stage);
    },
    // Even the reading steps lock the row (FOR UPDATE) and record progress.
    { write: true },
  );
}

/** Step "check-starter": the run has begun reading. */
export async function beginReport(params: ReportParams): Promise<{ ok: true } | Stopped> {
  return withReport(params, "it started", async (query) => {
    await query(UPDATE_PROGRESS_SQL, [params.reportId, 0, 0]);
    return { ok: true as const };
  });
}

export type PageRead = { ok: true; totals: PageTotals; count: number; next: Cursor | null };

/**
 * Step "read-orders-page-<n>": one page of the year's orders, summed. Returns
 * running totals and the cursor for the next page (null after the last page),
 * never the rows themselves, so the step's saved result stays small.
 */
export async function readPage(params: ReportParams, page: number, after: Cursor | null, ordersBefore: number): Promise<PageRead | Stopped> {
  return withReport(params, `reading page ${page} of the orders`, async (query) => {
    const orders = await query<PageOrder>(PAGE_ORDERS_SQL, [
      `${params.year}-01-01`,
      `${params.year + 1}-01-01`,
      after?.d ?? null,
      after?.id ?? null,
      PAGE_SIZE,
    ]);
    const lines = orders.length ? await query<PageLine>(PAGE_LINES_SQL, [orders.map((o) => o.order_id)]) : [];
    await query(UPDATE_PROGRESS_SQL, [params.reportId, page, ordersBefore + orders.length]);
    const last = orders.at(-1);
    return {
      ok: true as const,
      totals: totalPage(orders, lines),
      count: orders.length,
      // A full page may have more after it; a short page is the last.
      next: last && orders.length === PAGE_SIZE ? { d: last.order_date, id: last.order_id } : null,
    };
  });
}

/** The finished report as saved in Neon and returned by get_report_status. */
export type ReportSummary = {
  year: number;
  orders: number;
  units: number;
  revenue: number;
  months: ReportTotals["months"];
  topProducts: Array<{ name: string; orders: number; units: number; revenue: number }>;
  topCustomers: Array<{ name: string; city: string; orders: number; units: number; revenue: number }>;
  productsWithSales: number;
  customersWithSales: number;
};

/** Step "save-report": add names to the totals and save the report; the run then waits for approval. */
export async function saveReport(params: ReportParams, totals: ReportTotals, pagesRead: number): Promise<{ ok: true } | Stopped> {
  return withReport(params, "the report was saved", async (query) => {
    const productIds = totals.topProducts.map((p) => p.id);
    const customerIds = totals.topCustomers.map((c) => c.id);
    const products = new Map(
      (productIds.length ? await query<{ product_id: number; name: string }>(PRODUCT_NAMES_SQL, [productIds]) : []).map((p) => [p.product_id, p.name]),
    );
    const customers = new Map(
      (customerIds.length ? await query<{ customer_id: number; name: string; city: string }>(CUSTOMER_NAMES_SQL, [customerIds]) : []).map((c) => [
        c.customer_id,
        c,
      ]),
    );
    const summary: ReportSummary = {
      year: totals.year,
      orders: totals.orders,
      units: totals.units,
      revenue: totals.revenue,
      months: totals.months,
      topProducts: totals.topProducts.map(({ id, ...t }) => ({ name: products.get(id) ?? `Product ${id}`, ...t })),
      topCustomers: totals.topCustomers.map(({ id, ...t }) => {
        const c = customers.get(id);
        return { name: c?.name ?? `Customer ${id}`, city: c?.city ?? "", ...t };
      }),
      productsWithSales: totals.productsWithSales,
      customersWithSales: totals.customersWithSales,
    };
    await query(SAVE_REPORT_SQL, [params.reportId, JSON.stringify(summary), pagesRead, totals.orders]);
    return { ok: true as const };
  });
}

/** Step "expire-report": no approval came in time. */
export async function expireReport(params: ReportParams): Promise<{ ok: true } | Stopped> {
  return withReport(params, "it expired", async (query) => {
    await query(SET_STAGE_SQL, [
      params.reportId,
      "expired",
      "No admin approved the report in time, so it was not published. Start a new report to try again.",
    ]);
    return { ok: true as const };
  });
}

/**
 * Step "publish-report": the authority check at run time. The approval may be
 * days old by now, so right before publishing it re-checks, in D1, that the
 * approver is STILL an admin of the run's company (withReport has just
 * re-checked that the starter is still a member). If either has lost the
 * right, the report is refused with the reason and is not published.
 */
export async function publishReport(params: ReportParams, payload: unknown): Promise<{ ok: true } | Stopped> {
  return withReport(params, "it was published", async (query) => {
    const approval = approvalSchema.safeParse(payload);
    // Only approve_report sends this event, and it builds the payload itself;
    // anything else is refused rather than half-trusted.
    const approver = approval.success ? await currentMembership(params.envelope.orgId, approval.data.approverId) : null;
    if (!approval.success || approver === null || !REPORT_APPROVERS.includes(approver.role)) {
      const why = !approval.success
        ? "the approval could not be read"
        : approver === null
          ? "the admin who approved it is no longer a member of the company"
          : "the admin who approved it is no longer an admin of the company";
      const reason = `Refused: ${why}, so the report was not published. A current admin can approve a new report.`;
      await query(SET_STAGE_SQL, [params.reportId, "refused", reason]);
      return { ok: false as const, outcome: "refused" as const, reason };
    }
    await query(PUBLISH_REPORT_SQL, [params.reportId, approval.data.approverId]);
    return { ok: true as const };
  });
}

/** End a run as failed with a reason a person can act on (too many orders, or a step that kept failing). */
export async function failReport(params: ReportParams, reason: string): Promise<{ ok: true } | Stopped> {
  // No membership check: recording why the run stopped grants nothing. The
  // row must still be this company's and this user's.
  const route = await companyRoute(params.envelope.orgId);
  if (!route) return { ok: false, outcome: "no_company" };
  return forTenant(
    { ...route, requestId: params.envelope.requestId },
    async (query) => {
      const [row] = await query<Locked>(LOCK_REPORT_SQL, [params.reportId]);
      if (!row || row.started_by !== params.envelope.userId) return { ok: false as const, outcome: "not_found" as const };
      await query(SET_STAGE_SQL, [params.reportId, "failed", reason]);
      return { ok: true as const };
    },
    { write: true },
  );
}
