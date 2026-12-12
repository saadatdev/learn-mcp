import { useEffect, useMemo, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import {
  type DashboardOutput,
  type PanelResult,
  type PeriodPreset,
  WIDGET_PERIODS,
  dashboardOutputSchema,
} from "../src/contracts/dashboard";
import { describeChangedView } from "../src/contracts/dashboard-text";
import type { OrderFormOutput } from "../src/contracts/order-form";
import { BarChart } from "./library/bar-chart";
import { DataTable } from "./library/data-table";
import { KpiCards } from "./library/kpi-cards";
import { OrderForm, tellModelSaved } from "./library/order-form";
import { Panel } from "./library/panel";
import { ReportSummary } from "./library/report-summary";
import { scaleBars } from "./shared/chart";
import { compact, count, monthLabel, money } from "./shared/format";
import { Status, mount } from "./shared/status";
import { callTool, useToolResult } from "./shared/use-tool-result";

// Dashboard: the screen for show_dashboard (step 19), the intent-driven sales
// dashboard. The model reads the user's question and composes a layout from
// approved panel types only (src/contracts/dashboard.ts); the server checks
// the layout, fills every panel with the caller's own company's data and
// decides what this user may see; this screen draws each panel with a part
// from the widget library (widgets/library/).
//
//   model ──show_dashboard({period, panels})──► server ──► this screen
//   period button ──app.callServerTool("show_dashboard", same layout, new period)──► host ──► /mcp
//   then ──app.updateModelContext(what the screen now shows)──► the model
//
// The screen never sends a company, a user or a role, and it never hides a
// panel on its own: a panel the user may not see arrives as "not_allowed",
// already without data.

const PERIOD_LABEL: Record<PeriodPreset, string> = {
  this_month: "This month",
  last_month: "Last month",
  this_quarter: "This quarter",
  last_quarter: "Last quarter",
  this_year: "This year",
  last_year: "Last year",
  last_30_days: "Last 30 days",
  last_90_days: "Last 90 days",
  all_time: "All time",
};

const STAGE_LABEL: Record<string, string> = {
  confirming: "Waiting for the user to confirm",
  starting: "Starting",
  reading: "Reading orders",
  awaiting_approval: "Ready for approval",
  published: "Published",
  failed: "Failed",
  refused: "Refused",
  cancelled: "Cancelled",
};

function ChartPanel({ panel, locale }: { panel: Extract<PanelResult, { type: "chart" }>; locale: string }) {
  const data = panel.data;
  if (!data) return null;
  const money_ = data.metric === "revenue";
  const format = (n: number) => (money_ ? money(n, locale) : count(n, locale));
  const timeline = data.groupBy === "month";
  // The server sends months newest first; a timeline reads oldest first.
  const rows = timeline ? [...data.rows].reverse().map((row) => ({ ...row, label: monthLabel(row.key, locale) })) : data.rows;
  const top = [...data.rows].sort((a, b) => b.value - a.value)[0];
  const label = top
    ? `Bar chart of ${data.metric} by ${data.groupBy}, ${data.rows.length} bars. Highest: ${top.label}, ${format(top.value)}.`
    : "No sales to chart.";
  return (
    <>
      <BarChart
        bars={scaleBars(rows)}
        timeline={timeline}
        format={format}
        short={(n) => (money_ ? compact(n, locale) : count(n, locale))}
        axisLabel={(bar) => monthLabel(bar.key, locale, true)}
        label={label}
      />
      {data.more ? (
        <p className="muted">
          Showing {data.rows.length} of {data.groups}. Ask in the chat to see more.
        </p>
      ) : null}
    </>
  );
}

function TablePanel({ panel, locale }: { panel: Extract<PanelResult, { type: "table" }>; locale: string }) {
  const data = panel.data;
  if (!data) return null;
  return (
    <>
      <DataTable columns={data.columns} rows={data.rows} caption={panel.title} locale={locale} />
      {data.more ? (
        <p className="muted">
          Showing {data.rows.length} of {count(data.totalRows, locale)}. Ask in the chat to see more.
        </p>
      ) : null}
    </>
  );
}

function ReportPanel({ panel, locale }: { panel: Extract<PanelResult, { type: "report" }>; locale: string }) {
  const data = panel.data;
  if (!data) return null;
  return (
    <>
      <p className="sub">
        {data.from} to {data.to} · {STAGE_LABEL[data.stage] ?? data.stage}
        {data.startedByYou ? "" : " · started by a colleague"}
      </p>
      {data.totals ? (
        <ReportSummary from={data.from} to={data.to} totals={data.totals} topProducts={data.topProducts} locale={locale} />
      ) : (
        <p className="note info" role="status">
          {data.finished ? "This report finished without totals." : `${count(data.ordersRead, locale)} orders read so far.`}
        </p>
      )}
    </>
  );
}

function DraftPanel({ panel, locale }: { panel: Extract<PanelResult, { type: "draft" }>; locale: string }) {
  const data = panel.data;
  if (!data) return null;
  return (
    <>
      <p className="sub">
        {data.customerEmail ? `For ${data.customerEmail}` : "No customer yet"}
        {data.orderDate ? ` · dated ${data.orderDate}` : ""}
      </p>
      <ul className="lines" aria-label="Draft lines">
        {data.lines.map((line) => (
          <li key={line.product}>
            <span>
              {count(line.quantity, locale)} × {line.product}
            </span>
            <span className="num">{line.lineTotal === null ? "not in catalog" : money(line.lineTotal, locale)}</span>
          </li>
        ))}
      </ul>
      <p>
        Estimated total <strong>{money(data.estimatedTotal, locale)}</strong> at today's catalog prices. Submit it from the chat.
      </p>
    </>
  );
}

function ImportsPanel({ panel, locale }: { panel: Extract<PanelResult, { type: "imports" }>; locale: string }) {
  const data = panel.data;
  if (!data) return null;
  return (
    <>
      <p className="sub">
        {data.label ?? "Bulk import"} · started {data.startedAt.slice(0, 10)} · {data.status}
      </p>
      <ul className="lines">
        <li>
          <span>Imported</span>
          <span className="num">
            {count(data.imported, locale)} of {count(data.totalRows, locale)}
          </span>
        </li>
        <li>
          <span>Failed</span>
          <span className="num">{count(data.failed, locale)}</span>
        </li>
        <li>
          <span>Still to do</span>
          <span className="num">{count(data.notProcessed, locale)}</span>
        </li>
      </ul>
      {data.reason ? (
        <p className="note warning" role="status">
          {data.reason}
        </p>
      ) : null}
    </>
  );
}

function OrderFormPanel({ app, panel, locale }: { app: App | null; panel: Extract<PanelResult, { type: "order_form" }>; locale: string }) {
  const data = panel.data;
  // The form starts again whenever its data object changes, so build it once per result.
  const form = useMemo<OrderFormOutput | null>(
    () =>
      data && {
        // The server sends this panel only to a user whose current role may create orders;
        // create_order checks the role again right before it writes.
        canCreate: true,
        customers: data.customers,
        products: data.products,
        moreCustomers: data.moreCustomers,
        moreProducts: data.moreProducts,
        prefill: { customerEmail: null, orderDate: null, lines: [], unmatched: [] },
        dates: data.dates,
      },
    [data],
  );
  if (!form) return null;
  return <OrderForm app={app} data={form} locale={locale} onSaved={(order) => tellModelSaved(app, order, "the dashboard's order form")} />;
}

function PanelBody({ app, panel, comparison, locale }: { app: App | null; panel: PanelResult; comparison: string | null; locale: string }) {
  switch (panel.type) {
    case "kpis":
      return panel.data ? <KpiCards metrics={panel.data.metrics} comparisonLabel={comparison} locale={locale} /> : null;
    case "chart":
      return <ChartPanel panel={panel} locale={locale} />;
    case "table":
      return <TablePanel panel={panel} locale={locale} />;
    case "report":
      return <ReportPanel panel={panel} locale={locale} />;
    case "draft":
      return <DraftPanel panel={panel} locale={locale} />;
    case "imports":
      return <ImportsPanel panel={panel} locale={locale} />;
    case "order_form":
      return <OrderFormPanel app={app} panel={panel} locale={locale} />;
  }
}

const WIDE: readonly PanelResult["type"][] = ["kpis", "table", "order_form"];

function Dashboard({ app, first, locale }: { app: App | null; first: DashboardOutput; locale: string }) {
  const [data, setData] = useState(first);
  const [loading, setLoading] = useState<PeriodPreset | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A new result from the model replaces whatever the user changed on screen.
  useEffect(() => {
    setData(first);
    setError(null);
  }, [first]);

  async function changePeriod(period: PeriodPreset) {
    if (!app || loading || period === data.period.preset) return;
    setLoading(period);
    setError(null);
    // The same layout, for another period. Nothing else: the server decides the
    // company, the user and what they may see.
    const next = await callTool(
      app,
      "show_dashboard",
      { title: data.title, period, compareTo: data.compareTo, panels: data.layout },
      dashboardOutputSchema,
    );
    setLoading(null);
    if (next.status !== "ready") {
      setError(next.status === "error" ? next.message : "The request was cancelled.");
      return;
    }
    setData(next.data);
    // Tell the model quietly what the user is now looking at, so "why did it
    // drop?" is answered about this period. Hosts that don't support it refuse; that's fine.
    app.updateModelContext({ content: [{ type: "text", text: describeChangedView(next.data) }] }).catch(() => undefined);
  }

  return (
    <>
      <p className="sub">
        {data.period.label}
        {data.comparison ? ` · compared with ${data.comparison.label}` : ""}
      </p>
      <div className="toolbar" role="group" aria-label="Period">
        <span className="label">Period</span>
        {WIDGET_PERIODS.map((period) => (
          <button
            type="button"
            key={period}
            aria-pressed={data.period.preset === period}
            disabled={loading !== null || !app}
            onClick={() => void changePeriod(period)}
          >
            {loading === period ? "Loading…" : PERIOD_LABEL[period]}
          </button>
        ))}
      </div>
      {error ? (
        <p className="note error" role="alert">
          {error}
        </p>
      ) : null}
      {!data.companyHasSalesData ? (
        <p className="note info" role="status">
          Your company has no sales yet, so the sales panels are empty.
        </p>
      ) : null}
      <div className="dashboard">
        {data.panels.map((panel) => (
          <Panel
            key={`${panel.index}-${panel.type}`}
            id={`panel-${panel.index}`}
            title={panel.title}
            status={panel.status}
            message={panel.message}
            wide={WIDE.includes(panel.type)}
          >
            <PanelBody app={app} panel={panel} comparison={data.comparison?.label ?? null} locale={locale} />
          </Panel>
        ))}
      </div>
    </>
  );
}

function DashboardScreen() {
  const { app, connected, connectError, state, locale } = useToolResult("Stockroom dashboard", dashboardOutputSchema);
  const title = state.status === "ready" ? state.data.title : "Sales dashboard";
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">{title}</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Building your dashboard…">
        {(data) => <Dashboard app={app} first={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<DashboardScreen />);
