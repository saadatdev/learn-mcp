import { z } from "zod";
import { answerNotes, fiscalYearSchema, shownCountSchema } from "./common";

// program_numbers's result: the Program chart widget (widgets/program-chart.tsx) draws it.

export const PROGRAM_METRICS = ["childrenServed", "participants", "sessionsHeld", "classes"] as const;
export type ProgramMetric = (typeof PROGRAM_METRICS)[number];

export const programRowSchema = z.object({
  slug: z.string(),
  name: z.string(),
  kind: z.string(),
  classes: z.number().int().describe("Classes that ran or are running this fiscal year (cancelled ones not counted)."),
  cancelledClasses: z.number().int(),
  sessionsHeld: z.number().int(),
  sessionsPlanned: z.number().int(),
  seats: z.number().int().describe("Total class capacity."),
  childrenServed: shownCountSchema.nullable().describe("Unique children in this program this fiscal year. Null when not reported yet."),
  participants: shownCountSchema.nullable().describe("Registrations: a child counts once per class. Null when not reported yet."),
  reachAsOf: z.string().nullable(),
});

export const programNumbersOutputSchema = z.object({
  fiscalYear: fiscalYearSchema,
  program: z.string().nullable().describe("The one program asked for, or null for all."),
  rows: z.array(programRowSchema),
  totals: z.object({
    classes: z.number().int(),
    sessionsHeld: z.number().int(),
    sessionsPlanned: z.number().int(),
    seats: z.number().int(),
    childrenServedAllPrograms: shownCountSchema
      .nullable()
      .describe("Unique children across all programs (each child once). NOT the sum of the rows. Null when not reported yet."),
  }),
  ...answerNotes,
});

export type ProgramNumbersOutput = z.infer<typeof programNumbersOutputSchema>;
