// Chart arithmetic, kept apart from React so it can be tested. No DOM here.

export type Bar = { key: string; label: string; value: number; percent: number };

/**
 * Size bars as a percentage of the largest value. Shared by every chart in the
 * widget library (widgets/library/bar-chart.tsx). Rows keep the order they are given.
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

/** A sentence describing a ranked bar chart, for screen readers (the chart's aria-label). */
export function describeBars(bars: readonly Bar[], what: string, format: (n: number) => string): string {
  if (bars.length === 0) return `No ${what} to chart.`;
  const top = [...bars].sort((a, b) => b.value - a.value)[0]!;
  return `Bar chart of ${what} across ${bars.length} rows. Highest: ${top.label}, ${format(top.value)}.`;
}
