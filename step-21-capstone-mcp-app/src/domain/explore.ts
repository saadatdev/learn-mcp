// explore_data's guard: the ONE place a model's choices shape a query, so it
// is built to make every unsafe query impossible to express, not to filter
// bad ones out afterwards (book lesson 19.3; README practice question 15).
//
//  - The model never writes SQL. It picks a table, an operation, columns,
//    filters and a grouping from fixed lists (the Zod enums in
//    src/tools/explore-data.ts, built from EXPLORE_VIEWS below).
//  - Every table and column name in the statement comes from EXPLORE_VIEWS,
//    never from the input. Every VALUE is a bound parameter ($2, $3, ...).
//  - Every view filters on the company ($1, from the verified token), and
//    row-level security applies underneath, as mcp_connector, in a READ ONLY
//    transaction with a 5 s statement timeout (forTenant).
//  - The student tables (class_enrolment, program_reach, demographic_counts)
//    are not here at all, so small-group suppression can't be bypassed with
//    a count or a filter. Nor are unanswered_questions and org_settings.
//  - The budget views are for directors only (checked by the tool).
//  - At most MAX_ROWS rows come back, with "truncated" when there were more.

export const MAX_ROWS = 50;
export const MAX_FILTERS = 5;

export type ColumnType = "text" | "number" | "date" | "boolean";
export type ExploreColumn = { sql: string; type: ColumnType; describe: string; untrusted?: boolean };
export type ExploreView = { from: string; directorOnly: boolean; describe: string; columns: Record<string, ExploreColumn> };

/**
 * The tables explore_data may read, each as a fixed join with friendly column
 * names. No IDs and no org_id: the model sees what a person would.
 */
