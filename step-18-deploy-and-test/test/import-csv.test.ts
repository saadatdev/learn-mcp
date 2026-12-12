import { describe, expect, it } from "vitest";
import { MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, parseCsv, readImportCsv } from "../src/imports/csv";
import { buildMessages, importMessageSchema } from "../src/imports/messages";
import { checkRow, orderNumber, orderNumberValue } from "../src/imports/rows";

// Step 12, prompt 4: what bulk_import_orders checks before anything is queued
// (size, header, row shape), how rows become queue messages, and the per-row
// rules the consumer applies later.

const HEADER = "order_date,customer_email,product,quantity";

describe("parseCsv", () => {
  it("reads quoted values with commas, quotes and line breaks, CRLF and a byte-order mark", () => {
    const parsed = parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n"two\nlines",z\r\n');
    expect(parsed).toEqual({
      ok: true,
      records: [
        { line: 1, fields: ["a", "b"] },
        { line: 2, fields: ["x, y", 'say "hi"'] },
        { line: 3, fields: ["two\nlines", "z"] },
      ],
    });
  });

  it("skips empty lines but keeps counting them, so line numbers match the file", () => {
    const parsed = parseCsv("a\n\n  \nb\n");
    expect(parsed).toEqual({ ok: true, records: [{ line: 1, fields: ["a"] }, { line: 4, fields: ["b"] }] });
  });

  it("refuses a quote that never closes, naming its line", () => {
    expect(parseCsv('a\n"open,b\nc')).toEqual({ ok: false, message: expect.stringMatching(/^Line 2 opens a quoted value/) });
  });
});

describe("readImportCsv", () => {
  it("accepts the columns in any order and any case, and numbers rows by their CSV line", () => {
    const read = readImportCsv(`Quantity,PRODUCT,customer_email,order_date\n3,"Wall plugs 8mm (pack of 100)",bilal@bilalhardware.example,2026-12-01\n`);
    expect(read).toEqual({
      ok: true,
      columns: ["quantity", "product", "customer_email", "order_date"],
      rows: [{ row: 2, values: { quantity: "3", product: "Wall plugs 8mm (pack of 100)", customer_email: "bilal@bilalhardware.example", order_date: "2026-12-01" } }],
    });
  });

  it("refuses a header with a missing, unknown or repeated column, saying what the columns are", () => {
    const read = readImportCsv("order_date,customer,product,product\n2026-12-01,x,y,z");
    expect(read.ok).toBe(false);
    const message = (read as { message: string }).message;
    expect(message).toContain('unknown column "customer"');
    expect(message).toContain("repeated column product");
    expect(message).toContain("missing columns customer_email, quantity");
    expect(message).toContain(`The columns are ${HEADER.split(",").join(", ")}`);
  });

  it("refuses a file with no rows, too many rows, or too many characters", () => {
    expect(readImportCsv(`${HEADER}\n`)).toEqual({ ok: false, message: "The CSV has a header but no rows to import." });
    expect(readImportCsv("")).toMatchObject({ ok: false, message: expect.stringMatching(/^The CSV is empty/) });
    const tooMany = [HEADER, ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, () => "2026-12-01,a@b.co,P,1")].join("\n");
    expect(readImportCsv(tooMany)).toMatchObject({ ok: false, message: expect.stringMatching(/has 1,001 rows; one import takes at most 1,000/) });
    expect(readImportCsv("x".repeat(MAX_IMPORT_CHARS + 1))).toMatchObject({ ok: false, message: expect.stringMatching(/the limit is 100,000/) });
  });

  it("keeps a row with the wrong number of values (or a huge value) as a failed row, not a refused file", () => {
    const read = readImportCsv(`${HEADER}\n2026-12-01,a@b.co,P\n2026-12-01,a@b.co,${"P".repeat(201)},1\n2026-12-01,a@b.co,P,1`);
    expect(read).toMatchObject({
      ok: true,
      rows: [
        { row: 2, problem: "Wrong number of values: the row has 3 values but the header has 4 columns." },
        { row: 3, problem: "Value too long: a value is longer than 200 characters." },
        { row: 4, values: { product: "P" } },
      ],
    });
  });
});

