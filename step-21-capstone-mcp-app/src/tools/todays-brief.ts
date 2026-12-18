import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { type BriefOutput, briefOutputSchema } from "../contracts/brief";
import { forTenant } from "../db/client";
import { actualsBehind, cleanupChecks } from "../domain/brief";
import { BUDGET_SQL, type BudgetDbRow, booksClosedThrough, paceOf } from "../domain/budget";
import { addDays, daysBetween } from "../domain/fiscal";
import { DUE_SOON_DAYS, deadlinesBetween } from "../domain/grants";
import { suppress } from "../domain/privacy";
import { TERMS_SQL, type TermRow, classFlag, classesOfTerm, pickTerm } from "../domain/programs";
import { fiscalYearDefinition, fiscalYearInfo } from "../domain/settings";
import { humanize } from "../domain/text";
import { OPEN_QUESTIONS_SQL } from "../domain/unanswered";
import type { TenantContext } from "../tenant/context";
import { widgetMeta } from "../ui/widgets";
import { answer, todayOf } from "./answer";
import { isDirectorNow, roleLabel } from "./director-only";
import { withToolErrors } from "./errors";

// todays_brief: the director's (or a staff member's) morning page. What is
// overdue or due soon for funders, which classes of the current term need a
// look, records to clean up, and for directors only the budget's state and
// the questions staff logged. Shown in the Brief widget (widgets/brief.tsx).

const inputSchema = z.object({
  days: z
    .number()
    .int()
    .min(1)
    .max(60)
    .default(DUE_SOON_DAYS)
    .describe(`How many days ahead to look for grant deadlines (default ${DUE_SOON_DAYS}).`),
});

/** Most classes the brief lists; the rest are in class_status. */
const MAX_CLASSES = 8;
/** Most open questions the brief lists. */
const MAX_QUESTIONS = 5;

export function todaysBriefHandler(tenant: TenantContext, now: () => Date = () => new Date()) {
  return withToolErrors(
    "todays_brief",
    "Try once more; if it fails again, use grant_deadlines and class_status instead and tell the user the brief is unavailable.",
    async ({ days }: z.infer<typeof inputSchema>) => {
      const today = await todayOf(tenant, now());
      const { settings } = today;
      const fy = fiscalYearInfo(today.currentFiscalYear, today);
      const director = await isDirectorNow(tenant);

      const data = await forTenant(tenant, async (query) => {
        const deadlines = await deadlinesBetween(
          query,
          { from: today.today, to: addDays(today.today, days) },
          { includeOverdue: true, includeSubmitted: false, funderId: null },
        );
        const terms = await query<TermRow>(TERMS_SQL);
        const { term } = pickTerm(terms, today.today);
        const classes = term ? await classesOfTerm(query, term.termId) : [];
        const cleanup = await cleanupChecks(query, today.today);

        let budget: BriefOutput["budget"] = null;
        let openQuestions: BriefOutput["openQuestions"] = null;
        if (director) {
          const closed = await booksClosedThrough(query, fy.year);
          const lines = await query<BudgetDbRow>(BUDGET_SQL, [fy.year, null, null]);
          const paces = lines.map((line) => paceOf(line, closed, fy.year, settings.fiscalYearStartMonth));
          budget = {
            linesOver: paces.filter((p, i) => p === "over" && lines[i]!.kind === "expense").length,
            linesWithoutActuals: paces.filter((p) => p === "cant_tell_yet").length,
            booksClosedThrough: closed,
          };
          if (actualsBehind(closed, today.today, fy.from)) {
            cleanup.push({
              kind: "budget_actuals_behind",
              text: closed
                ? `Budget actuals are entered only through ${closed}; enter the months since then before reading the budget.`
                : `No budget actuals are entered for FY${fy.year} yet.`,
            });
          }
          openQuestions = (
            await query<{ asked_on: string; topic: string; question: string }>(OPEN_QUESTIONS_SQL, [settings.timezone, MAX_QUESTIONS])
          ).map((q) => ({ askedOn: q.asked_on, topic: q.topic, question: q.question }));
        }
        return { deadlines, term, classes, cleanup, budget, openQuestions };
      });

      const toDeadline = (d: (typeof data.deadlines)[number]) => ({
        dueOn: d.due_on,
        daysAway: daysBetween(today.today, d.due_on),
        kind: humanize(d.kind),
        grant: d.grant,
        funder: d.funder,
      });
      const overdue = data.deadlines.filter((d) => d.due_on < today.today).map(toDeadline);
      const dueSoon = data.deadlines.filter((d) => d.due_on >= today.today).map(toDeadline);

      const flagged = data.classes
        .map((c) => ({ row: c, flag: classFlag(c) }))
        .filter((c): c is { row: (typeof data.classes)[number]; flag: NonNullable<ReturnType<typeof classFlag>> } => c.flag !== null);
      const order = { waitlist: 0, full: 1, under_enrolled: 2, cancelled: 3 } as const;
      flagged.sort((a, b) => order[a.flag] - order[b.flag] || a.row.name.localeCompare(b.row.name));
      const classesToWatch = flagged.slice(0, MAX_CLASSES).map(({ row, flag }) => ({
        name: row.name,
        program: row.program,
        site: row.site,
        flag,
        // Each class shown on its own, never with a total: a plain suppression is enough.
        enrolled: suppress(row.enrolled ?? 0, settings.minGroupSize),
        capacity: row.capacity,
        waitlisted: suppress(row.waitlisted ?? 0, settings.minGroupSize),
      }));
      const running = data.classes.filter((c) => c.status === "running").length;

      const enrolmentDates = data.classes.map((c) => c.as_of).filter((d): d is string => d !== null).sort();
      const output: BriefOutput = {
        today: today.today,
        role: roleLabel(director ? "admin" : "member"),
        fiscalYear: fy,
        currentTerm: data.term ? { name: data.term.name, from: data.term.from, to: data.term.to } : null,
        windowDays: days,
        kpis: [
          { key: "overdue", label: "Deadlines overdue", value: overdue.length },
          { key: "due_soon", label: `Due in the next ${days} days`, value: dueSoon.length },
          { key: "classes_running", label: "Classes running this term", value: running },
          { key: "classes_flagged", label: "Classes to look at", value: flagged.length },
        ],
        overdue,
        dueSoon,
        classesToWatch,
        budget: data.budget,
        openQuestions: data.openQuestions,
        cleanup: data.cleanup,
        source:
          `Grant deadlines from the grants tracker as of today (${today.today}); classes and enrolment from the class schedule` +
          (enrolmentDates.length ? `, enrolment counts as of ${enrolmentDates[enrolmentDates.length - 1]}` : "") +
          (data.budget ? `; budget actuals through ${data.budget.booksClosedThrough ?? "no month yet"}` : "") +
          ".",
        definitions: [
          fiscalYearDefinition(today),
          `"Due soon" means due within ${days} days and not yet submitted; "overdue" means past its date and not submitted.`,
          "A class is flagged when it has a waitlist, is full, is under half full, or was cancelled.",
        ],
        mustSay: [
          ...(overdue.length ? [`${overdue.length} grant deadline${overdue.length === 1 ? " is" : "s are"} overdue.`] : []),
          ...(data.budget && data.budget.booksClosedThrough === null
            ? [`Can't tell yet whether any budget line is over or under: no actuals are entered for FY${fy.year}.`]
            : []),
        ],
        ifRelevant: [
          `Student counts from 1 to ${settings.minGroupSize - 1} are shown as "<${settings.minGroupSize}".`,
          ...(flagged.length > MAX_CLASSES ? [`${flagged.length - MAX_CLASSES} more flagged classes are in class_status.`] : []),
          ...(director ? [] : ["The budget and the questions staff logged are for directors only, so they are not in a staff member's brief."]),
        ],
      };
      return answer(briefText(output), output, widgetMeta("brief"));
    },
  );
}

