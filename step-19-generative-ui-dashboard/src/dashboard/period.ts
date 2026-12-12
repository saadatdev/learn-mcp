import type { Comparison, PeriodPreset, ResolvedPeriod } from "../contracts/dashboard";

// Step 19: the dashboard's period, worked out on the server from a preset (or
// a custom from/to) and today's date in UTC. Pure functions, no Worker APIs,
// so every rule here can be tested with a fixed "today".
//
// Dates are plain "YYYY-MM-DD" strings, and arithmetic is done on UTC dates,
// so no time zone can move a period by a day. Every period is inclusive at
// both ends, like list_orders' and get_sales_summary's from/to.

export class PeriodError extends Error {}

/** The earliest date a period may start: the same floor as order dates. */
export const EARLIEST_DATE = "2000-01-01";

const DAY_MS = 86_400_000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "YYYY-MM-DD" → a UTC Date at midnight. Throws on anything else. */
function parse(date: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const parsed = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!parsed || parsed.toISOString().slice(0, 10) !== date) throw new PeriodError(`"${date}" isn't a date (YYYY-MM-DD).`);
  return parsed;
}

const format = (date: Date): string => date.toISOString().slice(0, 10);
const utc = (year: number, monthIndex: number, day: number): Date => new Date(Date.UTC(year, monthIndex, day));
const addDays = (date: string, days: number): string => format(new Date(parse(date).getTime() + days * DAY_MS));
const daysBetween = (from: string, to: string): number => Math.round((parse(to).getTime() - parse(from).getTime()) / DAY_MS);

/** The first and last day of a month (monthIndex may run past 0..11; Date.UTC rolls the year). */
function monthRange(year: number, monthIndex: number): { from: string; to: string } {
  return { from: format(utc(year, monthIndex, 1)), to: format(utc(year, monthIndex + 1, 0)) };
}

/** The first and last day of the quarter that starts at quarterStartMonth (0, 3, 6 or 9, may run past). */
function quarterRange(year: number, quarterStartMonth: number): { from: string; to: string } {
  return { from: format(utc(year, quarterStartMonth, 1)), to: format(utc(year, quarterStartMonth + 3, 0)) };
}

/** A label for people: "November 2026", "Q3 2026", "2026", or "2026-01-05 to 2026-02-04". */
export function labelFor(from: string | null, to: string | null): string {
  if (from === null || to === null) return from === null && to === null ? "All time" : `${from ?? "the start"} to ${to ?? "today"}`;
  if (from === to) return from;
  const start = parse(from);
  const y = start.getUTCFullYear();
  const m = start.getUTCMonth();
  const end = to;
  if (start.getUTCDate() === 1) {
    if (monthRange(y, m).to === end) return `${MONTHS[m]} ${y}`;
    if (m % 3 === 0 && quarterRange(y, m).to === end) return `Q${m / 3 + 1} ${y}`;
    if (m === 0 && end === `${y}-12-31`) return String(y);
  }
  return `${from} to ${to}`;
}

/** A preset's dates, relative to today (UTC). all_time has none. */
export function presetRange(preset: PeriodPreset, today: string): { from: string | null; to: string | null } {
  const now = parse(today);
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const q = m - (m % 3);
  switch (preset) {
    case "this_month":
      return { from: monthRange(y, m).from, to: today };
    case "last_month":
      return monthRange(y, m - 1);
    case "this_quarter":
      return { from: quarterRange(y, q).from, to: today };
    case "last_quarter":
      return quarterRange(y, q - 3);
    case "this_year":
      return { from: `${y}-01-01`, to: today };
    case "last_year":
      return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
    case "last_30_days":
      return { from: addDays(today, -29), to: today };
    case "last_90_days":
      return { from: addDays(today, -89), to: today };
    case "all_time":
      return { from: null, to: null };
  }
}

/**
 * The period a dashboard covers. A custom from/to (both, or neither) wins
 * over the preset; with neither, the preset (default this_year). The label
 * names a "this_" period by its whole month, quarter or year ("Q4 2026"),
 * because the numbers are that period so far.
 */
