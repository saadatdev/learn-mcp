import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { answerNotes, fiscalYearSchema, shownCountSchema } from "../contracts/common";
import { forTenant } from "../db/client";
import { DIMENSIONS, DIMENSION_LABELS, demographicCounts } from "../domain/demographics";
import { suppressGroup, suppressedTotal, suppressionNote } from "../domain/privacy";
import { findProgram } from "../domain/programs";
import { fiscalYearDefinition, fiscalYearInfo } from "../domain/settings";
import type { TenantContext } from "../tenant/context";
import { answer, fiscalYearInput, programInput, refuse, todayOf, yearNote } from "./answer";
import { type ToolError, toolError, withToolErrors } from "./errors";

// demographics: who the programs reach, as totals per category of ONE
// dimension (grade band, borough, gender, ...), for funder reports. Never a
// child: the table holds counts only, and every count is suppressed here
// (small groups "<5", plus a complementary "hidden" so the total can't give
// a small group back). One dimension per call: crossing two dimensions would
// make groups small enough to point at a child, so the data can't do it.

const inputSchema = z.object({
  dimension: z.enum(DIMENSIONS).describe("Which breakdown: grade_band, borough, gender, race_ethnicity, lunch_eligibility or home_language."),
  fiscal_year: fiscalYearInput,
  program: programInput,
});

const outputSchema = z.object({
  fiscalYear: fiscalYearSchema,
  dimension: z.enum(DIMENSIONS),
  dimensionLabel: z.string(),
  program: z.string().nullable().describe("The program, or null for all programs (each child once)."),
  categories: z.array(z.object({ category: z.string(), children: shownCountSchema, percent: z.number().nullable() })),
  total: shownCountSchema,
  ...answerNotes,
});

export function demographicsHandler(tenant: TenantContext, now: () => Date = () => new Date()) {
  return withToolErrors(
    "demographics",
    "Try once more; if it fails again, tell the user the demographic totals are unavailable right now. Never estimate them.",
    async (input: z.infer<typeof inputSchema>): Promise<ReturnType<typeof answer> | ToolError> => {
      const today = await todayOf(tenant, now());
      const min = today.settings.minGroupSize;
      const year = input.fiscal_year ?? today.currentFiscalYear;
      const future = yearNote(year, today);
      if (future) return toolError(`${future} Ask about FY${today.currentFiscalYear} or an earlier year.`);

      const found = await forTenant(tenant, async (query) => {
        let program: { id: number; name: string } | null = null;
        if (input.program) {
          const match = await findProgram(query, input.program);
          if (!match.match) return refuse(`No program matches "${input.program}". The programs are: ${match.candidates.map((c) => c.name).join(", ")}.`);
          program = { id: match.match.programId, name: match.match.name };
        }
        return { program, rows: await demographicCounts(query, year, input.dimension, program?.id ?? null) };
      });
      if ("refusal" in found) return toolError(found.refusal);

      const fy = fiscalYearInfo(year, today);
      const counts = found.rows.map((r) => r.children);
      const shown = suppressGroup(counts, min);
      const total = suppressedTotal(counts, min);
      const exactTotal = counts.reduce((s, n) => s + n, 0);
      const output: z.infer<typeof outputSchema> = {
        fiscalYear: fy,
        dimension: input.dimension,
        dimensionLabel: DIMENSION_LABELS[input.dimension],
        program: found.program?.name ?? null,
        categories: found.rows.map((r, i) => {
          const value = shown[i]!;
          // A percentage of a withheld count would give it back.
          return { category: r.category, children: value, percent: typeof value === "number" && typeof total === "number" && exactTotal > 0 ? Math.round((value / exactTotal) * 1000) / 10 : null };
        }),
        total,
        source: `Demographic totals from the student system's year-end report for ${fy.label}${found.program ? `, ${found.program.name} only` : ", all programs"}.`,
        definitions: [
          "Children are counted once each" + (found.program ? " in this program." : " across all programs, however many they joined."),
          "Categories are as families reported them; \"Not reported\" is its own category.",
          fiscalYearDefinition(today),
        ],
        mustSay: [
          ...(found.rows.length === 0 ? [`No ${DIMENSION_LABELS[input.dimension].toLowerCase()} totals are loaded for FY${year}${found.program ? ` for ${found.program.name}` : ""}.`] : []),
          ...(shown.some((v) => typeof v !== "number") ? ['Some groups are shown as "<5" or "hidden" to protect children\'s privacy; never estimate them.'] : []),
        ],
        ifRelevant: [suppressionNote(min), ...(fy.isCurrent ? [`FY${year} is still running; these totals are year to date.`] : [])],
      };
      const lines = output.categories.map((c) => `${c.category}: ${c.children}${c.percent !== null ? ` (${c.percent}%)` : ""}`);
      return answer(`${output.dimensionLabel}, ${fy.label}${found.program ? `, ${found.program.name}` : ""}: total ${total} (source: ${output.source})\n${lines.join("\n")}`, output);
    },
  );
}

export function registerDemographics(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "demographics",
    {
      title: "Demographic totals",
      description:
        "Who the programs reach, as totals per category of one breakdown (grade band, borough, gender, race and ethnicity, lunch " +
        "eligibility or home language) for a fiscal year, for one program or all. For funder reports and the board. Totals only: " +
        'small groups are shown as "<5" or "hidden" and individual children can never be looked up.',
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    demographicsHandler(tenant),
  );
}
