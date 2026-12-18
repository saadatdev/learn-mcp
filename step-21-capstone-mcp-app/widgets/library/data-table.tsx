import { type CellFormat, cell } from "../shared/format";

// DataTable: rows under fixed columns. Each widget picks the columns from its
// tool's own output schema, so nothing the model writes can add a column.
// Every cell is rendered as text.

export type Column = { key: string; label: string; format: CellFormat };
export type Row = Record<string, string | number | null>;

const NUMERIC: readonly CellFormat[] = ["money", "count", "percent"];

export function DataTable({ columns, rows, caption, locale }: { columns: Column[]; rows: Row[]; caption?: string; locale: string }) {
  return (
    <div className="table-wrap">
      <table>
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((column) => (
              <th scope="col" key={column.key} className={NUMERIC.includes(column.format) ? "num" : undefined}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {columns.map((column) => (
                <td key={column.key} className={NUMERIC.includes(column.format) ? "num" : undefined}>
                  {cell(row[column.key], column.format, locale)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
