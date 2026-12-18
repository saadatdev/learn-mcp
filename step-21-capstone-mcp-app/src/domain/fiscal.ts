// Dates for a nonprofit's year. Pure functions: no database, no clock (the
// caller passes "today"), so they can be tested with any date.
//
// The client's fiscal year runs July to June (org_settings.fiscal_year_start_month
// = 7), and a fiscal year is named by the calendar year it ENDS in:
//
//   FY2027 = 1 July 2026 .. 30 June 2027
//
// With a January start (month 1) the fiscal year is the calendar year.

/** An ISO date, YYYY-MM-DD. */
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type DateRange = { from: string; to: string };

const pad = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DD for a UTC date. */
export function isoOf(date: Date): string {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** Noon UTC on an ISO date, so adding days never crosses a daylight-saving edge. */
export function dateOf(iso: string): Date {
  if (!ISO_DATE.test(iso)) throw new RangeError(`"${iso}" is not a YYYY-MM-DD date.`);
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d, 12));
}

export function addDays(iso: string, days: number): string {
  const date = dateOf(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return isoOf(date);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((dateOf(to).getTime() - dateOf(from).getTime()) / 86_400_000);
}

/** Today's date in a time zone (the nonprofit's, from org_settings), as YYYY-MM-DD. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  try {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return isoOf(now);
  }
}

/** The fiscal year a date falls in, named by the year it ends in. */
export function fiscalYearOf(iso: string, startMonth = 7): number {
  const [y, m] = iso.split("-").map(Number) as [number, number];
  return startMonth === 1 || m < startMonth ? y : y + 1;
}

/** The first and last day of a fiscal year. */
export function fiscalYearRange(fiscalYear: number, startMonth = 7): DateRange {
  const startYear = startMonth === 1 ? fiscalYear : fiscalYear - 1;
  const from = `${startYear}-${pad(startMonth)}-01`;
  return { from, to: addDays(`${startYear + 1}-${pad(startMonth)}-01`, -1) };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "FY2027 (Jul 2026 to Jun 2027)". */
export function fiscalYearLabel(fiscalYear: number, startMonth = 7): string {
  const { from, to } = fiscalYearRange(fiscalYear, startMonth);
  const month = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
  return `FY${fiscalYear} (${month(from)} to ${month(to)})`;
}

/**
 * How many months of the fiscal year have been reported, given the last month
 * with closed books (YYYY-MM-01): July 2026 is month 1 of FY2027. Null when
 * nothing has been reported.
 */
export function monthsIntoFiscalYear(lastMonth: string | null, fiscalYear: number, startMonth = 7): number | null {
  if (!lastMonth) return null;
  const { from } = fiscalYearRange(fiscalYear, startMonth);
  const months = (Number(lastMonth.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + (Number(lastMonth.slice(5, 7)) - Number(from.slice(5, 7))) + 1;
  return Math.min(12, Math.max(0, months));
}
