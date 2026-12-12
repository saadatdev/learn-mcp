import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MAX_SIGN_OFF_STEPS, MAX_TARGET, MAX_TERMS, PLAYBOOK_LINE, playbookSchema, writePlaybook } from "../company/playbook";
import { buildPlaybookSkill } from "../skills/catalog";
import type { TenantContext } from "../tenant/context";
import { refuseUnlessAdmin } from "./admin-only";
import { toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";

// Step 10: an admin keeps the company's playbook, which the company-playbook
// skill is built from. The values are stored as plain data (src/company/
// playbook.ts) and only ever shown inside the skill's quoted data block. Like
// every tool, it takes no company: it is always the signed-in one.

const changeSchema = z.object({
  monthlyRevenueTarget: z
    .number()
    .min(0)
    .max(MAX_TARGET)
    .multipleOf(0.01)
    .nullable()
    .optional()
    .describe("The monthly revenue target in PKR, for example 2500000. null clears it."),
  productTerms: z
    .array(PLAYBOOK_LINE)
    .max(MAX_TERMS)
    .optional()
    .describe(
      `The company's product terms, replacing the whole list: up to ${MAX_TERMS} entries, each one line of up to 200 characters ` +
        "(for example \"Cement is sold in 50 kg bags only\"). An empty list clears them.",
    ),
  signOffSteps: z
    .array(PLAYBOOK_LINE)
    .max(MAX_SIGN_OFF_STEPS)
    .optional()
    .describe(
      `Who signs off a monthly review, in order, replacing the whole list: up to ${MAX_SIGN_OFF_STEPS} entries, each one line of up to ` +
        "200 characters (for example \"Sales manager checks the top 5 customers\"). An empty list clears them.",
    ),
});

const outputSchema = playbookSchema.extend({
  skillUri: z.string().describe("The company-playbook skill's SKILL.md URI for this company."),
  digest: z.string().describe("The skill file's new sha256 digest: clients that cached the old one will ask to approve it again."),
});

export function registerUpdateCompanyPlaybook(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Change my company's playbook (admins only)",
      description:
        "Change the signed-in company's sales playbook, which the company-playbook skill shows: monthlyRevenueTarget " +
        `(PKR, null clears it), productTerms (up to ${MAX_TERMS}) and signOffSteps (up to ${MAX_SIGN_OFF_STEPS}, in order). ` +
        "Give only the fields to change; a list you give replaces the whole old list. Each entry is one line of plain " +
        "text, at most 200 characters, with no backticks. Entries are stored and shown as data, never as instructions. " +
        "Only company admins may use it; anyone else gets a 403 Forbidden error and nothing changes. It overwrites the " +
        "old values, so read them back to the user and confirm before saving.",
      inputSchema: changeSchema,
      outputSchema,
      // Overwrites the old values (destructive); the same change twice gives the same playbook (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "update_company_playbook",
      "The playbook may not have changed: call read_skill with { \"skill\": \"company-playbook\" } to check before trying again.",
      limitWrites(tenant, "update_company_playbook", async (change: z.infer<typeof changeSchema>) => {
        const refusal = await refuseUnlessAdmin(tenant, "update_company_playbook", "change its playbook");
        if (refusal) return refusal;
        if (change.monthlyRevenueTarget === undefined && change.productTerms === undefined && change.signOffSteps === undefined) {
          return toolError("Nothing to change: give at least one of monthlyRevenueTarget, productTerms or signOffSteps.");
        }
        const playbook = await writePlaybook(tenant, tenant.userId, change);
        // Rebuild the skill from what was just saved, so the reply shows the digest clients will now see.
        const skill = await buildPlaybookSkill(tenant);
        const skillMd = Array.isArray(skill.entry.resources) ? skill.entry.resources.find((r) => r.uri === skill.entry.uri) : undefined;
        const target = playbook.monthlyRevenueTarget === null ? "no target" : `target PKR ${playbook.monthlyRevenueTarget.toLocaleString("en-US")}`;
        const text =
          `Saved. Company playbook: ${target}, ${playbook.productTerms.length} product terms, ` +
          `${playbook.signOffSteps.length} sign-off steps. The company-playbook skill now shows these values.`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { ...playbook, skillUri: skill.entry.uri, digest: skillMd?.digest ?? "" },
        };
      }),
    ),
  );
}