export const EXPLORE_VIEWS = {
  sites: {
    describe: "Where classes meet (name, area, kind). No street addresses are stored.",
    directorOnly: false,
    from: "sites AS s WHERE s.org_id = $1",
    columns: {
      name: { sql: "s.name", type: "text", describe: "Site name" },
      area: { sql: "s.area", type: "text", describe: "Neighbourhood or borough" },
      kind: { sql: "s.kind", type: "text", describe: "school, library, community_center, own_space or online" },
    },
  },
  programs: {
    describe: "The nonprofit's programs.",
    directorOnly: false,
    from: "programs AS p WHERE p.org_id = $1",
    columns: {
      name: { sql: "p.name", type: "text", describe: "Program name" },
      slug: { sql: "p.slug", type: "text", describe: "Short code" },
      kind: { sql: "p.kind", type: "text", describe: "in_school, after_school, summer, workshop or publishing" },
      active: { sql: "p.active", type: "boolean", describe: "Still offered" },
    },
  },
  terms: {
    describe: "Terms (fall, spring, summer) with their dates.",
    directorOnly: false,
    from: "terms AS t WHERE t.org_id = $1",
    columns: {
      name: { sql: "t.name", type: "text", describe: "Term name, e.g. Fall 2026" },
      season: { sql: "t.season", type: "text", describe: "fall, spring or summer" },
      starts_on: { sql: "t.starts_on", type: "date", describe: "First day" },
      ends_on: { sql: "t.ends_on", type: "date", describe: "Last day" },
    },
  },
  classes: {
    describe: "Classes with their program, term and site. Enrolment counts are NOT here: use class_status or term_numbers.",
    directorOnly: false,
    from:
      "classes AS c JOIN programs AS p ON p.org_id = c.org_id AND p.program_id = c.program_id " +
      "JOIN terms AS t ON t.org_id = c.org_id AND t.term_id = c.term_id " +
      "JOIN sites AS s ON s.org_id = c.org_id AND s.site_id = c.site_id WHERE c.org_id = $1",
    columns: {
      name: { sql: "c.name", type: "text", describe: "Class name" },
      program: { sql: "p.name", type: "text", describe: "Program name" },
      term: { sql: "t.name", type: "text", describe: "Term name" },
      site: { sql: "s.name", type: "text", describe: "Site name" },
      grade_band: { sql: "c.grade_band", type: "text", describe: "K-2, 3-5, 6-8 or 9-12" },
      weekday: { sql: "c.weekday", type: "text", describe: "Mon to Sun" },
      status: { sql: "c.status", type: "text", describe: "planned, running, completed or cancelled" },
      capacity: { sql: "c.capacity", type: "number", describe: "Seats" },
      sessions_planned: { sql: "c.sessions_planned", type: "number", describe: "Sessions planned" },
      sessions_held: { sql: "c.sessions_held", type: "number", describe: "Sessions held so far" },
    },
  },
  funders: {
    describe: "Funders (organisations only; no contacts are stored).",
    directorOnly: false,
    from: "funders AS f WHERE f.org_id = $1",
    columns: {
      name: { sql: "f.name", type: "text", describe: "Funder name", untrusted: true },
      slug: { sql: "f.slug", type: "text", describe: "Short code" },
      kind: { sql: "f.kind", type: "text", describe: "foundation, family_foundation, government, corporate or donor_advised_fund" },
      focus: { sql: "f.focus", type: "text", describe: "What the funder supports", untrusted: true },
    },
  },
  grants: {
    describe: "Grants requested and awarded, by fiscal year.",
    directorOnly: false,
    from:
      "grants AS g JOIN funders AS f ON f.org_id = g.org_id AND f.funder_id = g.funder_id " +
      "LEFT JOIN programs AS p ON p.org_id = g.org_id AND p.program_id = g.program_id WHERE g.org_id = $1",
    columns: {
      name: { sql: "g.name", type: "text", describe: "Grant name", untrusted: true },
      funder: { sql: "f.name", type: "text", describe: "Funder name", untrusted: true },
      program: { sql: "coalesce(p.name, 'General operating support')", type: "text", describe: "Program it is restricted to" },
      fiscal_year: { sql: "g.fiscal_year", type: "number", describe: "Fiscal year the money is for (FY2027 = Jul 2026 to Jun 2027)" },
      status: { sql: "g.status", type: "text", describe: "prospect, drafting, submitted, awarded, declined or closed" },
      amount_requested: { sql: "g.amount_requested", type: "number", describe: "Amount asked for" },
      amount_awarded: { sql: "g.amount_awarded", type: "number", describe: "Amount awarded (empty until decided)" },
      restricted: { sql: "g.restricted", type: "boolean", describe: "Restricted to a program" },
      decided_on: { sql: "g.decided_on", type: "date", describe: "When the funder decided" },
    },
  },
  grant_deadlines: {
    describe: "Applications, reports and visits due to funders.",
    directorOnly: false,
    from:
      "grant_deadlines AS d JOIN grants AS g ON g.org_id = d.org_id AND g.grant_id = d.grant_id " +
      "JOIN funders AS f ON f.org_id = g.org_id AND f.funder_id = g.funder_id WHERE d.org_id = $1",
    columns: {
      grant: { sql: "g.name", type: "text", describe: "Grant name", untrusted: true },
      funder: { sql: "f.name", type: "text", describe: "Funder name", untrusted: true },
      kind: { sql: "d.kind", type: "text", describe: "letter_of_inquiry, application, interim_report, final_report, budget_report or site_visit" },
      due_on: { sql: "d.due_on", type: "date", describe: "Due date" },
      submitted_on: { sql: "d.submitted_on", type: "date", describe: "When it was sent (empty if not yet)" },
      note: { sql: "d.note", type: "text", describe: "Staff note", untrusted: true },
    },
  },
  grant_payments: {
    describe: "Money received against grants.",
    directorOnly: false,
    from:
      "grant_payments AS gp JOIN grants AS g ON g.org_id = gp.org_id AND g.grant_id = gp.grant_id " +
      "JOIN funders AS f ON f.org_id = g.org_id AND f.funder_id = g.funder_id WHERE gp.org_id = $1",
    columns: {
      grant: { sql: "g.name", type: "text", describe: "Grant name", untrusted: true },
      funder: { sql: "f.name", type: "text", describe: "Funder name", untrusted: true },
      fiscal_year: { sql: "g.fiscal_year", type: "number", describe: "The grant's fiscal year" },
      received_on: { sql: "gp.received_on", type: "date", describe: "Date received" },
      amount: { sql: "gp.amount", type: "number", describe: "Amount received" },
    },
  },
  budget_lines: {
    describe: "The approved budget, by line (directors only).",
    directorOnly: true,
    from: "budget_lines AS l LEFT JOIN programs AS p ON p.org_id = l.org_id AND p.program_id = l.program_id WHERE l.org_id = $1",
    columns: {
      fiscal_year: { sql: "l.fiscal_year", type: "number", describe: "Fiscal year" },
      kind: { sql: "l.kind", type: "text", describe: "income or expense" },
      category: { sql: "l.category", type: "text", describe: "Budget category" },
      program: { sql: "coalesce(p.name, 'Organisation-wide')", type: "text", describe: "Program, or Organisation-wide" },
      budgeted: { sql: "l.budgeted", type: "number", describe: "Budgeted amount" },
    },
  },
  budget_actuals: {
    describe: "Actuals by budget line and month, once the month's books are closed (directors only).",
    directorOnly: true,
    from:
      "budget_actuals AS a JOIN budget_lines AS l ON l.org_id = a.org_id AND l.line_id = a.line_id " +
      "LEFT JOIN programs AS p ON p.org_id = l.org_id AND p.program_id = l.program_id WHERE a.org_id = $1",
    columns: {
      fiscal_year: { sql: "l.fiscal_year", type: "number", describe: "Fiscal year" },
      kind: { sql: "l.kind", type: "text", describe: "income or expense" },
      category: { sql: "l.category", type: "text", describe: "Budget category" },
      program: { sql: "coalesce(p.name, 'Organisation-wide')", type: "text", describe: "Program, or Organisation-wide" },
      month: { sql: "a.month", type: "date", describe: "Month (first day)" },
      amount: { sql: "a.amount", type: "number", describe: "Actual amount" },
    },
  },
} as const satisfies Record<string, ExploreView>;

