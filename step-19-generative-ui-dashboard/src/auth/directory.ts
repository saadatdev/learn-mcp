import { env } from "cloudflare:workers";

// Read-only lookups of people and companies in the auth database, for tools
// that show who someone is. Tools call these and never query D1 themselves.

export type CallerProfile = { name: string; email: string; companyName: string };

/** The signed-in person's name and email, and the name of the company they connected with. */
export async function callerProfile(userId: string, orgId: string): Promise<CallerProfile | null> {
  return env.AUTH_DB.prepare(
    `SELECT u.name AS name, u.email AS email, o.name AS companyName
       FROM user u, organization o
      WHERE u.id = ? AND o.id = ?`,
  )
    .bind(userId, orgId)
    .first<CallerProfile>();
}

export type CompanyMember = { name: string; email: string; role: string; joinedAt: string | number };

/** Everyone in one company, admins first, then by name. Callers must check the caller is an admin first. */
export async function companyMembers(orgId: string): Promise<CompanyMember[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ?
      ORDER BY CASE WHEN m.role LIKE '%admin%' OR m.role LIKE '%owner%' THEN 0 ELSE 1 END, u.name`,
  )
    .bind(orgId)
    .all<CompanyMember>();
  return results;
}

/** One company's display name. */
export async function companyName(orgId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare(`SELECT name FROM organization WHERE id = ?`).bind(orgId).first<{ name: string }>();
  return row?.name ?? null;
}

export type UserCompany = { orgId: string; name: string; role: string };

/** Every company one user belongs to, oldest membership first. For list_my_companies: the user's own list only. */
export async function companiesOfUser(userId: string): Promise<UserCompany[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o.id AS orgId, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY m.createdAt, o.name`,
  )
    .bind(userId)
    .all<UserCompany>();
  return results;
}
