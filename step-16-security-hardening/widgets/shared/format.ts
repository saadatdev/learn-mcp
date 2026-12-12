// Number and date formatting for the widgets. Pure functions with no DOM, so
// test/widget-helpers.test.ts can check them in the Workers test runtime.

/** PKR amounts in the host's language: "PKR 12,345". Whole rupees unless there are paisa. */
export function money(amount: number, locale: string): string {
  const whole = Number.isInteger(amount);
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "PKR",
      currencyDisplay: "code",
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    // An unknown locale from the host: fall back to English.
    return money(amount, "en-US");
  }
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