export type ExploreTable = keyof typeof EXPLORE_VIEWS;
export const EXPLORE_TABLES = Object.keys(EXPLORE_VIEWS) as ExploreTable[];

/** Every column name any view has: the input schema's enum. The builder still checks the column belongs to the chosen table. */
export const ALL_COLUMNS = [...new Set(EXPLORE_TABLES.flatMap((t) => Object.keys(EXPLORE_VIEWS[t].columns)))] as [string, ...string[]];

export const OPERATIONS = ["list", "count", "sum"] as const;
export type Operation = (typeof OPERATIONS)[number];

export const FILTER_OPS = ["eq", "not_eq", "gte", "lte", "contains", "is_empty", "is_not_empty"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export type ExploreFilter = { column: string; op: FilterOp; value?: string | number | boolean };

export type ExploreRequest = {
  table: ExploreTable;
  operation: Operation;
  /** list: the columns to show (default: all); sum: the ONE numeric column to add up. */
  columns?: string[];
  filters?: ExploreFilter[];
  /** count and sum: group by this column (else one total). */
  groupBy?: string;
  /** list: sort by this column. */
  orderBy?: string;
  descending?: boolean;
  limit?: number;
};

/** A request the guard refuses, with a message the model can act on. */
export class ExploreError extends Error {
  override name = "ExploreError";
}

export type BuiltQuery = { sql: string; params: unknown[]; columns: string[]; untrustedColumns: string[]; limit: number };

function columnOf(table: ExploreTable, name: string | undefined, what: string): ExploreColumn & { name: string } {
  const columns = EXPLORE_VIEWS[table].columns as Record<string, ExploreColumn>;
  const column = name === undefined ? undefined : columns[name];
  if (!column || name === undefined) {
    throw new ExploreError(`${what} "${name ?? ""}" isn't a column of ${table}. Its columns are: ${Object.keys(columns).join(", ")}.`);
  }
  return { ...column, name };
}

/** Check a filter value against its column's type, so a bad value is refused with a reason, not a Postgres error. */
function checkValue(column: ExploreColumn & { name: string }, op: FilterOp, value: unknown): unknown {
  if (op === "is_empty" || op === "is_not_empty") return undefined;
  if (value === undefined) throw new ExploreError(`The filter on ${column.name} (${op}) needs a value.`);
  if (op === "contains") {
    if (column.type !== "text") throw new ExploreError(`"contains" works on text columns only; ${column.name} is a ${column.type}.`);
    return `%${String(value).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  }
  switch (column.type) {
    case "number":
      if (typeof value !== "number" && !(typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value))) {
        throw new ExploreError(`${column.name} is a number; "${String(value)}" isn't.`);
      }
      return Number(value);
    case "date":
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ExploreError(`${column.name} is a date: use YYYY-MM-DD.`);
      return value;
    case "boolean":
      if (typeof value === "boolean") return value;
      if (value === "true" || value === "false") return value === "true";
      throw new ExploreError(`${column.name} is true or false.`);
    default:
      return String(value);
  }
}

