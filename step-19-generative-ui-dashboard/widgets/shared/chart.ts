import type { SalesSummaryOutput, SummaryGroup } from "../../src/contracts/sales-summary";

// The SalesChart's arithmetic, kept apart from React so it can be tested
// (test/widget-helpers.test.ts). No DOM here.

export const METRICS = ["revenue", "orders", "units"] as const;
export type Metric = (typeof METRICS)[number];

export type Bar = { key: string; label: string; value: number; percent: number };

/**
 * Size bars as a percentage of the largest value. Shared by every chart in the
 * widget library (widgets/library/bar-chart.tsx): the sales chart and the
 * dashboard's chart panel. Rows keep the order they are given.
 */
export function scaleBars(rows: ReadonlyArray<{ key: string; label: string; value: number }>): Bar[] {
  const max = Math.max(0, ...rows.map((row) => row.value));
  return rows.map((row) => ({
    key: row.key,
    label: row.label,
    value: row.value,
    // An empty bar stays visible as a sliver (CSS min-width) rather than vanishing.
    percent: max > 0 ? Math.round((row.value / max) * 1000) / 10 : 0,
  }));
}

/**
 * One bar per row, sized as a percentage of the largest value. Months are
 * shown oldest first (the tool returns the latest first, so a limit keeps the
 * most recent); products and customers stay largest first.
 */
export function bars(rows: SalesSummaryOutput["rows"], groupBy: SummaryGroup, metric: Metric): Bar[] {
  const ordered = groupBy === "month" ? [...rows].reverse() : rows;
  return scaleBars(ordered.map((row) => ({ key: row.key, label: row.label, value: row[metric] })));
}

/** A sentence describing the chart, for screen readers (the chart's aria-label). */
export function describeChart(data: Pick<SalesSummaryOutput, "rows" | "groupBy">, metric: Metric, format: (n: number) => string): string {
  if (data.rows.length === 0) return "No sales to chart.";
  const top = [...data.rows].sort((a, b) => b[metric] - a[metric])[0]!;
  const noun = { month: "months", product: "products", customer: "customers" }[data.groupBy];
  return `Bar chart of ${metric} across ${data.rows.length} ${noun}. Highest: ${top.label}, ${format(top[metric])}.`;
}
