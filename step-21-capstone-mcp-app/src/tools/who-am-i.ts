import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callerProfile } from "../auth/directory";
import type { TenantContext } from "../tenant/context";
import { roleLabel } from "./director-only";
import { toolError } from "./errors";

// Shows that a tool knows who is calling without being told: the tenant
// comes from the verified token (user and company) and the membership table
// (role: owners and admins are directors, members are staff), never from the model's arguments. That is why there are none.

const outputSchema = z.object({
  name: z.string(),
  email: z.string(),
  company: z.string().describe("The nonprofit chosen when connecting."),
  role: z.enum(["director", "staff"]).describe("director (sees the budget and logged questions) or staff."),
});

export function registerWhoAmI(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "who_am_i",
    {
      title: "Show who I'm signed in as",
      description:
        "Show which account this connection is signed in as: the person's name and email, the nonprofit they " +
        "chose when they connected, and their role there (director or staff). Use this when the user asks who " +
        "they are signed in as, which nonprofit they are working in, or what they are allowed to see.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const profile = await callerProfile(tenant.userId, tenant.orgId);
      if (!profile) {
        return toolError("This account or its company can no longer be found. Disconnect and connect again.");
      }
      const result = { name: profile.name, email: profile.email, company: profile.companyName, role: roleLabel(tenant.role) };
      return {
        content: [
          {
            type: "text",
            text: `Signed in as ${result.name} (${result.email}) in ${result.company}, as ${result.role === "director" ? "a director" : "staff"}.`,
          },
        ],
        structuredContent: result,
      };
    },
  );
}
