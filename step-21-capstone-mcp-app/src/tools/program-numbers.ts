import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { type ProgramNumbersOutput, programNumbersOutputSchema } from "../contracts/programs";
import { forTenant } from "../db/client";
import { childrenAllPrograms } from "../domain/demographics";
import { fiscalYearRange } from "../domain/fiscal";
import { suppress, suppressionNote } from "../domain/privacy";
import { PROGRAM_NUMBERS_SQL, type ProgramNumbersRow, findProgram } from "../domain/programs";
import { fiscalYearDefinition, fiscalYearInfo } from "../domain/settings";
import type { TenantContext } from "../tenant/context";
import { widgetMeta } from "../ui/widgets";
import { answer, fiscalYearInput, programInput, refuse, todayOf, yearNote } from "./answer";
import { toolError, withToolErrors } from "./errors";

// program_numbers: per program, for one fiscal year, how many children it
// served, how many participants (registrations), classes, sessions and seats.
// Shown in the Program chart widget (widgets/program-chart.tsx).

const inputSchema = z.object({ fiscal_year: fiscalYearInput, program: programInput });

export const PARTICIPANTS_DEFINITION =
  "Children served counts each child once per program; participants counts registrations, so a child in two classes counts twice. " +
  "They are different numbers: never call participants children served, or the reverse.";

export function programNumbersHandler(tenant: TenantContext, now: () => Date = () => new Date()) {
  return withToolErrors(
    "program_numbers",
    "Try once more; if it fails again, tell the user the program numbers are unavailable right now. Don't estimate them.",
    async ({ fiscal_year, program }: z.infer<typeof inputSchema>) => {
      const today = await todayOf(tenant, now());
      const { settings } = today;
      const year = fiscal_year ?? today.currentFiscalYear;
      const future = yearNote(year, today);
      if (future) return toolError(`${future} Ask about FY${today.currentFiscalYear} or an earlier year.`);
      const range = fiscalYearRange(year, settings.fiscalYearStartMonth);

      const result = await forTenant(tenant, async (query) => {
        let programId: number | null = null;
        let programName: string | null = null;
        if (program) {
          const found = await findProgram(query, program);
          if (!found.match) return refuse(`No program matches "${program}". The programs are: ${found.candidates.map((c) => c.name).join(", ")}. Call program_numbers again with one of them.`);
          programId = found.match.programId;
          programName = found.match.name;
        }
        const rows = await query<ProgramNumbersRow>(PROGRAM_NUMBERS_SQL, [range.from, range.to, year, programId]);
        const allChildren = programId === null ? await childrenAllPrograms(query, year) : null;
        return { rows, programName, allChildren };
      });
      if ("refusal" in result) {
        return toolError(result.refusal);
      }

      const min = settings.minGroupSize;
      const rows = result.rows.map((r) => ({
        slug: r.slug,
        name: r.name,
        kind: r.kind,
        classes: r.classes,
        cancelledClasses: r.cancelled,
        sessionsHeld: r.sessions_held,
        sessionsPlanned: r.sessions_planned,
        seats: r.seats,
        childrenServed: r.children_served === null ? null : suppress(r.children_served, min),
        participants: r.participants === null ? null : suppress(r.participants, min),
        reachAsOf: r.reach_as_of,
      }));
      const sum = (pick: (r: (typeof rows)[number]) => number) => rows.reduce((total, r) => total + pick(r), 0);
      const reachDates = rows.map((r) => r.reachAsOf).filter((d): d is string => d !== null).sort();
      const missingReach = rows.filter((r) => r.childrenServed === null).map((r) => r.name);
      const fy = fiscalYearInfo(year, today);

      const output: ProgramNumbersOutput = {
        fiscalYear: fy,
        program: result.programName,
        rows,
        totals: {
          classes: sum((r) => r.classes),
          sessionsHeld: sum((r) => r.sessionsHeld),
          sessionsPlanned: sum((r) => r.sessionsPlanned),
          seats: sum((r) => r.seats),
          childrenServedAllPrograms: result.allChildren === null ? null : suppress(result.allChildren, min),
        },
        source:
          `Children served and participants from the student system's reach report` +
          (reachDates.length ? ` as of ${reachDates[reachDates.length - 1]}` : "") +
          `; classes, sessions and seats from the class schedule, for ${fy.label}.`,
        definitions: [
          PARTICIPANTS_DEFINITION,
          fiscalYearDefinition(today),
          "Classes count the year's terms (a term belongs to the fiscal year it starts in); cancelled classes are counted apart.",
        ],
        mustSay: [
          ...(missingReach.length ? [`No reach numbers are reported yet for ${missingReach.join(", ")} in FY${year}.`] : []),
          ...(fy.isCurrent ? [`FY${year} is still running, so these are year-to-date numbers.`] : []),
        ],
        ifRelevant: [
          suppressionNote(min),
          ...(result.programName === null
            ? ["Children served can't be added up across programs (a child in two programs counts in both): use childrenServedAllPrograms for the unique total."]
            : []),
        ],
      };

      const lines = rows.map(
        (r) =>
          `${r.name}: ${r.childrenServed ?? "not reported"} children served, ${r.participants ?? "not reported"} participants, ` +
          `${r.classes} classes, ${r.sessionsHeld} of ${r.sessionsPlanned} sessions held`,
      );
      const text =
        `Program numbers for ${fy.label} (source: ${output.source})\n${lines.join("\n") || "No programs with numbers this year."}` +
        (output.totals.childrenServedAllPrograms !== null ? `\nUnique children across all programs: ${output.totals.childrenServedAllPrograms}.` : "") +
        (output.mustSay.length ? `\nMust say: ${output.mustSay.join(" ")}` : "");
      return answer(text, output, widgetMeta("program-chart"));
    },
  );
}

export function registerProgramNumbers(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "program_numbers",
    {
      title: "Program numbers",
      description:
        "Per program for one fiscal year (July to June): unique children served, participants (registrations), classes, sessions " +
        "held and seats, plus unique children across all programs. Use it for 'how many kids did we serve this year', 'how is " +
        "the summer program doing', or numbers for a report or board deck. Student numbers are totals only, small ones shown as \"<5\".",
      inputSchema,
      outputSchema: programNumbersOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("program-chart"),
    },
    programNumbersHandler(tenant),
  );
}
