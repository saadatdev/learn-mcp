import type { TenantQuery } from "../db/client";
import type { BudgetPace } from "../contracts/budget";
import { monthsIntoFiscalYear } from "./fiscal";

// The budget and its actuals: the SQL and the arithmetic behind budget_check
// and the budget part of todays_brief.
//
// The client's rule (CLIENT.md): never say a line is over or under budget
// without actuals. So:
//   no actuals at all             → "cant_tell_yet" (never "under budget")
//   actuals above the budget      → "over" (the one hard fact)
//   otherwise, compared with how much of the year the actuals cover:
//     spent share ahead by > 10 points  → "high" (running ahead of the year)
//     spent share behind by > 15 points → "low"
//     else                               → "on_track"
// "high" and "low" describe the pace, not a verdict: the result says so.

export type BudgetDbRow = {
  kind: "income" | "expense";
  category: string;
  program: string | null;
  budgeted: number;
  actual: number | null;
  months: number;
  last_month: string | null;
};

/**
 * The lines of one fiscal year ($2), with their actuals to date.
 *   $3  'income', 'expense' or NULL for both
 *   $4  one program_id, or NULL
 */
export const BUDGET_SQL = `
  SELECT l.kind, l.category, pr.name AS program, l.budgeted::float8 AS budgeted,
         sum(a.amount)::float8 AS actual,
         count(a.month)::int AS months,
         to_char(max(a.month), 'YYYY-MM') AS last_month
    FROM budget_lines AS l
    LEFT JOIN programs AS pr ON pr.org_id = l.org_id AND pr.program_id = l.program_id
    LEFT JOIN budget_actuals AS a ON a.org_id = l.org_id AND a.line_id = l.line_id
   WHERE l.org_id = $1 AND l.fiscal_year = $2::int
     AND ($3::text IS NULL OR l.kind = $3::text)
     AND ($4::int IS NULL OR l.program_id = $4::int)
   GROUP BY l.line_id, l.kind, l.category, pr.name, l.budgeted
   ORDER BY l.kind DESC, pr.name NULLS FIRST, l.category`;

/** The latest month with ANY actuals in the fiscal year: how far the books are closed. */
export const BOOKS_CLOSED_SQL = `
  SELECT to_char(max(a.month), 'YYYY-MM') AS last_month
    FROM budget_actuals AS a
    JOIN budget_lines AS l ON l.org_id = a.org_id AND l.line_id = a.line_id
   WHERE a.org_id = $1 AND l.fiscal_year = $2::int`;

export async function booksClosedThrough(query: TenantQuery, fiscalYear: number): Promise<string | null> {
  return (await query<{ last_month: string | null }>(BOOKS_CLOSED_SQL, [fiscalYear]))[0]?.last_month ?? null;
}

/** How far ahead of the year a line may run before it is "high", and behind before it is "low". */
export const HIGH_MARGIN = 0.1;
export const LOW_MARGIN = 0.15;

/**
 * The pace of one line. `closedThrough` is the company's books-closed month
 * (YYYY-MM): a line is compared with the share of the year the books cover.
 */
export function paceOf(
  line: Pick<BudgetDbRow, "budgeted" | "actual" | "months">,
  closedThrough: string | null,
  fiscalYear: number,
  startMonth = 7,
): BudgetPace {
  if (line.actual === null || line.months === 0) return "cant_tell_yet";
  if (line.actual > line.budgeted) return "over";
  const monthsCovered = monthsIntoFiscalYear(closedThrough ? `${closedThrough}-01` : null, fiscalYear, startMonth);
  if (!monthsCovered || line.budgeted === 0) return "on_track";
  const drift = line.actual / line.budgeted - monthsCovered / 12;
  if (drift > HIGH_MARGIN) return "high";
  if (drift < -LOW_MARGIN) return "low";
  return "on_track";
}

/** The pace in words, for one kind of line. */
export function paceLabel(pace: BudgetPace, kind: "income" | "expense"): string {
  switch (pace) {
    case "cant_tell_yet":
      return "Can't tell yet: no actuals entered";
    case "over":
      return kind === "expense" ? "Over budget (actuals above the budget)" : "Above budget (more received than budgeted)";
    case "high":
      return kind === "expense" ? "Spending ahead of the year's pace" : "Income ahead of the year's pace";
    case "low":
      return kind === "expense" ? "Spending behind the year's pace" : "Income behind the year's pace";
    case "on_track":
      return "On pace for the year";
  }
}
