import { count, money } from "../shared/format";

// ReportSummary: a finished sales report's totals and top products. Used by
// the report-progress screen (task-status) and the dashboard's report panel.

export function ReportSummary({
  from,
  to,
  totals,
  topProducts,
  locale,
}: {
  from: string;
  to: string;
  totals: { orders: number; units: number; revenue: number };
  topProducts: Array<{ name: string; revenue: number }>;
  locale: string;
}) {
  return (
    <>
      <p>
        <strong>{money(totals.revenue, locale)}</strong> from {count(totals.orders, locale)} orders ({count(totals.units, locale)} units),{" "}
        {from} to {to}.
      </p>
      {topProducts.length > 0 && (
        <ul className="lines" aria-label="Top products">
          {topProducts.slice(0, 5).map((product) => (
            <li key={product.name}>
              <span>{product.name}</span>
              <span className="num">{money(product.revenue, locale)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
