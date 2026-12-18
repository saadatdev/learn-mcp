import { z } from "zod";
import { answerNotes, fiscalYearSchema } from "./common";

// budget_check's result: the Budget panel widget (widgets/budget.tsx) draws it.

/**
 * How a line is doing. Only "over" says a line has passed its budget, and it
 * is only ever set when actuals exist. With no actuals the answer is
 * "cant_tell_yet", never "under budget".
 */
export const BUDGET_PACES = ["cant_tell_yet", "over", "high", "on_track", "low"] as const;
export type BudgetPace = (typeof BUDGET_PACES)[number];

export const budgetLineSchema = z.object({
  kind: z.enum(["income", "expense"]),
  category: z.string(),
  program: z.string().nullable().describe("The program, or null for organisation-wide lines."),
  budgeted: z.number(),
  actual: z.number().nullable().describe("Actuals to date, or null when none have been entered."),
  monthsReported: z.number().int(),
  lastMonth: z.string().nullable().describe("The last month with actuals (YYYY-MM)."),
  pace: z.enum(BUDGET_PACES),
  paceLabel: z.string(),
});

export const budgetOutputSchema = z.object({
  fiscalYear: fiscalYearSchema,
  currency: z.string(),
  kind: z.enum(["income", "expense", "all"]),
  program: z.string().nullable(),
  booksClosedThrough: z.string().nullable().describe("The latest month with any actuals (YYYY-MM), or null."),
  lines: z.array(budgetLineSchema),
  totals: z.object({
    expenseBudgeted: z.number(),
    expenseActual: z.number().nullable(),
    incomeBudgeted: z.number(),
    incomeActual: z.number().nullable(),
  }),
  ...answerNotes,
});

export type BudgetOutput = z.infer<typeof budgetOutputSchema>;
export type BudgetLine = z.infer<typeof budgetLineSchema>;
