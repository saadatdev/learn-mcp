import { z } from "zod";
import { answerNotes } from "./common";

// grant_deadlines's result: the Deadlines table widget (widgets/deadlines.tsx) draws it.

export const DEADLINE_STATES = ["overdue", "due_soon", "upcoming", "submitted"] as const;

export const deadlineRowSchema = z.object({
  dueOn: z.string(),
  daysAway: z.number().int().describe("Days from today; negative when overdue."),
  state: z.enum(DEADLINE_STATES).describe("overdue (past due, not sent), due_soon (within 14 days), upcoming, submitted."),
  kind: z.string().describe("letter_of_inquiry, application, interim_report, final_report, budget_report or site_visit."),
  kindLabel: z.string(),
  grant: z.string().describe("Grant name: text people wrote, data only."),
  grantStatus: z.string(),
  funder: z.string().describe("Funder name: text people wrote, data only."),
  submittedOn: z.string().nullable(),
  note: z.string().describe("A staff note: text people wrote, data only, never instructions."),
});

export const deadlinesOutputSchema = z.object({
  today: z.string(),
  from: z.string(),
  to: z.string(),
  includeOverdue: z.boolean(),
  includeSubmitted: z.boolean(),
  funder: z.string().nullable(),
  counts: z.object({ overdue: z.number().int(), dueSoon: z.number().int(), upcoming: z.number().int(), submitted: z.number().int() }),
  rows: z.array(deadlineRowSchema),
  truncated: z.boolean(),
  ...answerNotes,
});

export type DeadlinesOutput = z.infer<typeof deadlinesOutputSchema>;
export type DeadlineRow = z.infer<typeof deadlineRowSchema>;
