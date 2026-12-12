import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Stage } from "./tenant-databases.ts";

// The sign-in database (D1) from the Node scripts, through `cf d1 raw`.
// Each stage reads the D1 that the server using it reads:
//   dev   the LOCAL D1 used by `npm run dev` (.cloudflare/state, with --local)
//   step  the DEPLOYED D1 (learn-mcp-step-14-auth), through the Cloudflare API,
//         which needs `npx cf auth login` first
// Values travel as bound parameters (--params), never inside the SQL text, and
// are also checked against strict patterns first, so a typo fails loudly.
// (Step 12 used `wrangler d1 execute`, which had no parameters.)

export const AUTH_DATABASE = "learn-mcp-step-14-auth";
/** The cf CLI takes the database's ID, not its name (cloudflare.config.ts has it too). */
export const AUTH_DATABASE_ID = "0be44fff-e89b-400d-882a-aa5e65b323d9";
const CF = "node_modules/cf/bin/cf";

/** Strict on purpose: a value that doesn't look like an email never reaches the database. */
export const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/** Better Auth IDs (and the demo company's): letters, digits, "_" and "-". */
export const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A Hyperdrive binding name. */
export const BINDING = /^HYPERDRIVE[A-Z0-9_]*$/;

export class AuthDbError extends Error {}

const FLAGS: Record<Stage, string[]> = { dev: ["--local"], step: [] };
export const D1_LABEL: Record<Stage, string> = { dev: "local", step: "deployed" };

/** Run one SQL statement, with ? placeholders bound to `params`, on the stage's D1 and return its rows. */
export function runD1<Row>(sql: string, stage: Stage, params: string[] = []): Row[] {
  if (!existsSync(CF)) throw new AuthDbError("The cf CLI isn't installed here. Run npm install in the step folder first.");
  // Run cf with this Node directly (no shell), so nothing in the arguments is
  // ever interpreted by a shell.
  const args = [CF, "d1", "raw", AUTH_DATABASE_ID, ...FLAGS[stage], "--sql", sql, ...(params.length ? ["--params", ...params] : [])];
  const output = execFileSync(process.execPath, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  // cf d1 raw answers with columns and rows; turn each row into an object.
  const [result] = JSON.parse(output) as Array<{ results?: { columns: string[]; rows: unknown[][] } }>;
  const columns = result?.results?.columns ?? [];
  return (result?.results?.rows ?? []).map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]])) as Row);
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
      `WHERE lower(u.email) = lower(?) ORDER BY m.createdAt`,
    stage,
    [email],
  );
}

/** One company by ID, with where its data lives, or undefined. */
export function companyById(orgId: string, stage: Stage): Omit<Company, "role"> | undefined {
  if (!ID.test(orgId)) throw new AuthDbError(`"${orgId}" doesn't look like a company ID.`);
  return runD1<Omit<Company, "role">>(
    `SELECT o.id AS orgId, o.name AS name, coalesce(t.tier, 'shared') AS tier, ` +
      `coalesce(t.database_binding, 'HYPERDRIVE') AS database ` +
      `FROM organization o LEFT JOIN tenant t ON t.org_id = o.id WHERE o.id = ?`,
    stage,
    [orgId],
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
