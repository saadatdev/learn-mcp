import { z } from "zod";

// What every Mission Hours answer carries besides its numbers, so the model
// can say where a number came from in the same sentence (the client's rule:
// "every answer says where a number came from").
//
// Pure Zod, no Worker imports: the widgets import these schemas too.

/** A student count as shown after small-group suppression: a number, "<5" or "hidden" (src/domain/privacy.ts). */
export const shownCountSchema = z
  .union([z.number().int().min(0), z.string().regex(/^(<\d{1,2}|hidden)$/)])
  .describe('A student count: a number, "<5" (1 to 4 children) or "hidden" (withheld so a small group can\'t be worked out).');

export const answerNotes = {
  source: z
    .string()
    .describe("Where the numbers come from and as of when, in a few words. Say it in the same sentence as the number."),
  definitions: z
    .array(z.string())
    .describe("What the result's terms mean (participants vs children served, fiscal year, ...). Use them; don't contradict them."),
  mustSay: z
    .array(z.string())
    .describe("Notes the answer MUST include, each as one short clause. A note starting \"Can't tell yet\" is the answer: say it first."),
  ifRelevant: z.array(z.string()).describe("Notes to add only if they bear on the user's question."),
};

/** The fiscal year an answer is about. */
export const fiscalYearSchema = z.object({
  year: z.number().int().describe("The fiscal year, named by the year it ends in (FY2027 = July 2026 to June 2027)."),
  label: z.string().describe('For example "FY2027 (Jul 2026 to Jun 2027)".'),
  from: z.string(),
  to: z.string(),
  isCurrent: z.boolean(),
});

export type FiscalYearInfo = z.infer<typeof fiscalYearSchema>;
