import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { type BudgetOutput, budgetOutputSchema } from "../contracts/budget";
import { forTenant } from "../db/client";
import { BUDGET_SQL, type BudgetDbRow, booksClosedThrough, paceLabel, paceOf } from "../domain/budget";
import { findProgram } from "../domain/programs";
import { fiscalYearDefinition, fiscalYearInfo } from "../domain/settings";
import { moneyText } from "../domain/text";
import type { TenantContext } from "../tenant/context";
import { widgetMeta } from "../ui/widgets";
import { answer, fiscalYearInput, programInput, refuse, todayOf, yearNote } from "./answer";
import { refuseUnlessDirector } from "./director-only";
import { type ToolError, toolError, withToolErrors } from "./errors";

// budget_check (directors only): the year's budget lines beside their actuals
// to date, each with a pace. The client's rule: never say over or under
// budget without actuals. A line with no actuals is "Can't tell yet"; only a
// line whose actuals passed its budget is "over". Shown in the Budget panel
// widget (widgets/budget.tsx).

const inputSchema = z.object({
  fiscal_year: fiscalYearInput,
  kind: z.enum(["income", "expense", "all"]).default("all").describe("Income lines, expense lines, or both (default)."),
  program: programInput,
});

export function budgetCheckHandler(tenant: TenantContext, now: () => Date = () => new Date()) {
  return withToolErrors(
    "budget_check",
    "Try once more; if it fails again, tell the user the budget is unavailable right now. Never say a line is over or under budget without it.",
    async (input: z.infer<typeof inputSchema>): Promise<ReturnType<typeof answer> | ToolError> => {
      const refusal = await refuseUnlessDirector(tenant, "budget_check", "the budget");
      if (refusal) return refusal;
      const today = await todayOf(tenant, now());
      const { settings } = today;
      const year = input.fiscal_year ?? today.currentFiscalYear;
      if (year > today.currentFiscalYear + 1) return toolError(`${yearNote(year, today)} Budgets exist up to FY${today.currentFiscalYear + 1} at most.`);

      const found = await forTenant(tenant, async (query) => {
        let program: { id: number; name: string } | null = null;
        if (input.program) {
          const match = await findProgram(query, input.program);
          if (!match.match) return refuse(`No program matches "${input.program}". The programs are: ${match.candidates.map((c) => c.name).join(", ")}.`);
          program = { id: match.match.programId, name: match.match.name };
        }
        const closed = await booksClosedThrough(query, year);
        const lines = await query<BudgetDbRow>(BUDGET_SQL, [year, input.kind === "all" ? null : input.kind, program?.id ?? null]);
        return { program, closed, lines };
      });
      if ("refusal" in found) return toolError(found.refusal);

      const fy = fiscalYearInfo(year, today);
      const lines = found.lines.map((l) => {
        const pace = paceOf(l, found.closed, year, settings.fiscalYearStartMonth);
        return {
          kind: l.kind,
          category: l.category,
          program: l.program,
          budgeted: l.budgeted,
          actual: l.actual,
          monthsReported: l.months,
          lastMonth: l.last_month,
          pace,
          paceLabel: paceLabel(pace, l.kind),
        };
      });
      const sumOf = (kind: "income" | "expense", pick: "budgeted" | "actual") => {
        const ofKind = lines.filter((l) => l.kind === kind);
        if (pick === "actual" && ofKind.every((l) => l.actual === null)) return null;
        return ofKind.reduce((s, l) => s + (l[pick] ?? 0), 0);
      };
      const currency = settings.currency;
      const m = (n: number) => moneyText(n, currency);
      const noActuals = found.closed === null;
      const over = lines.filter((l) => l.pace === "over" && l.kind === "expense");
      const unknown = lines.filter((l) => l.pace === "cant_tell_yet");

      const output: BudgetOutput = {
        fiscalYear: fy,
        currency,
        kind: input.kind,
        program: found.program?.name ?? null,
        booksClosedThrough: found.closed,
        lines,
        totals: {
          expenseBudgeted: sumOf("expense", "budgeted")!,
          expenseActual: sumOf("expense", "actual"),
          incomeBudgeted: sumOf("income", "budgeted")!,
          incomeActual: sumOf("income", "actual"),
        },
        source: `The board-approved budget for ${fy.label} and actuals from the books` + (found.closed ? ` through ${found.closed}` : "") + ".",
        definitions: [
          "Over budget means the actuals to date are already above the line's budget for the whole year.",
          "Ahead of or behind the year's pace compares the share of the budget used with the share of the year the actuals cover; it is a pace, not a verdict.",
          fiscalYearDefinition(today),
        ],
        mustSay: [
          ...(noActuals ? [`Can't tell yet: no actuals are entered for FY${year}, so no line can be called over or under budget.`] : []),
          ...(!noActuals && unknown.length ? [`Can't tell yet for ${unknown.length} line${unknown.length === 1 ? "" : "s"} with no actuals entered.`] : []),
          ...(found.closed ? [`Actuals run through ${found.closed}; later months aren't in yet.`] : []),
        ],
        ifRelevant: lines.length === 0 ? [`No budget lines are recorded for FY${year}${found.program ? ` for ${found.program.name}` : ""}.`] : [],
      };
      const text =
        `Budget ${fy.label}${found.program ? `, ${found.program.name}` : ""} (source: ${output.source})\n` +
        (output.mustSay.length ? `Must say: ${output.mustSay.join(" ")}\n` : "") +
        lines
          .map((l) => `${l.kind} ${l.category}${l.program ? ` (${l.program})` : ""}: budget ${m(l.budgeted)}, actual ${l.actual === null ? "none entered" : m(l.actual)}: ${l.paceLabel}`)
          .join("\n") +
        (over.length ? `\nExpense lines over budget: ${over.map((l) => l.category).join(", ")}.` : "");
      return answer(text, output, widgetMeta("budget"));
    },
  );
}

export function registerBudgetCheck(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "budget_check",
    {
      title: "Budget check",
      description:
        "Directors only. The fiscal year's budget lines (income and expense, organisation-wide or per program) beside actuals to " +
        "date, each with its pace: over budget, ahead of or behind the year's pace, on pace, or can't tell yet (no actuals). " +
        "Use it for 'are we over budget anywhere', 'how is the summer program's budget' or board prep.",
      inputSchema,
      outputSchema: budgetOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("budget"),
    },
    budgetCheckHandler(tenant),
  );
}
