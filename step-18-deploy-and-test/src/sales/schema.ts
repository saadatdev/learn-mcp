import type { CatalogQuery, TenantQuery } from "../db/client";

// describe_schema reads the design from Postgres's own catalog, so what it
// reports is what the migrations actually built (keys, constraints and the
// comments 0004 stored), never a hand-written copy that could drift.

export const DESIGNS = {
  normalized: ["categories", "customers", "products", "orders", "order_items"],
  flat: ["staging.flat_sales"],
} as const;

export type Design = keyof typeof DESIGNS | "both";

export function tablesFor(design: Design): string[] {
  return design === "both" ? [...DESIGNS.normalized, ...DESIGNS.flat] : [...DESIGNS[design]];
}

// How many rows the caller's company has in each table. Fixed SQL, one
// subquery per table, each filtered by "t.org_id = $1".
export const ROW_COUNT_SQL = `
  SELECT 'categories' AS table_name, (SELECT count(*) FROM categories AS t WHERE t.org_id = $1)::int AS row_count
  UNION ALL SELECT 'customers', (SELECT count(*) FROM customers AS t WHERE t.org_id = $1)::int
  UNION ALL SELECT 'products', (SELECT count(*) FROM products AS t WHERE t.org_id = $1)::int
  UNION ALL SELECT 'orders', (SELECT count(*) FROM orders AS t WHERE t.org_id = $1)::int
  UNION ALL SELECT 'order_items', (SELECT count(*) FROM order_items AS t WHERE t.org_id = $1)::int
  UNION ALL SELECT 'staging.flat_sales', (SELECT count(*) FROM staging.flat_sales AS t WHERE t.org_id = $1)::int`;

// The catalog queries take the list of table names as $1. They read the
// design, not any company's rows.
const COLUMNS_SQL = `
  SELECT cl.oid::regclass::text AS table_name,
         obj_description(cl.oid, 'pg_class') AS table_description,
         a.attname::text AS column_name,
         format_type(a.atttypid, a.atttypmod) AS data_type,
         a.attnotnull AS not_null,
         col_description(cl.oid, a.attnum) AS column_description
    FROM pg_class AS cl
    JOIN pg_attribute AS a ON a.attrelid = cl.oid AND a.attnum > 0 AND NOT a.attisdropped
   WHERE cl.oid = ANY($1::regclass[])
   ORDER BY array_position($1::regclass[], cl.oid::regclass), a.attnum`;

const CONSTRAINTS_SQL = `
  SELECT con.conrelid::regclass::text AS table_name,
         con.contype::text AS type,
         ARRAY(SELECT a.attname::text
                 FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute AS a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                ORDER BY k.ord) AS columns,
         CASE WHEN con.contype = 'f' THEN con.confrelid::regclass::text END AS references_table,
         ARRAY(SELECT a.attname::text
                 FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute AS a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                ORDER BY k.ord) AS references_columns,
         pg_get_constraintdef(con.oid) AS definition
    FROM pg_constraint AS con
   WHERE con.conrelid = ANY($1::regclass[]) AND con.contype IN ('p', 'f', 'u', 'c')
   ORDER BY con.conname`;

export type TableDescription = {
  name: string;
  description: string | null;
  companyRowCount: number;
  columns: Array<{ name: string; type: string; nullable: boolean; description: string | null }>;
  primaryKey: string[];
  foreignKeys: Array<{ columns: string[]; references: { table: string; columns: string[] } }>;
  unique: string[][];
  checks: string[];
};

type ColumnRow = {
  table_name: string;
  table_description: string | null;
  column_name: string;
  data_type: string;
  not_null: boolean;
  column_description: string | null;
};
type ConstraintRow = {
  table_name: string;
  type: "p" | "f" | "u" | "c";
  columns: string[];
  references_table: string | null;
  references_columns: string[];
  definition: string;
};

/**
 * Read the tables of a design, with the caller's row counts. Runs inside the
 * caller's forTenant transaction: the catalog queries through `catalog` (the
 * design is the same for every company), the row counts through `query`,
 * which binds the caller's company as $1.
 */
export async function describeTables(query: TenantQuery, catalog: CatalogQuery, design: Design): Promise<TableDescription[]> {
  const names = tablesFor(design);
  const columns = await catalog<ColumnRow>(COLUMNS_SQL, [names]);
  const constraints = await catalog<ConstraintRow>(CONSTRAINTS_SQL, [names]);
  const counts = new Map(
    (await query<{ table_name: string; row_count: number }>(ROW_COUNT_SQL)).map((r) => [r.table_name, r.row_count]),
  );

  return names.map((name) => {
    const own = columns.filter((c) => c.table_name === name);
    const mine = constraints.filter((c) => c.table_name === name);
    return {
      name,
      description: own[0]?.table_description ?? null,
      companyRowCount: counts.get(name) ?? 0,
      columns: own.map((c) => ({ name: c.column_name, type: c.data_type, nullable: !c.not_null, description: c.column_description })),
      primaryKey: mine.find((c) => c.type === "p")?.columns ?? [],
      foreignKeys: mine
        .filter((c) => c.type === "f")
        .map((c) => ({ columns: c.columns, references: { table: c.references_table ?? "", columns: c.references_columns } })),
      unique: mine.filter((c) => c.type === "u").map((c) => c.columns),
      checks: mine.filter((c) => c.type === "c").map((c) => c.definition),
    };
  });
}
