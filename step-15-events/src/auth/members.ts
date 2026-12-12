import { env } from "cloudflare:workers";
import { auth } from "./auth";
import { AUTH_PAGES, INVITATION_TTL_SECONDS } from "./options";
import { type Role, toRole } from "../tenant/context";

// Invitations and removals, written through Better Auth's own database
// adapter. Why not the organization plugin's endpoints? They act for a
// signed-in BROWSER session (a cookie), and an MCP call carries the
// connector's OAuth token instead. So the tools check the caller's admin role
// themselves (from the tenant context, re-read from D1 on this request), and
// these functions write the same rows the plugin would write, in the same
// shape, so the plugin's accept page and its own checks keep working.
//
// Every function takes the company from the verified tenant context, never
// from tool input, and touches only that company's rows.


export type Invitation = { id: string; email: string; role: Role; expiresAt: string; link: string; refreshed: boolean };

type InvitationRow = { id: string; organizationId: string; email: string; role: string | null; status: string; expiresAt: Date };
type MemberRow = { id: string; organizationId: string; userId: string; role: string };
type UserRow = { id: string; email: string; name: string };

/** The page where an invitee accepts, on this server. */
export function invitationLink(id: string): string {
  const url = new URL(AUTH_PAGES.acceptInvitation, env.BETTER_AUTH_URL);
  url.searchParams.set("id", id);
  return url.href;
}

async function userByEmail(email: string): Promise<UserRow | null> {
  const { adapter } = await auth.$context;
  return adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email.toLowerCase() }] });
}

async function memberOf(orgId: string, userId: string): Promise<MemberRow | null> {
  const { adapter } = await auth.$context;
  return adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  });
}

/** Is someone with this email already in the company? */
export async function isMemberByEmail(orgId: string, email: string): Promise<boolean> {
  const user = await userByEmail(email);
  return user ? (await memberOf(orgId, user.id)) !== null : false;
}

/**
 * Invite `email` to the company as `role`. A pending invitation for the same
 * address is refreshed (new role, new expiry, same link) rather than
 * duplicated, so calling this twice leaves one invitation.
 */
export async function inviteToCompany(orgId: string, inviterId: string, email: string, role: Role): Promise<Invitation> {
  const { adapter } = await auth.$context;
  const address = email.toLowerCase();
  const expiresAt = new Date(Date.now() + INVITATION_TTL_SECONDS * 1000);

  const pending = await adapter.findOne<InvitationRow>({
    model: "invitation",
    where: [
      { field: "organizationId", value: orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
  });

  if (pending) {
    await adapter.update({
      model: "invitation",
      where: [{ field: "id", value: pending.id }],
      update: { role, expiresAt, inviterId },
    });
    return { id: pending.id, email: address, role, expiresAt: expiresAt.toISOString(), link: invitationLink(pending.id), refreshed: true };
  }

  const created = await adapter.create<Record<string, unknown>, InvitationRow>({
    model: "invitation",
    data: { organizationId: orgId, email: address, role, status: "pending", expiresAt, inviterId, createdAt: new Date() },
  });
  return { id: created.id, email: address, role, expiresAt: expiresAt.toISOString(), link: invitationLink(created.id), refreshed: false };
}

export type Removal = { removed: true; userId: string; name: string; email: string; role: Role } | { removed: false; reason: "self" | "not_a_member" };

/**
 * Remove the person with `email` from the company, and cancel any pending
 * invitation for that address there, so an old link can't bring them back.
 * Their next /mcp call fails, because every request re-checks membership.
 */
export async function removeFromCompany(orgId: string, callerId: string, email: string): Promise<Removal> {
  const { adapter } = await auth.$context;
  const user = await userByEmail(email);
  const member = user ? await memberOf(orgId, user.id) : null;
  if (!user || !member) return { removed: false, reason: "not_a_member" };
  if (user.id === callerId) return { removed: false, reason: "self" };

  await adapter.delete({ model: "member", where: [{ field: "id", value: member.id }] });
  await adapter.updateMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: orgId },
      { field: "email", value: user.email.toLowerCase() },
      { field: "status", value: "pending" },
    ],
    update: { status: "canceled" },
  });
  return { removed: true, userId: user.id, name: user.name, email: user.email, role: toRole(member.role) };
}

/** What the accept page shows about an invitation (and whether it can still be accepted). */
export type InvitationView = { email: string; role: string; companyName: string; usable: boolean };

export async function invitationView(id: string): Promise<InvitationView | null> {
  const row = await env.AUTH_DB.prepare(
    `SELECT i.email AS email, i.role AS role, i.status AS status, i.expiresAt AS expiresAt, o.name AS companyName
       FROM invitation i JOIN organization o ON o.id = i.organizationId
      WHERE i.id = ?`,
  )
    .bind(id)
    .first<{ email: string; role: string | null; status: string; expiresAt: string | number; companyName: string }>();
  if (!row) return null;
  const expires = new Date(typeof row.expiresAt === "number" || /^\d+$/.test(row.expiresAt) ? Number(row.expiresAt) : row.expiresAt);
  return {
    email: row.email,
    role: row.role ?? "member",
    companyName: row.companyName,
    usable: row.status === "pending" && expires.getTime() > Date.now(),
  };
}
