import { change, count, money } from "../shared/format";

// KpiCards: a row of headline numbers, each with its change against the
// comparison period. The server computes every value and every change
// (the tools in src/tools/): the widget only formats them, so the number the
// user sees is the number the model was told.

export type Kpi = {
  metric: string;
  label: string;
  format: "money" | "count";
  value: number;
  previous: number | null;
  change: number | null;
};

function direction(value: number | null): "up" | "down" | "flat" {
  if (value === null || value === 0) return "flat";
  return value > 0 ? "up" : "down";
}

export function KpiCards({ metrics, comparisonLabel, locale }: { metrics: Kpi[]; comparisonLabel: string | null; locale: string }) {
  const show = (kpi: Kpi, n: number) => (kpi.format === "money" ? money(n, locale) : count(n, locale));
  return (
    <ul className="kpis">
      {metrics.map((kpi) => {
        const trend = direction(kpi.change);
        return (
          <li className="kpi" key={kpi.metric}>
            <span className="kpi-label">{kpi.label}</span>
            <strong className="kpi-value">{show(kpi, kpi.value)}</strong>
            {comparisonLabel && kpi.previous !== null ? (
              <span className={`kpi-change ${trend}`}>
                <span aria-hidden="true">{trend === "up" ? "▲ " : trend === "down" ? "▼ " : ""}</span>
                {change(kpi.change, locale)} vs {comparisonLabel} ({show(kpi, kpi.previous)})
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