describe("buildMessages", () => {
  it("splits rows into batches of 50, each a valid message in the tenant envelope (no role, no tier)", () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ row: i + 2, values: { order_date: "2026-12-01", customer_email: "a@b.co", product: "P", quantity: "1" } }));
    const envelope = { orgId: "org_a", userId: "user_a", requestId: "req-1" };
    const messages = buildMessages(envelope, crypto.randomUUID(), rows);
    expect(messages.map((m) => [m.batch, m.rows.length, m.rows[0]!.row])).toEqual([
      [1, 50, 2],
      [2, 50, 52],
      [3, 20, 102],
    ]);
    for (const message of messages) {
      expect(importMessageSchema.parse(message)).toEqual(message);
      expect(Object.keys(message.envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
    }
  });

  it("refuses a message whose envelope carries a role (strict: no half-trusted extras)", () => {
    const [message] = buildMessages({ orgId: "org_a", userId: "user_a", requestId: "r" }, crypto.randomUUID(), [{ row: 2, problem: "x" }]);
    expect(importMessageSchema.safeParse({ ...message, envelope: { ...message!.envelope, role: "admin" } }).success).toBe(false);
  });
});

describe("checkRow", () => {
  const lookups = { customers: new Map([["bilal@bilalhardware.example", 7]]), products: new Map([["Hex nut M8 (box of 100)", 3]]) };
  const now = new Date("2026-12-11T12:00:00Z");
  const good = { order_date: "2026-12-01", customer_email: "Bilal@BilalHardware.example", product: "Hex nut M8 (box of 100)", quantity: "12" };

  it("turns a good row into an order (the email matched case-insensitively)", () => {
    expect(checkRow(good, lookups, now)).toEqual({ ok: true, order: { customerId: 7, productId: 3, quantity: 12, orderDate: "2026-12-01" } });
  });

  it.each([
    [{ product: "Golden hammer" }, /^Unknown product: no product named "Golden hammer" in your company's catalog\.$/],
    [{ customer_email: "nobody@example.com" }, /^Unknown customer: no customer with the email "nobody@example.com"/],
    [{ customer_email: "not-an-email" }, /^Bad email: /],
    [{ quantity: "0" }, /^Bad quantity: quantity "0" must be a whole number from 1 to 10000/],
    [{ quantity: "2.5" }, /^Bad quantity: /],
    [{ quantity: "ten" }, /^Bad quantity: /],
    [{ quantity: "10001" }, /^Bad quantity: /],
    [{ order_date: "2026-02-30" }, /^Bad date: order_date "2026-02-30" isn't a date/],
    [{ order_date: "12/01/2026" }, /^Bad date: /],
    [{ order_date: "1999-12-31" }, /^Bad date: order_date 1999-12-31 is before 2000-01-01/],
    [{ order_date: "2026-12-13" }, /^Bad date: order_date 2026-12-13 is in the future \(latest allowed: 2026-12-12\)/],
  ])("refuses %o with a reason that says what to fix", (change, reason) => {
    expect(checkRow({ ...good, ...change }, lookups, now)).toEqual({ ok: false, reason: expect.stringMatching(reason) });
  });

  it("reports every problem in a row at once, and allows tomorrow (UTC) for time zones", () => {
    expect(checkRow({ ...good, product: "X", quantity: "-1" }, lookups, now)).toEqual({ ok: false, reason: expect.stringMatching(/^Unknown product: .*; quantity "-1" must be/) });
    expect(checkRow({ ...good, order_date: "2026-12-12" }, lookups, now).ok).toBe(true);
  });

  it("numbers orders like NEXT_ORDER_NO_SQL", () => {
    expect([orderNumber(1042), orderNumber(10000), orderNumberValue("INV-1041") + 1]).toEqual(["INV-1042", "INV-10000", 1042]);
  });
});
