// Small text helpers shared by the domain modules.

/**
 * A pattern for ILIKE that matches `text` anywhere, with the user's own % and
 * _ taken literally. The pattern is always sent as a parameter, never pasted
 * into SQL; this only stops "100%" from matching everything.
 */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** "letter_of_inquiry" → "Letter of inquiry". */
export function humanize(code: string): string {
  const words = code.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A money amount for text answers: "$12,500" (or the company's currency code). */
export function moneyText(amount: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: Number.isInteger(amount) ? 0 : 2 }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

/** A list in a sentence: "a", "a and b", "a, b and c". */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
