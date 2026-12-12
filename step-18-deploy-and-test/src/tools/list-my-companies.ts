import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { companiesOfUser } from "../auth/directory";
import { type TenantContext, toRole } from "../tenant/context";

// Which companies the signed-in person belongs to, and which one this
// connection works in. It switches nothing: a token speaks for the company
// chosen when the user connected, for its whole life. To work in another
// company the user disconnects and connects again, picking it on the
// "Choose a company" page. No tool can change the company, because then the
// model (or text it read somewhere) could.
//
// The list holds names and roles, not IDs: no tool takes a company ID, so
// there is nothing for the model to do with one.

const outputSchema = z.object({
  current: z.string().describe("The company this connection works in."),
  companies: z
    .array(
      z.object({
        name: z.string().describe("The company's name."),
        role: z.enum(["admin", "member"]).describe("The user's role there."),
        current: z.boolean().describe("True for the company this connection works in."),
      }),
    )
    .describe("Every company the user belongs to, oldest membership first."),
  howToSwitch: z.string().describe("What the user must do to work in a different company."),
});

export const HOW_TO_SWITCH =
  "This connection stays in its company. To work in another company, disconnect this server in your AI app, " +
  "connect again, and choose that company on the \"Choose a company\" page.";

export function registerListMyCompanies(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role in each, and say which one this " +
        "connection works in. Use it when the user asks which companies they can access or how to switch. " +
        "It cannot switch companies, and no tool can: tell the user to disconnect and reconnect this server, " +
        "choosing the other company when asked. Takes no input.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const rows = await companiesOfUser(tenant.userId);
      const companies = rows.map((row) => ({ name: row.name, role: toRole(row.role), current: row.orgId === tenant.orgId }));
      const current = companies.find((company) => company.current)?.name ?? "this company";
      const others = companies.filter((company) => !company.current);
      const text =
        `This connection works in ${current}. ` +
        (others.length === 0
          ? "You don't belong to any other company."
          : `You also belong to ${others.map((c) => `${c.name} (${c.role})`).join(", ")}. ${HOW_TO_SWITCH}`);
      return {
        content: [{ type: "text", text }],
        structuredContent: { current, companies, howToSwitch: HOW_TO_SWITCH },
      };
    },
  );
}
