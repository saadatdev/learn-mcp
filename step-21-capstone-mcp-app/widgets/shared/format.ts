// Number and date formatting for the widgets. Pure functions with no DOM, so
// test/widget-helpers.test.ts can check them in the Workers test runtime.

/** Money in the host's language and the nonprofit's currency (USD by default): "$12,345". Whole dollars unless there are cents. */
export function money(amount: number, locale: string, currency = "USD"): string {
  const whole = Number.isInteger(amount);
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    // An unknown locale (or currency) from the host: fall back to English dollars.
    return locale === "en-US" && currency === "USD" ? `$${amount.toFixed(whole ? 0 : 2)}` : money(amount, "en-US", "USD");
  }
}

/** A student count as the server sent it: a number, "<5" or "hidden". Strings are shown as they are. */
export function shown(value: number | string | null, locale: string): string {
  if (value === null) return "–";
  return typeof value === "number" ? count(value, locale) : value;
}

/** Short amounts for bar labels: "1.2M", "45K". */
export function compact(amount: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(amount);
  } catch {
    return compact(amount, "en-US");
  }
}

export function count(n: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale).format(n);
  } catch {
    return String(n);
  }
}

/** "2026-11" → "Nov 2026" (or the host language's version). Anything else is returned as it is. */
export function monthLabel(key: string, locale: string, short = false): string {
  const match = /^(\d{4})-(\d{2})$/.exec(key);
  if (!match) return key;
  // Noon UTC on the 1st, formatted in UTC, so no time zone can move it into another month.
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1, 12));
  const options: Intl.DateTimeFormatOptions = short
    ? { month: "short", year: "2-digit", timeZone: "UTC" }
    : { month: "long", year: "numeric", timeZone: "UTC" };
  try {
    return new Intl.DateTimeFormat(locale, options).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-US", options).format(date);
  }
}

/** A share such as 0.237 as "23.7%". */
export function percent(share: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(share);
  } catch {
    return percent(share, "en-US");
  }
}

/** A change such as 0.12 as "+12%", -0.05 as "−5%"; null (no comparison) as "–". */
export function change(value: number | null, locale: string): string {
  if (value === null) return "–";
  try {
    return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" }).format(value);
  } catch {
    return change(value, "en-US");
  }
}

/** The column formats a table can use. */
export type CellFormat = "text" | "date" | "money" | "count" | "percent";

/** One table cell as text. Always text: a cell is never put into the page as HTML. */
export function cell(value: string | number | null | undefined, format: CellFormat, locale: string): string {
  if (value === null || value === undefined || value === "") return "–";
  if (typeof value === "string") return value;
  switch (format) {
    case "money":
      return money(value, locale);
    case "count":
      return count(value, locale);
    case "percent":
      return percent(value, locale);
    default:
      return String(value);
  }
}
