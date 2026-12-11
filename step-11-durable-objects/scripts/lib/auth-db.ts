import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Stage } from "./tenant-databases.ts";

// The sign-in database (D1) from the Node scripts, through `wrangler d1 execute`.
// Each stage reads the D1 that the server using it reads:
//   dev   the LOCAL D1 used by `npm run dev`
//   step  the DEPLOYED D1 (learn-mcp-step-11-auth)
// wrangler d1 execute has no bound parameters, so every value that goes into
// the SQL is checked against a strict pattern first (no quotes, no spaces).

export const AUTH_DATABASE = "learn-mcp-step-11-auth";
const WRANGLER = "node_modules/wrangler/bin/wrangler.js";

/** Strict on purpose: the email is written into a SQL string for wrangler. */
export const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/** Better Auth IDs (and the demo company's): letters, digits, "_" and "-". */
export const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A Hyperdrive binding name. */
export const BINDING = /^HYPERDRIVE[A-Z0-9_]*$/;

export class AuthDbError extends Error {}

const FLAG: Record<Stage, string> = { dev: "--local", step: "--remote" };
export const D1_LABEL: Record<Stage, string> = { dev: "local", step: "deployed" };

/** Run one SQL statement on the stage's D1 and return its rows. */
export function runD1<Row>(sql: string, stage: Stage): Row[] {
  if (!existsSync(WRANGLER)) throw new AuthDbError("Wrangler isn't installed here. Run npm install in the step folder first.");
  // Run wrangler with this Node directly (no shell), so nothing in the
  // arguments is ever interpreted by a shell.
  const output = execFileSync(process.execPath, [WRANGLER, "d1", "execute", AUTH_DATABASE, FLAG[stage], "--json", "--command", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [result] = JSON.parse(output) as Array<{ results: Row[] }>;
  return result?.results ?? [];
}

/** One of a person's companies, with where its data lives (no registry row = shared). */
export type Company = { orgId: string; name: string; role: string; tier: string; database: string };

/** Every company this email belongs to, oldest membership first. */
export function companiesOf(email: string, stage: Stage): Company[] {
  if (!EMAIL.test(email)) throw new AuthDbError(`"${email}" doesn't look like an email address.`);
  return runD1<Company>(
    `SELECT o.id AS orgId, o.name AS name, m.role AS role, ` +
      `coalesce(t.tier, 'shared') AS tier, coalesce(t.database_binding, 'HYPERDRIVE') AS database ` +
      `FROM member m JOIN "user" u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId ` +
      `LEFT JOIN tenant t ON t.org_id = o.id ` +
      `WHERE lower(u.email) = lower('${email}') ORDER BY m.createdAt`,
    stage,
  );
}

/** One company by ID, with where its data lives, or undefined. */
export function companyById(orgId: string, stage: Stage): Omit<Company, "role"> | undefined {
  if (!ID.test(orgId)) throw new AuthDbError(`"${orgId}" doesn't look like a company ID.`);
  return runD1<Omit<Company, "role">>(
    `SELECT o.id AS orgId, o.name AS name, coalesce(t.tier, 'shared') AS tier, ` +
      `coalesce(t.database_binding, 'HYPERDRIVE') AS database ` +
      `FROM organization o LEFT JOIN tenant t ON t.org_id = o.id WHERE o.id = '${orgId}'`,
    stage,
  )[0];
}

/**
 * Pick one company: by --org, or the only company of --email. A person in
 * several companies is shown the list and asked to choose with --org.
 */
export function pickCompany(stage: Stage, { org, email }: { org?: string; email?: string }, usage: string): Omit<Company, "role"> {
  if (org) {
    const company = companyById(org, stage);
    if (!company) throw new AuthDbError(`No company ${org} in the ${D1_LABEL[stage]} sign-in database.`);
    return company;
  }
  if (!email) throw new AuthDbError(usage);
  const companies = companiesOf(email, stage);
  if (companies.length === 0) {
    throw new AuthDbError(`No company found for ${email} in the ${D1_LABEL[stage]} sign-in database. Sign in once to this step's server first.`);
  }
  if (companies.length > 1) {
    const list = companies.map((c) => `  ${c.orgId}  ${c.name} (${c.role}, ${c.tier})`).join("\n");
    throw new AuthDbError(`${email} belongs to more than one company. Run again with --org and one of these IDs:\n${list}`);
  }
  return companies[0]!;
}
