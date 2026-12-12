import type { Bar } from "../shared/chart";

// BarChart: plain HTML bars, so the chart resizes with the frame and needs no
// chart library. A timeline (months) is drawn as columns, oldest first; a
// ranking (products, customers) as horizontal bars, largest first. The caller
// orders and scales the bars (scaleBars or bars in widgets/shared/chart.ts) and
// passes a sentence describing the chart for screen readers.

export function BarChart({
  bars,
  timeline,
  format,
  short,
  axisLabel,
  label,
}: {
  bars: Bar[];
  /** Columns over time instead of ranked rows. */
  timeline: boolean;
  /** The full value, for titles and ranked rows. */
  format: (n: number) => string;
  /** A short value above each column ("1.2M"). Defaults to format. */
  short?: (n: number) => string;
  /** The text under each column ("Nov 26"). Defaults to the bar's label. */
  axisLabel?: (bar: Bar) => string;
  /** One sentence describing the chart, read by screen readers. */
  label: string;
}) {
  if (timeline) {
    return (
      <div role="img" aria-label={label}>
        <div className="columns" aria-hidden="true">
          {bars.map((bar) => (
            <div className="column" key={bar.key} title={`${bar.label}: ${format(bar.value)}`}>
              <span className="value">{(short ?? format)(bar.value)}</span>
              <div className="bar" style={{ height: `${bar.percent}%` }} />
            </div>
          ))}
        </div>
        <div className="axis" aria-hidden="true">
          {bars.map((bar) => (
            <span key={bar.key}>{axisLabel ? axisLabel(bar) : bar.label}</span>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="hbars" role="img" aria-label={label}>
      {bars.map((bar) => [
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
