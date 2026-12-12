import { EARLIEST_ORDER_DATE, MAX_QUANTITY } from "../contracts/order-form";
import { UNSAFE_TEXT } from "../security/untrusted";
import type { ImportValues } from "./csv";

// Checking one CSV row (step 12). Pure: the consumer looks up the batch's
// customers and products first, then asks this whether each row makes a
// valid order. A row that doesn't gets a reason a person can act on, written
// as "<kind>: <detail>" so get_import_status can count failures by kind.

/** What a valid row becomes. */
export type RowOrder = { customerId: number; productId: number; quantity: number; orderDate: string };

export type RowCheck = { ok: true; order: RowOrder } | { ok: false; reason: string };

/** The batch's customers (by lower-cased email) and products (by exact name), in the caller's company only. */
export type RowLookups = { customers: Map<string, number>; products: Map<string, number> };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const WHOLE_NUMBER = /^\d{1,9}$/;

/**
 * A value quoted in a reason, cut short so one long cell can't fill the status.
 * Step 16: the cell is outsider-written, and the reason is shown to a model by
 * get_import_status, so control, invisible and direction-changing characters
 * become "?" and quotes become apostrophes (it can't close its own quotes).
 */
export function quote(value: string, max = 60): string {
  const safe = value.replace(new RegExp(UNSAFE_TEXT.source, "gu"), "?").replace(/"/g, "'");
  return `"${safe.length > max ? `${safe.slice(0, max - 1)}…` : safe}"`;
}

/** Is it a real calendar date (not 2026-02-30)? */
function realDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Check one row against the same rules as create_order: a date from 2000 up to
 * tomorrow in UTC, an existing customer and product of this company, and a
 * whole quantity from 1 to MAX_QUANTITY. Every problem in the row is reported
 * at once, so the user can fix it in one go.
 */
export function checkRow(values: ImportValues, lookups: RowLookups, now = new Date()): RowCheck {
  const problems: Array<[kind: string, detail: string]> = [];
  const tomorrow = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);

  const orderDate = values.order_date;
  if (!DATE.test(orderDate) || !realDate(orderDate)) {
    problems.push(["Bad date", `order_date ${quote(orderDate)} isn't a date written YYYY-MM-DD`]);
  } else if (orderDate < EARLIEST_ORDER_DATE) {
    problems.push(["Bad date", `order_date ${orderDate} is before ${EARLIEST_ORDER_DATE}`]);
  } else if (orderDate > tomorrow) {
    problems.push(["Bad date", `order_date ${orderDate} is in the future (latest allowed: ${tomorrow})`]);
  }

  const email = values.customer_email.toLowerCase();
  const customerId = lookups.customers.get(email);
  if (!EMAIL.test(email)) problems.push(["Bad email", `customer_email ${quote(values.customer_email)} isn't an email address`]);
  else if (customerId === undefined) problems.push(["Unknown customer", `no customer with the email ${quote(email)} in your company`]);

  const productId = lookups.products.get(values.product);
  if (values.product === "") problems.push(["Unknown product", "the product is empty"]);
  else if (productId === undefined) problems.push(["Unknown product", `no product named ${quote(values.product)} in your company's catalog`]);

  const quantity = WHOLE_NUMBER.test(values.quantity) ? Number(values.quantity) : Number.NaN;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    problems.push(["Bad quantity", `quantity ${quote(values.quantity, 20)} must be a whole number from 1 to ${MAX_QUANTITY}`]);
  }

  if (problems.length || customerId === undefined || productId === undefined) {
    // The first problem names the kind; the rest are listed after it.
    const [[kind]] = problems as [[string, string]];
    return { ok: false, reason: `${kind}: ${problems.map(([, detail]) => detail).join("; ")}.`.slice(0, 300) };
  }
  return { ok: true, order: { customerId, productId, quantity, orderDate } };
}

/** INV-<n>, padded like NEXT_ORDER_NO_SQL: at least four digits, never cut (1042 -> INV-1042, 10000 -> INV-10000). */
export function orderNumber(n: number): string {
  return `INV-${String(n).padStart(4, "0")}`;
}

/** The number in an INV-NNNN order number. */
export function orderNumberValue(orderNo: string): number {
  const match = /^INV-(\d{1,15})$/.exec(orderNo);
  if (!match) throw new Error(`Not an order number: ${orderNo}`);
  return Number(match[1]);
}
