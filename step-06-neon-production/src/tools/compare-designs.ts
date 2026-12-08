import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { readForCompany } from "../db/client";
import { ANOMALIES, ANOMALY_SQL, type AnomalyRow, diffRows } from "../sales/compare";
import { HAS_SALES_SQL, QUESTIONS, QUESTION_NAMES, type QuestionName, type Row } from "../sales/questions";
import { questionSchema, rowSchema } from "./answer-business-question";
import { withToolErrors } from "./errors";

// Runs one question against the old flat spreadsheet (staging.flat_sales) and
// against the normalized tables, both for the caller's company only, and
// explains the differences with the anomalies found in the flat rows.

// Ranked questions are compared in full, so both sides list the same things.
const COMPARE_ALL = 1_000;
// Keep the reply small enough for a model's context.
const MAX_DIFFERENCES = 15;

const outputSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string(),
  companyHasSalesData: z.boolean(),
  flatCanAnswer: z.boolean().describe("False when the flat spreadsheet can't answer this question at all."),
  whyFlatCannotAnswer: z.string().optional(),
  normalizedRows: z.number().int().describe("Rows in the normalized answer."),
  flatRows: z.number().int().describe("Rows in the flat answer."),
  sameRows: z.number().int().describe("Rows that are the same in both answers."),
  differences: z
    .array(
      z.object({
        key: z.string().describe("Which row: the value of its identifying columns."),
        kind: z.enum(["only_in_flat", "only_in_normalized", "different"]),
        flat: rowSchema.nullable(),
        normalized: rowSchema.nullable(),
      }),
    )
    .describe(`Where the answers differ (at most ${MAX_DIFFERENCES}).`),
  moreDifferences: z.number().int().describe("Differences left out to keep the reply short."),
  anomalies: z
    .array(
      z.object({
        kind: z.enum(Object.keys(ANOMALIES) as [keyof typeof ANOMALIES, ...Array<keyof typeof ANOMALIES>]),
        breaks: z.enum(["1NF", "2NF", "3NF"]).describe("The normal form the flat table breaks here."),
        count: z.number().int(),
        examples: z.array(z.string()),
        explanation: z.string(),
      }),
    )
    .describe("Problems found in this company's flat spreadsheet rows, which explain the differences."),
});

function summarize(title: string, result: z.infer<typeof outputSchema>): string {
  if (!result.companyHasSalesData) {
    return `${title}: this company has no sales data yet, so there is nothing to compare. Tell the user their company's sales tables are empty.`;
  }
  const anomalies = result.anomalies.length
    ? ` Anomalies in the flat rows: ${result.anomalies.map((a) => `${a.kind} (${a.count}, breaks ${a.breaks})`).join("; ")}.`
    : "";
  if (!result.flatCanAnswer) return `${title}: ${result.whyFlatCannotAnswer}${anomalies}`;
  const total = result.differences.length + result.moreDifferences;
  const verdict =
    total === 0
      ? `both designs give the same ${result.sameRows} row${result.sameRows === 1 ? "" : "s"}.`
      : `the designs agree on ${result.sameRows} row${result.sameRows === 1 ? "" : "s"} and differ on ${total} ` +
        `(${result.differences.slice(0, 3).map((d) => d.key).join("; ")}${total > 3 ? "; …" : ""}).`;
  return `${title}: ${verdict}${anomalies}`;
}

export function registerCompareDesigns(server: McpServer, identity: Identity): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the normalized database",
      description:
        "Ask one of the ten business questions of both the company's old flat sales spreadsheet (staging.flat_sales, one " +
        "row per order line with the customer and product typed on every row) and the normalized tables, then report " +
        "where the answers differ and which anomalies in the spreadsheet cause it (several values in one cell, a " +
        "customer with two cities, a product with two categories, facts stored on a single order). Use it when the " +
        "user asks why normalization matters, why the spreadsheet gave a different or wrong number, or why a customer " +
        "had two cities. For a plain business answer, use answer_business_question instead. Reads only the signed-in " +
        "company's data and changes nothing.",
      inputSchema: z.object({ question: questionSchema }),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "compare_designs",
      "Try once more; if it fails again, tell the user the sales database is unavailable right now.",
      async ({ question }: { question: QuestionName }) => {
        const spec = QUESTIONS[question];
        const params = spec.ranked ? [COMPARE_ALL] : [];

        const result = await readForCompany(identity, async (query) => {
          const companyHasSalesData = (await query<{ has_sales: boolean }>(HAS_SALES_SQL))[0]?.has_sales ?? false;
          const normalized = await query<Row>(spec.sql, params);
          const flat = "sql" in spec.flat ? await query<Row>(spec.flat.sql, params) : null;
          const found = await query<AnomalyRow>(ANOMALY_SQL);
          return { companyHasSalesData, normalized, flat, found };
        });

        const anomalies = result.found
          .filter((a) => a.count > 0)
          .map((a) => ({ kind: a.kind, breaks: ANOMALIES[a.kind].breaks, count: a.count, examples: a.examples, explanation: ANOMALIES[a.kind].explanation }));
        const { same, differences } = result.flat ? diffRows(spec.key, result.flat, result.normalized) : { same: 0, differences: [] };

        const structured: z.infer<typeof outputSchema> = {
          question,
          title: spec.title,
          companyHasSalesData: result.companyHasSalesData,
          flatCanAnswer: result.flat !== null,
          ...("cannotAnswer" in spec.flat ? { whyFlatCannotAnswer: spec.flat.cannotAnswer } : {}),
          normalizedRows: result.normalized.length,
          flatRows: result.flat?.length ?? 0,
          sameRows: same,
          differences: differences.slice(0, MAX_DIFFERENCES),
          moreDifferences: Math.max(0, differences.length - MAX_DIFFERENCES),
          anomalies,
        };
        return {
          content: [{ type: "text" as const, text: summarize(spec.title, structured) }],
          structuredContent: structured,
        };
      },
    ),
  );
}
