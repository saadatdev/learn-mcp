import type { DashboardOutput, PanelResult } from "./dashboard";

// Step 19: the dashboard in words. Pure (no Worker or DOM APIs), so it is used
// in two places that must agree:
//  - show_dashboard's text answer: what a client without MCP Apps shows, and
//    what the model reads about the screen it just chose;
//  - the Dashboard widget's updateModelContext, after the user changes the
//    period inside the widget, so the model's next answer is about what the
//    user now sees (book lesson 20.8), not the period it first asked for.
// Kept short: the headline numbers, never every row.

const MONEY = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const COUNT = new Intl.NumberFormat("en-US");

function change(value: number | null): string {
  if (value === null) return "";
  const pct = Math.round(value * 100);
  return ` (${pct > 0 ? "+" : ""}${pct}%)`;
}

function panelText(panel: PanelResult): string {
  // Messages are sentences already; drop their full stop so the summary doesn't print two.
  if (panel.status !== "ok" || panel.data === null) return `${panel.title}: ${(panel.message ?? panel.status).replace(/\.+$/, "")}.`;
  switch (panel.type) {
    case "kpis":
      return `${panel.title}: ${panel.data.metrics
        .map((m) => `${m.label} ${m.format === "money" ? `PKR ${MONEY.format(m.value)}` : COUNT.format(m.value)}${change(m.change)}`)
        .join(", ")}.`;
    case "chart": {
      const rows = panel.data.groupBy === "month" ? [...panel.data.rows].reverse() : panel.data.rows;
      const unit = panel.data.metric === "revenue" ? "PKR " : "";
      const shown = rows.slice(0, 4).map((r) => `${r.label} ${unit}${MONEY.format(r.value)}`).join("; ");
      return `${panel.title} (${panel.data.metric} by ${panel.data.groupBy}): ${shown}${rows.length > 4 ? "; …" : ""}.`;
    }
    case "table":
      return `${panel.title}: ${panel.data.rows.length} of ${panel.data.totalRows} ${panel.data.source === "orders" ? "orders" : "rows"} shown.`;
    case "report":
      return `${panel.title}: report ${panel.data.from} to ${panel.data.to} is ${panel.data.stage.replace("_", " ")}` +
        `${panel.data.totals ? `, PKR ${MONEY.format(panel.data.totals.revenue)} from ${COUNT.format(panel.data.totals.orders)} orders` : ""}.`;
    case "draft":
      return `${panel.title}: ${panel.data.lines.length} line(s), estimated PKR ${MONEY.format(panel.data.estimatedTotal)}` +
        `${panel.data.customerEmail ? ` for ${panel.data.customerEmail}` : ", no customer yet"}.`;
    case "imports":
      return `${panel.title}: ${panel.data.status}, ${COUNT.format(panel.data.imported)} of ${COUNT.format(panel.data.totalRows)} rows imported, ` +
        `${COUNT.format(panel.data.failed)} failed.`;
    case "order_form":
      return `${panel.title}: a form with ${panel.data.customers.length} customers and ${panel.data.products.length} products.`;
  }
}

/** The whole dashboard in a few sentences. */
export function describeDashboard(output: DashboardOutput): string {
  if (!output.companyHasSalesData && output.panels.every((p) => p.type === "kpis" || p.type === "chart" || p.type === "table")) {
    return `${output.title}: this company has no sales data yet, so there is nothing to show. Tell the user their sales tables are empty.`;
  }
  const compared = output.comparison ? ` Changes are against ${output.comparison.label}.` : "";
  return `${output.title}, ${output.period.label}.${compared} ${output.panels.map(panelText).join(" ")}`;
}

/** What the widget tells the model after the user changes the period on screen. */
export function describeChangedView(output: DashboardOutput): string {
  return (
    `The user changed the dashboard on screen to ${output.period.label}` +
    `${output.period.from ? ` (${output.period.from} to ${output.period.to})` : ""}. It now shows: ${describeDashboard(output)} ` +
    "Answer follow-up questions about this period unless the user names another."
  );
}
