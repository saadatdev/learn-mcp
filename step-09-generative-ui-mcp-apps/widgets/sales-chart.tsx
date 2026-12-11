import { useEffect, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { SUMMARY_GROUPS, type SalesSummaryOutput, type SummaryGroup, salesSummaryOutputSchema } from "../src/contracts/sales-summary";
import { METRICS, type Metric, bars, describeChart } from "./shared/chart";
import { compact, count, monthLabel, money } from "./shared/format";
import { Status, mount } from "./shared/status";
import { callTool, useToolResult } from "./shared/use-tool-result";

// SalesChart: the screen for get_sales_summary. It draws the totals the model
// asked for as bars (months as columns over time, products and customers as
// ranked rows), and lets the user:
//  - switch between revenue, orders and units: no server call, the data is here;
//  - regroup by month, product or customer: get_sales_summary again, called
//    through the host with the user's own token, for the same date range.

const GROUP_LABEL: Record<SummaryGroup, string> = { month: "Month", product: "Product", customer: "Customer" };
const METRIC_LABEL: Record<Metric, string> = { revenue: "Revenue", orders: "Orders", units: "Units" };

function Chart({ data, metric, locale }: { data: SalesSummaryOutput; metric: Metric; locale: string }) {
  const format = (n: number) => (metric === "revenue" ? money(n, locale) : count(n, locale));
  const shown = bars(data.rows, data.groupBy, metric);
  const label = describeChart(data, metric, format);

  if (data.groupBy === "month") {
    return (
      <div role="img" aria-label={label}>
        <div className="columns" aria-hidden="true">
          {shown.map((bar) => (
            <div className="column" key={bar.key} title={`${monthLabel(bar.key, locale)}: ${format(bar.value)}`}>
              <span className="value">{metric === "revenue" ? compact(bar.value, locale) : count(bar.value, locale)}</span>
              <div className="bar" style={{ height: `${bar.percent}%` }} />
            </div>
          ))}
        </div>
        <div className="axis" aria-hidden="true">
          {shown.map((bar) => (
            <span key={bar.key}>{monthLabel(bar.key, locale, true)}</span>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="hbars" role="img" aria-label={label}>
      {shown.map((bar) => [
        <span className="name" key={`${bar.key}-name`} title={bar.label} aria-hidden="true">
          {bar.label}
        </span>,
        <div className="track" key={`${bar.key}-bar`} aria-hidden="true">
          <div className="bar" style={{ width: `${bar.percent}%` }} />
        </div>,
        <span className="num" key={`${bar.key}-value`} aria-hidden="true">
          {format(bar.value)}
        </span>,
      ])}
    </div>
  );
}

function DataTable({ data, locale }: { data: SalesSummaryOutput; locale: string }) {
  return (
    <details>
      <summary>Show the numbers as a table</summary>
      <div className="table-wrap" style={{ marginTop: 8 }}>
        <table>
          <thead>
            <tr>
              <th scope="col">{GROUP_LABEL[data.groupBy]}</th>
              <th scope="col" className="num">Orders</th>
              <th scope="col" className="num">Units</th>
              <th scope="col" className="num">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr key={row.key}>
                <th scope="row" style={{ fontWeight: 400 }}>
                  {data.groupBy === "month" ? monthLabel(row.key, locale) : row.label}
                </th>
                <td className="num">{count(row.orders, locale)}</td>
                <td className="num">{count(row.units, locale)}</td>
                <td className="num">{money(row.revenue, locale)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Summary({ app, first, locale }: { app: App | null; first: SalesSummaryOutput; locale: string }) {
  const [data, setData] = useState(first);
  const [metric, setMetric] = useState<Metric>("revenue");
  const [loading, setLoading] = useState<SummaryGroup | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(first);
    setError(null);
  }, [first]);

  async function regroup(groupBy: SummaryGroup) {
    if (!app || groupBy === data.groupBy) return;
    setLoading(groupBy);
    setError(null);
    const args: Record<string, unknown> = { groupBy, limit: Math.max(first.rows.length, 12) };
    if (data.from) args.from = data.from;
    if (data.to) args.to = data.to;
    const next = await callTool(app, "get_sales_summary", args, salesSummaryOutputSchema);
    setLoading(null);
    if (next.status === "ready") setData(next.data);
    else setError(next.status === "error" ? next.message : "The request was cancelled.");
  }

  if (!data.companyHasSalesData) return <p className="empty">Your company has no sales yet.</p>;

  const range = data.from || data.to ? `${data.from ?? "the start"} to ${data.to ?? "today"}` : "all time";
  return (
    <>
      <p className="sub">
        {range} · {count(data.totals.orders, locale)} orders · {count(data.totals.units, locale)} units ·{" "}
        {money(data.totals.revenue, locale)}
      </p>
      <div className="toolbar" role="group" aria-label="Group by">
        <span className="label">Group by</span>
        {SUMMARY_GROUPS.map((group) => (
          <button
            type="button"
            key={group}
            aria-pressed={data.groupBy === group}
            disabled={loading !== null || !app}
            onClick={() => void regroup(group)}
          >
            {loading === group ? "Loading…" : GROUP_LABEL[group]}
          </button>
        ))}
      </div>
      <div className="toolbar" role="group" aria-label="Measure">
        <span className="label">Show</span>
        {METRICS.map((m) => (
          <button type="button" key={m} aria-pressed={metric === m} onClick={() => setMetric(m)}>
            {METRIC_LABEL[m]}
          </button>
        ))}
      </div>
      {error ? (
        <p className="note error" role="alert">
          {error}
        </p>
      ) : null}
      {data.totals.orders === 0 ? (
        <p className="empty">No sales in this date range.</p>
      ) : (
        <>
          <Chart data={data} metric={metric} locale={locale} />
          {data.moreGroups ? (
            <p className="muted" style={{ marginTop: 8 }}>
              Showing {data.rows.length} of {data.groups}. Ask in the chat to see more.
            </p>
          ) : null}
          <DataTable data={data} locale={locale} />
        </>
      )}
    </>
  );
}

function SalesChart() {
  const { app, connected, connectError, state, locale } = useToolResult("Stockroom sales chart", salesSummaryOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">Sales</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Adding up your sales…">
        {(data) => <Summary app={app} first={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<SalesChart />);