export function resolvePeriod(
  input: { period?: PeriodPreset; from?: string; to?: string },
  today: string,
): ResolvedPeriod {
  parse(today);
  if (input.from !== undefined || input.to !== undefined) {
    if (input.from === undefined || input.to === undefined) {
      throw new PeriodError("Give both from and to for a custom period, or use period (for example last_quarter) instead.");
    }
    parse(input.from);
    parse(input.to);
    if (input.from > input.to) throw new PeriodError(`"from" (${input.from}) is after "to" (${input.to}). Swap them.`);
    if (input.from < EARLIEST_DATE) throw new PeriodError(`A period can't start before ${EARLIEST_DATE}.`);
    if (input.from > today) throw new PeriodError(`${input.from} is in the future: there are no sales to show yet.`);
    return { preset: null, from: input.from, to: input.to, label: labelFor(input.from, input.to) };
  }
  const preset = input.period ?? "this_year";
  const { from, to } = presetRange(preset, today);
  let label = labelFor(from, to);
  // "this_month" etc. end today: name the whole month, quarter or year they belong to.
  if (preset === "this_month" || preset === "this_quarter" || preset === "this_year") label = `${wholeLabel(preset, today)} so far`;
  if (preset === "last_30_days") label = "Last 30 days";
  if (preset === "last_90_days") label = "Last 90 days";
  return { preset, from, to, label };
}

function wholeLabel(preset: "this_month" | "this_quarter" | "this_year", today: string): string {
  const d = parse(today);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  if (preset === "this_month") return `${MONTHS[m]} ${y}`;
  if (preset === "this_quarter") return `Q${Math.floor(m / 3) + 1} ${y}`;
  return String(y);
}

/** The same calendar date a year earlier; 29 February becomes 28 February. */
function minusOneYear(date: string): string {
  const d = parse(date);
  const year = d.getUTCFullYear() - 1;
  const lastDay = utc(year, d.getUTCMonth() + 1, 0).getUTCDate();
  return format(utc(year, d.getUTCMonth(), Math.min(d.getUTCDate(), lastDay)));
}

/** For a custom period of whole months (from the 1st to a month's last day), how many months; otherwise 0. */
function wholeMonths(period: ResolvedPeriod): number {
  if (period.preset !== null || period.from === null || period.to === null) return 0;
  const start = parse(period.from);
  const end = parse(period.to);
  const endsMonth = end.getUTCDate() === utc(end.getUTCFullYear(), end.getUTCMonth() + 1, 0).getUTCDate();
  if (start.getUTCDate() !== 1 || !endsMonth) return 0;
  return (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth() + 1;
}

/**
 * The period the KPI cards compare with, or null (no comparison, or all_time,
 * which has nothing before it).
 *
 *  - previous_period: a whole month, quarter or year (or one so far) is
 *    compared with the one before it, to the same day (or to its end, when
 *    the period runs to the end of a month). A custom from/to of whole
 *    months (the 1st to a month's last day) is compared with the same number
 *    of whole months before it (Q1 with Q4). Any other period is compared
 *    with the same number of days just before it.
 *  - same_period_last_year: the same dates a year earlier.
 *
 * A comparison that would start before EARLIEST_DATE is dropped (null).
 */
export function comparisonPeriod(period: ResolvedPeriod, compareTo: Comparison): ResolvedPeriod | null {
  if (compareTo === "none" || period.from === null || period.to === null) return null;
  let from: string;
  let to: string;
  if (compareTo === "same_period_last_year") {
    from = minusOneYear(period.from);
    to = minusOneYear(period.to);
  } else {
    const start = parse(period.from);
    const y = start.getUTCFullYear();
    const m = start.getUTCMonth();
    const span =
      period.preset === "this_month" || period.preset === "last_month"
        ? 1
        : period.preset === "this_quarter" || period.preset === "last_quarter"
          ? 3
          : period.preset === "this_year" || period.preset === "last_year"
            ? 12
            : wholeMonths(period);
    if (span > 0) {
      // The span before, up to the same day of it (clamped: 31 March compares with 28/29 February).
      from = format(utc(y, m - span, 1));
      const end = parse(period.to);
      const monthsIn = (end.getUTCFullYear() - y) * 12 + end.getUTCMonth() - m;
      const lastDay = utc(y, m - span + monthsIn + 1, 0).getUTCDate();
      // A period that runs to the end of its month compares with whole months too (November with all of October).
      const endsMonth = end.getUTCDate() === utc(end.getUTCFullYear(), end.getUTCMonth() + 1, 0).getUTCDate();
      to = format(utc(y, m - span + monthsIn, endsMonth ? lastDay : Math.min(end.getUTCDate(), lastDay)));
    } else {
      const days = daysBetween(period.from, period.to) + 1;
      to = addDays(period.from, -1);
      from = addDays(period.from, -days);
    }
  }
  if (from < EARLIEST_DATE) return null;
  return { preset: null, from, to, label: labelFor(from, to) };
}
