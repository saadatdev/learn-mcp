import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { companyMembers, companyName } from "../auth/directory";
import { type TenantContext, toRole } from "../tenant/context";
import { toolError } from "./errors";
import { log } from "../observability/log";

// The first admin-only tool. The company comes from the verified token and the
// role from the membership table on this request (see protectMcp), so a member
// can't reach it by sending a different company or claiming to be an admin.
//
// The tool is still listed for members: a stateless server builds the same tool
// list for everyone, and hiding a tool is not a control anyway. The check below
// runs on every call, which is what keeps members out.

const memberSchema = z.object({
  name: z.string().describe("The person's name."),
  email: z.string().describe("The person's email address."),
  role: z.enum(["admin", "member"]).describe("Their role in this company."),
  joinedAt: z.string().describe("When they joined the company, in ISO 8601 format (UTC)."),
});

const outputSchema = z.object({
  company: z.string().describe("The company these people belong to."),
  members: z.array(memberSchema).describe("Everyone in the company, admins first, then by name."),
});

/** The text a member gets back: an HTTP-403-style refusal that says why and what to do instead. */
export function forbiddenMessage(company: string): string {
  return (
    `403 Forbidden: only admins of ${company} can list its members, and this account is a member. ` +
    "Nothing was looked up. Tell the user to ask one of the company's admins, or to have an admin make them an admin."
  );
}

/** Better Auth stores dates as text or as a number of milliseconds, depending on the database; give one format back. */
function toIsoDate(stored: string | number): string {
  const date = new Date(typeof stored === "number" || /^\d+$/.test(stored) ? Number(stored) : stored);
  return Number.isNaN(date.getTime()) ? String(stored) : date.toISOString();
}

export function registerListCompanyMembers(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List the people in my company (admins only)",
      description:
        "List everyone in the company this connection is signed in to: name, email, role (admin or member) and " +
        "when they joined. Only company admins may use it; for anyone else it returns a 403 Forbidden error and " +
        "looks nothing up. Use it when an admin asks who is on their team or who has admin rights. It always " +
        "lists the signed-in company and takes no input.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const company = (await companyName(tenant.orgId)) ?? "this company";
      // Checked here, on every call, against the role looked up for this request.
      if (tenant.role !== "admin") {
        log.warn({ event: "forbidden", tool: "list_company_members", orgId: tenant.orgId, userId: tenant.userId });
        return toolError(forbiddenMessage(company), "forbidden");
      }

      const members = (await companyMembers(tenant.orgId)).map((member) => ({
        name: member.name,
        email: member.email,
        role: toRole(member.role),
        joinedAt: toIsoDate(member.joinedAt),
      }));
      const admins = members.filter((member) => member.role === "admin").length;
      return {
        content: [
          {
            type: "text",
            text: `${company} has ${members.length} ${members.length === 1 ? "person" : "people"} (${admins} admin${
              admins === 1 ? "" : "s"
            }): ${members.map((member) => `${member.name} (${member.role})`).join(", ")}.`,
          },
        ],
        structuredContent: { company, members },
      };
    },
  );
}
