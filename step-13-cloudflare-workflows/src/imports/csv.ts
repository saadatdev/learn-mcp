// Reading the CSV that bulk_import_orders receives (step 12).
//
// The tool checks only what must be right before anything is queued: the
// size, the header, and that each row has as many values as the header has
// columns. Whether a row's values make a valid order (a real customer and
// product, a sensible quantity) is checked later, row by row, by the queue
// consumer (src/imports/rows.ts), which records a reason for each bad row.

/** The CSV passes through the model's context, so it stays small (see NOTES.md, "file uploads"). */
export const MAX_IMPORT_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 1_000;
/** Rows per queue message: one message is one Neon transaction in the consumer. */
export const IMPORT_BATCH_SIZE = 50;
/** No single value needs more; a longer one is a row problem, not a reason to refuse the file. */
export const MAX_VALUE_LENGTH = 200;

export const REQUIRED_COLUMNS = ["order_date", "customer_email", "product", "quantity"] as const;
/**
 * No price column on purpose: like create_order, an imported order is priced
 * at the catalog price when it is written, never at a price from the file.
 */
export const IMPORT_COLUMNS = REQUIRED_COLUMNS;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

/** One data row's raw values, by column, trimmed. */
export type ImportValues = Record<ImportColumn, string>;

/**
 * One data row, numbered by its line in the CSV (the header is line 1), the
 * way a spreadsheet numbers rows. A row whose shape is already wrong carries
 * the problem instead of values ("<kind>: <detail>.", like the consumer's
 * reasons), and is reported failed with exactly that reason.
 */
export type ImportRow = { row: number; values: ImportValues } | { row: number; problem: string };

export type ReadCsv = { ok: true; columns: ImportColumn[]; rows: ImportRow[] } | { ok: false; message: string };

/** A parsed record and the line it starts on. */
type CsvRecord = { line: number; fields: string[] };

/**
 * RFC 4180 CSV: commas between values, double quotes around a value that
 * holds a comma, quote or line break, and "" for a quote inside one. Accepts
 * \n or \r\n line ends and a byte-order mark. Lines with nothing on them are
 * skipped (but still counted, so line numbers match the file).
 */
export function parseCsv(text: string): { ok: true; records: CsvRecord[] } | { ok: false; message: string } {
  const input = text.startsWith("﻿") ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let value = "";
  let quoted = false; // inside a quoted value
  let line = 1;
  let recordLine = 1;
  let quoteOpenedOn = 0;

  const endRecord = () => {
    fields.push(value);
    // A line with nothing on it (one empty value) is not a record.
    if (!(fields.length === 1 && fields[0]!.trim() === "")) records.push({ line: recordLine, fields });
    fields = [];
    value = "";
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          value += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        if (ch === "\n") line++;
        value += ch;
      }
      continue;
    }
    if (ch === '"' && value.trim() === "") {
      quoted = true;
      quoteOpenedOn = line;
      value = "";
    } else if (ch === ",") {
      fields.push(value);
      value = "";
    } else if (ch === "\r" && input[i + 1] === "\n") {
      // The \n that follows ends the record.
    } else if (ch === "\n" || ch === "\r") {
      endRecord();
      line++;
      recordLine = line;
    } else {
      value += ch;
    }
  }
  if (quoted) return { ok: false, message: `Line ${quoteOpenedOn} opens a quoted value ("…) that never closes. Close the quote and try again.` };
  endRecord();
  return { ok: true, records };
}

const COLUMN_LIST = IMPORT_COLUMNS.join(", ");

/** Read and check an import CSV: its size, header and the shape of each row. */
export function readImportCsv(text: string): ReadCsv {
  if (text.length > MAX_IMPORT_CHARS) {
    return { ok: false, message: `The CSV is ${text.length.toLocaleString("en-US")} characters; the limit is ${MAX_IMPORT_CHARS.toLocaleString("en-US")}. Split it into smaller imports.` };
  }
  const parsed = parseCsv(text);
  if (!parsed.ok) return parsed;
  const [header, ...data] = parsed.records;
  if (!header) return { ok: false, message: `The CSV is empty. Its first line must be a header with the columns ${COLUMN_LIST}.` };

  const names = header.fields.map((name) => name.trim().toLowerCase());
  const unknown = names.filter((name) => !(IMPORT_COLUMNS as readonly string[]).includes(name));
  const repeated = names.filter((name, i) => names.indexOf(name) !== i);
  const missing = REQUIRED_COLUMNS.filter((name) => !names.includes(name));
  const problems = [
    unknown.length ? `unknown column${unknown.length > 1 ? "s" : ""} ${unknown.map((n) => `"${n}"`).join(", ")}` : "",
    repeated.length ? `repeated column${repeated.length > 1 ? "s" : ""} ${[...new Set(repeated)].join(", ")}` : "",
    missing.length ? `missing column${missing.length > 1 ? "s" : ""} ${missing.join(", ")}` : "",
  ].filter(Boolean);
  if (problems.length) {
    return { ok: false, message: `The header (line ${header.line}) has ${problems.join("; ")}. The columns are ${COLUMN_LIST}, in any order. Nothing was imported.` };
  }
  if (data.length === 0) return { ok: false, message: "The CSV has a header but no rows to import." };
  if (data.length > MAX_IMPORT_ROWS) {
    return { ok: false, message: `The CSV has ${data.length.toLocaleString("en-US")} rows; one import takes at most ${MAX_IMPORT_ROWS.toLocaleString("en-US")}. Split it into smaller imports.` };
  }

  const columns = names as ImportColumn[];
  const rows: ImportRow[] = data.map(({ line, fields }) => {
    if (fields.length !== columns.length) {
      return { row: line, problem: `Wrong number of values: the row has ${fields.length} value${fields.length === 1 ? "" : "s"} but the header has ${columns.length} columns.` };
    }
    if (fields.some((field) => field.length > MAX_VALUE_LENGTH)) {
      return { row: line, problem: `Value too long: a value is longer than ${MAX_VALUE_LENGTH} characters.` };
    }
    const values = Object.fromEntries(columns.map((column, i) => [column, fields[i]!.trim()])) as ImportValues;
    return { row: line, values };
  });
  return { ok: true, columns, rows };
}
