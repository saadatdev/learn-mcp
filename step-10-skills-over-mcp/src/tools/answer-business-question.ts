import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { type TenantRoute, forTenant } from "../db/client";
import { HAS_SALES_SQL, QUESTIONS, QUESTION_NAMES, type QuestionName, type Row } from "../sales/questions";
import { withToolErrors } from "./errors";

// The model chooses one of ten named questions; each runs a fixed query from
// src/sales/questions.ts with the caller's company as $1. There is no input
// through which SQL, a table name or a company could arrive.

export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 50;

/** A cell of an answer: text, a number, or empty. Shared by the sales tools' output schemas. */
export const rowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));

export const questionSchema = z
  .enum(QUESTION_NAMES)
  .describe(
    "Which question to answer:\n" + QUESTION_NAMES.map((name) => `- ${name}: ${QUESTIONS[name].meaning}`).join("\n"),
  );

const outputSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string().describe("The question in plain words."),
  meaning: z.string().describe("What the numbers mean. Revenue is in Pakistani rupees (PKR)."),
  companyHasSalesData: z.boolean().describe("False when the signed-in company has no orders yet, so every answer is empty."),
  columns: z.array(z.string()).describe("The answer's columns, in order."),
  rows: z.array(rowSchema).describe("The answer, one object per row."),
});

const NUMBER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function formatRow(row: Row): string {
  return Object.values(row)
    .map((value) => (typeof value === "number" ? NUMBER.format(value) : (value ?? "-")))
    .join(", ");
}

/** A short text answer: the first few rows, for people and for models that don't read structured content. */
export function summarize(title: string, rows: Row[], hasSales: boolean): string {
  if (!hasSales) {
    return (
      `${title}: this company has no sales data yet, so there is nothing to report. ` +
      "Tell the user their company's sales tables are empty."
    );
  }
  if (rows.length === 0) return `${title}: none.`;
  const shown = rows.slice(0, 5).map(formatRow).join("; ");
  return `${title} (${rows.length} row${rows.length === 1 ? "" : "s"}): ${shown}${rows.length > 5 ? "; …" : ""}.`;
}

/** Run one question for one company. `limit` is used only by ranked questions. */
export async function answerQuestion(
  tenant: TenantRoute,
  question: QuestionName,
  limit: number,
): Promise<{ rows: Row[]; columns: string[]; hasSales: boolean }> {
  const { sql, ranked } = QUESTIONS[question];
  return forTenant(tenant, async (query) => {
    const hasSales = (await query<{ has_sales: boolean }>(HAS_SALES_SQL))[0]?.has_sales ?? false;
    const rows = await query<Row>(sql, ranked ? [limit] : []);
    return { rows, columns: rows[0] ? Object.keys(rows[0]) : [], hasSales };
  });
}

export function registerAnswerBusinessQuestion(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a question about my company's sales",
      description:
        "Answer one of ten fixed questions about the signed-in company's sales: revenue by month, category or city, " +
        "top products, best and repeat customers, average order value, orders per month, biggest orders, and products " +
        "never sold. Use it when one of these questions fits and get_sales_summary doesn't: revenue by category or " +
        "city, repeat customers, average order value, biggest orders and products never sold. For revenue, orders or " +
        "units by month, product or customer, or for any date range, use get_sales_summary instead: the user sees it " +
        "as a chart. Pick the closest question and explain what it measures. It reads only the signed-in company's " +
        "data and changes nothing. It can't run other queries: if no question fits, say so rather than guessing. " +
        "Amounts are in Pakistani rupees.",
      inputSchema: z.object({
        question: questionSchema,
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .default(DEFAULT_LIMIT)
          .describe(`How many rows to return for top_products, best_customers and biggest_orders (default ${DEFAULT_LIMIT}). Ignored by the others.`),
      }),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "answer_business_question",
      "Try once more; if it fails again, tell the user the sales database is unavailable right now.",
      async ({ question, limit }: { question: QuestionName; limit: number }) => {
        const { title, meaning } = QUESTIONS[question];
        const { rows, columns, hasSales } = await answerQuestion(tenant, question, limit);
        return {
          content: [{ type: "text" as const, text: summarize(title, rows, hasSales) }],
          structuredContent: { question, title, meaning, companyHasSalesData: hasSales, columns, rows },
        };
      },
    ),
  );
}
