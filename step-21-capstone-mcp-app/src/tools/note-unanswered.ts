import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { TOPICS, logQuestion } from "../domain/unanswered";
import { isCleanText } from "../security/untrusted";
import type { TenantContext } from "../tenant/context";
import { answer } from "./answer";
import { type ToolError, toolError, withToolErrors } from "./errors";

// note_unanswered: the one write in Mission Hours v1. When the data can't
// answer a question, the model logs it here so the director can see what
// people ask that the data doesn't cover (it shows in the director's
// todays_brief). Logging is never the answer: the model still tells the user
// what isn't available and gives the closest real numbers.
//
// It only ever INSERTs one row (the connector role may insert into this table
// and nothing else), for the caller's company and user from the token. A
// retry of the same question within a day is not stored twice.

const inputSchema = z.object({
  question: z.string().trim().min(5).max(500).describe("The user's question, in their words. Never include a child's name or other personal details."),
  reason: z.string().trim().min(5).max(300).describe("Why the data couldn't answer it, e.g. 'attendance isn't tracked' or 'no tool covers volunteer hours'."),
  topic: z.enum(TOPICS).describe("The closest area."),
});

const outputSchema = z.object({
  questionId: z.number().int(),
  logged: z.boolean().describe("False when the same question was already logged by this user in the last 24 hours."),
  message: z.string(),
});

export function noteUnansweredHandler(tenant: TenantContext) {
  return withToolErrors(
    "note_unanswered",
    "Don't retry; answer the user without logging and mention the question couldn't be saved.",
    async (input: z.infer<typeof inputSchema>): Promise<ReturnType<typeof answer> | ToolError> => {
      // One line of plain text: no control characters or markup in what a director will read.
      if (!isCleanText(input.question) || !isCleanText(input.reason)) {
        return toolError("The question or reason contains line breaks, markup or hidden characters. Send them as one line of plain text.");
      }
      const result = await forTenant(tenant, (query) => logQuestion(query, { askedBy: tenant.userId, ...input }), { write: true });
      const message = result.isNew
        ? "Logged for the director to review. Now answer the user: say what isn't available and give the closest real numbers."
        : "This question was already logged in the last 24 hours, so it wasn't stored again. Now answer the user.";
      return answer(message, { questionId: result.questionId, logged: result.isNew, message });
    },
  );
}

export function registerNoteUnanswered(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "note_unanswered",
    {
      title: "Log a question the data couldn't answer",
      description:
        "Log a question that no tool could answer from the data, with the reason, so the director can see what's missing. Call " +
        "it after you have tried the tools, then still answer the user: say what isn't available and give the closest real " +
        "numbers. It adds one note and changes nothing else.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    noteUnansweredHandler(tenant),
  );
}
