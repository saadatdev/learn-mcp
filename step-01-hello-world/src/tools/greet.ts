import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One Zod schema gives the TypeScript type, the runtime check and the JSON
// Schema the model sees, so the limits here are what the model is told.
const inputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('The name of the person to greet, for example "Ada". 1 to 100 characters.'),
});

const outputSchema = z.object({
  greeting: z.string().describe("The greeting text, ready to show to the user."),
});

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for one person, by name. " +
        "Use this when the user asks you to greet someone or say hello to them. " +
        "It only returns the greeting text; it does not send a message to anyone.",
      inputSchema,
      outputSchema,
      // Hints for the client: this tool changes nothing and talks to no outside
      // system, so it is safe to call without asking for confirmation.
      // (destructiveHint and idempotentHint only matter when readOnlyHint is false.)
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.` };
      // Structured content for programs, plus a short text summary for the model.
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}
