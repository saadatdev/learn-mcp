import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { companyName } from "../auth/directory";
import { inviteToCompany, isMemberByEmail, removeFromCompany } from "../auth/members";
import { endSubscriptionsOf } from "../events/consumer";
import { confirmDestructive, confirmationTokenField } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { refuseUnlessAdmin } from "./admin-only";
import { loggableError, toolError, withToolErrors } from "./errors";
import { limitWrites } from "./rate-limit";
import { log } from "../observability/log";

// Admin-only member management. Better Auth's organization endpoints expect a
// signed-in browser session, not this connector's OAuth token, so these tools
// check the admin role themselves (refuseUnlessAdmin) and write through Better
// Auth's database adapter (src/auth/members.ts). People are named by email,
// never by user ID, and the company is always the one this connection signed
// in to.

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));

const inviteInput = z.object({
  email: email.describe("The email address of the person to invite. They must sign in with exactly this address to accept."),
  role: z.enum(["admin", "member"]).default("member").describe("Their role once they join: member (the default) or admin."),
});

const inviteOutput = z.object({
  company: z.string(),
  email: z.string().describe("Who the invitation is for."),
  role: z.enum(["admin", "member"]),
  link: z.string().describe("The link to send them. This server sends no email: the admin passes it on."),
  expiresAt: z.string().describe("When the link stops working (ISO 8601, UTC)."),
  refreshed: z.boolean().describe("True if a pending invitation already existed and was renewed instead of duplicated."),
});

export function registerInviteMember(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to my company (admins only)",
      description:
        "Invite a person, by email, to join the signed-in company as a member or an admin, and get back an " +
        "invitation link that works for 48 hours. This server sends no email: give the link to the user to pass " +
        "on privately. The invitee opens it, signs in (or creates an account) with exactly that email address, and " +
        "accepts. Inviting the same address again renews the same link. Only company admins may use it; anyone " +
        "else gets a 403 Forbidden error and nothing is created.",
      inputSchema: inviteInput,
      outputSchema: inviteOutput,
      // Adds an invitation and never removes anything (not destructive);
      // repeating it renews the one invitation (idempotent). No email goes out
      // (not open world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "invite_member",
      "The invitation may not have been created: try once more, and if it fails again tell the user to try later.",
      limitWrites(tenant, "invite_member", async (input: z.infer<typeof inviteInput>) => {
        const refusal = await refuseUnlessAdmin(tenant, "invite_member", "invite people");
        if (refusal) return refusal;
        const company = (await companyName(tenant.orgId)) ?? "this company";
        if (await isMemberByEmail(tenant.orgId, input.email)) {
          return toolError(`${input.email} is already in ${company}. No invitation was created.`);
        }
        const invitation = await inviteToCompany(tenant.orgId, tenant.userId, input.email, input.role);
        const result = { company, email: invitation.email, role: invitation.role, link: invitation.link, expiresAt: invitation.expiresAt, refreshed: invitation.refreshed };
        const text =
          `${invitation.refreshed ? "Renewed the invitation" : "Invited"} ${invitation.email} to ${company} as ${
            invitation.role === "admin" ? "an admin" : "a member"
          }. Send them this link yourself (no email was sent): ${invitation.link} . It works until ${invitation.expiresAt} ` +
          "and only for someone signed in with that email address.";
        return { content: [{ type: "text" as const, text }], structuredContent: result };
      }),
    ),
  );
}

const removeInput = z.object({
  email: email.describe("The email address of the person to remove from the company."),
  // Step 16: the two-call confirmation, for clients without elicitation.
  confirmationToken: confirmationTokenField,
});

const removeOutput = z.object({
  company: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]).describe("The role they had."),
});

export function registerRemoveMember(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from my company (admins only)",
      description:
        "Remove a person, by email, from the signed-in company, and cancel any pending invitation for that address. " +
        "From their next request they can no longer see or change anything in this company; their account and any " +
        "other companies they belong to are not affected. You can't remove yourself. Only company admins may use " +
        "it; anyone else gets a 403 Forbidden error and nothing changes. The user must confirm by typing the person's email " +
        "(the server asks them; clients without forms get a confirmationToken to send back).",
      inputSchema: removeInput,
      outputSchema: removeOutput,
      // Takes away someone's access (destructive); removing them twice leaves
      // the same result (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolErrors(
      "remove_member",
      "They may not have been removed: call list_company_members to check before trying again.",
      limitWrites(tenant, "remove_member", async (input: z.infer<typeof removeInput>, ctx: ServerContext) => {
        const refusal = await refuseUnlessAdmin(tenant, "remove_member", "remove people");
        if (refusal) return refusal;
        const company = (await companyName(tenant.orgId)) ?? "this company";
        // Step 16: the user confirms by typing the email of the person being removed.
        const confirmed = await confirmDestructive(ctx, tenant, {
          tool: "remove_member",
          args: input,
          action: `Remove ${input.email} from ${company}: from their next request they lose all access to ${company}, and any pending invitation for that address is cancelled. You can invite them again later, but their webhook subscriptions end now.`,
          word: input.email,
        });
        if (!confirmed.ok) return confirmed.result;
        const outcome = await removeFromCompany(tenant.orgId, tenant.userId, input.email);
        if (!outcome.removed) {
          return toolError(
            outcome.reason === "self"
              ? `You can't remove yourself from ${company}. Ask another admin to do it. Nothing was changed.`
              : `${input.email} isn't a member of ${company}. Nothing was changed. Call list_company_members to see who is.`,
          );
        }
        log.info({ event: "member_removed", orgId: tenant.orgId, by: tenant.userId, requestId: tenant.requestId });
        // Step 15: end their webhook subscriptions now, rather than when the
        // next event finds them gone. Best effort: the queue consumer re-checks
        // membership before every delivery anyway, so a failure here leaks nothing.
        try {
          await endSubscriptionsOf(tenant.orgId, outcome.userId, "The subscriber is no longer a member of this company.");
        } catch (error) {
          log.error({ event: "member_subscriptions_not_ended", orgId: tenant.orgId, requestId: tenant.requestId, error: loggableError(error) });
        }
        const result = { company, name: outcome.name, email: outcome.email, role: outcome.role };
        return {
          content: [
            {
              type: "text" as const,
              text: `Removed ${outcome.name} (${outcome.email}, ${outcome.role}) from ${company}. Their next request to this company will be refused.`,
            },
          ],
          structuredContent: result,
        };
      }),
    ),
  );
}
