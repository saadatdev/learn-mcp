import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SKILL_BASE, SKILL_NAMES, callerSkills } from "../skills/catalog";
import type { TenantContext } from "../tenant/context";
import { toolError, withToolErrors } from "./errors";

// The fallback for clients that don't support Skills over MCP yet (step 10).
//
// A client with the extension finds the skills through skills/list and reads
// their files through resources/read. One without it never sees them, so this
// ordinary read-only tool hands over the same files, built by the same source
// (src/skills/catalog.ts). The skill is picked by name from a fixed list.

const SKILLS = SKILL_NAMES;

const inputSchema = z.object({
  skill: z
    .enum(SKILLS)
    .describe('Which skill: "board-prep" (preparing the numbers for a board meeting) or "grant-report-numbers" (the checklist of numbers a funder report needs).'),
  file: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[a-z0-9][a-z0-9._/-]*$/, "Use a file path from the skill's file list, such as references/checklist.md.")
    .optional()
    .describe("A file of the skill other than SKILL.md, by its path in the skill's file list (for example references/checklist.md). Leave it out for SKILL.md."),
});

const outputSchema = z.object({
  skill: z.enum(SKILLS),
  file: z.string().describe("The file returned, relative to the skill's folder."),
  uri: z.string().describe("The file's skill:// URI, the same one a client with Skills over MCP reads."),
  text: z.string().describe("The file's text (Markdown)."),
  files: z
    .array(z.object({ path: z.string(), uri: z.string(), digest: z.string(), size: z.number() }))
    .describe("Every file of the skill, with its sha256 digest and size in bytes."),
});

export function registerReadSkill(server: McpServer, _tenant: TenantContext): void {
  server.registerTool(
    "read_skill",
    {
      title: "Read a skill from this server",
      description:
        "Read one of this server's skills, for clients that don't load Skills over MCP. \"board-prep\" is the " +
        "step-by-step way to prepare a board meeting's numbers; \"grant-report-numbers\" is the checklist of numbers " +
        "a funder report needs. Returns SKILL.md, or another file from the skill's file list, plus that list. Follow " +
        "a skill's steps yourself with the tools it names.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors("read_skill", "Try once more; if it fails again, carry on without the skill and tell the user.", async ({ skill, file }) => {
      const built = await callerSkills().byName(skill);
      const base = built.entry.uri.slice(0, -"SKILL.md".length);
      const path = file ?? "SKILL.md";
      const uri = `${base}${path}`;
      const text = built.files.get(uri);
      const files = [...built.files.keys()].map((fileUri) => {
        const resource = Array.isArray(built.entry.resources) ? built.entry.resources.find((r) => r.uri === fileUri) : undefined;
        return { path: fileUri.slice(base.length), uri: fileUri, digest: resource?.digest ?? "", size: resource?.size ?? 0 };
      });
      if (text === undefined || !uri.startsWith(SKILL_BASE)) {
        return toolError(`The skill "${skill}" has no file "${path}". Its files are: ${files.map((f) => f.path).join(", ")}.`);
      }
      return {
        content: [{ type: "text" as const, text: `Skill ${skill}, ${path}:\n\n${text}` }],
        structuredContent: { skill, file: path, uri, text, files },
      };
    }),
  );
}