const OPERATOR_SQL: Record<Exclude<FilterOp, "contains" | "is_empty" | "is_not_empty">, string> = { eq: "=", not_eq: "<>", gte: ">=", lte: "<=" };

/** The cast a parameter needs to compare with a column of this type. */
const CAST: Record<ColumnType, string> = { text: "text", number: "numeric", date: "date", boolean: "boolean" };

/** How a value is returned: dates as text, numbers as float8, so pg gives plain JSON values. */
function selectExpression(column: ExploreColumn): string {
  if (column.type === "date") return `(${column.sql})::text`;
  if (column.type === "number") return `(${column.sql})::float8`;
  return column.sql;
}

/**
 * Build the statement for one request. Throws ExploreError (a message for the
 * model) for anything outside the allow-list. The statement's text depends
 * only on names from EXPLORE_VIEWS; every value is in `params`, after the
 * company ($1, which forTenant adds).
 */
export function buildExploreQuery(request: ExploreRequest): BuiltQuery {
  const view = EXPLORE_VIEWS[request.table] as ExploreView | undefined;
  if (!view) throw new ExploreError(`"${String(request.table)}" isn't a table explore_data can read. It can read: ${EXPLORE_TABLES.join(", ")}.`);
  const table = request.table;
  const params: unknown[] = [];
  const param = (value: unknown, type: ColumnType) => {
    params.push(value);
    // $1 is the company; the request's own values start at $2.
    return `$${params.length + 1}::${CAST[type]}`;
  };

  const filters = request.filters ?? [];
  if (filters.length > MAX_FILTERS) throw new ExploreError(`Use at most ${MAX_FILTERS} filters.`);
  const where = filters.map((filter) => {
    const column = columnOf(table, filter.column, "Filter column");
    const value = checkValue(column, filter.op, filter.value);
    switch (filter.op) {
      case "is_empty":
        return `${column.sql} IS NULL`;
      case "is_not_empty":
        return `${column.sql} IS NOT NULL`;
      case "contains":
        return `${column.sql} ILIKE ${param(value, "text")}`;
      default:
        return `${column.sql} ${OPERATOR_SQL[filter.op]} ${param(value, column.type)}`;
    }
  });
  const whereSql = where.length ? ` AND ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(1, Math.trunc(request.limit ?? MAX_ROWS)), MAX_ROWS);

  if (request.operation === "list") {
    const names = request.columns?.length ? request.columns : Object.keys(view.columns);
    const columns = names.map((name) => columnOf(table, name, "Column"));
    const order = request.orderBy ? columnOf(table, request.orderBy, "Sort column") : columns[0]!;
    const select = columns.map((c) => `${selectExpression(c)} AS "${c.name}"`).join(", ");
    // One extra row tells the tool there were more.
    return {
      sql: `SELECT ${select} FROM ${view.from}${whereSql} ORDER BY ${order.sql} ${request.descending ? "DESC" : "ASC"} NULLS LAST LIMIT ${limit + 1}`,
      params,
      columns: columns.map((c) => c.name),
      untrustedColumns: columns.filter((c) => c.untrusted).map((c) => c.name),
      limit,
    };
  }

  let measure: string;
  let measureName: string;
  if (request.operation === "sum") {
    if (request.columns?.length !== 1) throw new ExploreError("For sum, give exactly one numeric column in columns.");
    const column = columnOf(table, request.columns[0], "Sum column");
    if (column.type !== "number") throw new ExploreError(`Only number columns can be summed; ${column.name} is ${column.type}.`);
    measure = `coalesce(sum(${column.sql}), 0)::float8`;
    measureName = `sum_${column.name}`;
  } else {
    measure = "count(*)::int";
    measureName = "count";
  }

  if (!request.groupBy) {
    return { sql: `SELECT ${measure} AS "${measureName}" FROM ${view.from}${whereSql}`, params, columns: [measureName], untrustedColumns: [], limit: 1 };
  }
  const group = columnOf(table, request.groupBy, "Group column");
  return {
    sql:
      `SELECT ${selectExpression(group)} AS "${group.name}", ${measure} AS "${measureName}" FROM ${view.from}${whereSql} ` +
      `GROUP BY ${group.sql} ORDER BY 2 DESC, 1 ASC NULLS LAST LIMIT ${limit + 1}`,
    params,
    columns: [group.name, measureName],
    untrustedColumns: group.untrusted ? [group.name] : [],
    limit,
  };
}