function briefText(o: BriefOutput): string {
  const parts = [
    `Brief for ${o.today} (${o.role}): ${o.overdue.length} overdue and ${o.dueSoon.length} due in the next ${o.windowDays} days` +
      ` (source: ${o.source})`,
  ];
  for (const d of o.overdue) parts.push(`OVERDUE ${d.dueOn}: ${d.kind}, ${d.grant} (${d.funder})`);
  for (const d of o.dueSoon) parts.push(`${d.dueOn} (${d.daysAway} days): ${d.kind}, ${d.grant} (${d.funder})`);
  if (o.currentTerm) parts.push(`Current term: ${o.currentTerm.name}. Classes to look at: ${o.classesToWatch.length}.`);
  for (const c of o.classesToWatch) parts.push(`${c.name} at ${c.site}: ${humanize(c.flag)} (${c.enrolled} of ${c.capacity}, waitlist ${c.waitlisted})`);
  if (o.budget) parts.push(`Budget: ${o.budget.linesOver} expense lines over, ${o.budget.linesWithoutActuals} without actuals.`);
  if (o.openQuestions?.length) parts.push(`Open questions logged by staff: ${o.openQuestions.length}.`);
  for (const c of o.cleanup) parts.push(`Clean-up: ${c.text}`);
  if (o.mustSay.length) parts.push(`Must say: ${o.mustSay.join(" ")}`);
  return parts.join("\n");
}

export function registerTodaysBrief(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "todays_brief",
    {
      title: "Today's brief",
      description:
        "The signed-in nonprofit's brief for today: grant deadlines overdue and due soon, the current term's classes that need " +
        "a look (waitlists, full, under-enrolled, cancelled), records to clean up, and for directors the budget's state and " +
        "the questions staff logged. Use it for 'what's on today', 'what do I need to know this week' or a Monday check-in. " +
        "For one area in depth use grant_deadlines, class_status or budget_check instead.",
      inputSchema,
      outputSchema: briefOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("brief"),
    },
    todaysBriefHandler(tenant),
  );
}
