import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { ENVIRONMENTS } from "../../environments.ts";
import type { Stage } from "./tenant-databases.ts";

// The sign-in database (D1) from the Node scripts, through `cf d1 raw`.
// Each target reads the D1 that the server using it reads:
//   dev      the LOCAL D1 used by `npm run dev` (.cloudflare/state, with --local)
//   staging  the STAGING D1 (learn-mcp-step-18-staging-auth), used by the staging
//            Worker learn-mcp-step-18-staging (step 18)
//   step     the PRODUCTION D1 (learn-mcp-step-18-auth), used by learn-mcp-step-18
// The two deployed ones go through the Cloudflare API, which needs
// `npx cf auth login` first.
// Values travel as bound parameters (--params), never inside the SQL text, and
// are also checked against strict patterns first, so a typo fails loudly.
// (Step 12 used `wrangler d1 execute`, which had no parameters.)

/**
 * Where a script runs. Staging has its own D1 but shares the dev Neon branches
 * (step-18-dev) with `npm run dev`; production is the step branches (step-18).
 */
export type Target = Stage | "staging";
export const TARGETS: readonly Target[] = ["dev", "staging", "step"];

export function isTarget(value: string | undefined): value is Target {
  return value === "dev" || value === "staging" || value === "step";
}

/** The Neon branches a target uses: staging runs on the dev branches. */
export function neonStage(target: Target): Stage {
  return target === "staging" ? "dev" : target;
}

/**
 * Each target's D1, from environments.ts (the same IDs cloudflare.config.ts
 * binds per mode). The cf CLI takes the database's ID, not its name. The local
 * one is production's ID run with --local: `npm run dev` builds production's
 * shape and simulates its D1 under that ID.
 */
const D1: Record<Target, { id: string; flags: string[]; label: string }> = {
  dev: { id: ENVIRONMENTS.production.d1.id, flags: ["--local"], label: "local" },
  staging: { id: ENVIRONMENTS.staging.d1.id, flags: [], label: "staging" },
  step: { id: ENVIRONMENTS.production.d1.id, flags: [], label: "production" },
};
const CF = "node_modules/cf/bin/cf";

/** Strict on purpose: a value that doesn't look like an email never reaches the database. */
export const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/** Better Auth IDs (and the demo company's): letters, digits, "_" and "-". */
export const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A Hyperdrive binding name. */
export const BINDING = /^HYPERDRIVE[A-Z0-9_]*$/;

export class AuthDbError extends Error {}

export const D1_LABEL: Record<Target, string> = { dev: D1.dev.label, staging: D1.staging.label, step: D1.step.label };

/** Run one SQL statement, with ? placeholders bound to `params`, on the target's D1 and return its rows. */
export function runD1<Row>(sql: string, target: Target, params: string[] = []): Row[] {
  if (!existsSync(CF)) throw new AuthDbError("The cf CLI isn't installed here. Run npm install in the step folder first.");
  // Run cf with this Node directly (no shell), so nothing in the arguments is
  // ever interpreted by a shell.
  const args = [CF, "d1", "raw", D1[target].id, ...D1[target].flags, "--sql", sql, ...(params.length ? ["--params", ...params] : [])];
  const output = execFileSync(process.execPath, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  // cf d1 raw answers with columns and rows; turn each row into an object.
  const [result] = JSON.parse(output) as Array<{ results?: { columns: string[]; rows: unknown[][] } }>;
  const columns = result?.results?.columns ?? [];
  return (result?.results?.rows ?? []).map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]])) as Row);
}

/** One of a person's companies, with where its data lives (no registry row = shared). */
export type Company = { orgId: string; name: string; role: string; tier: string; database: string };

/** Every company this email belongs to, oldest membership first. */
export function companiesOf(email: string, target: Target): Company[] {
  if (!EMAIL.test(email)) throw new AuthDbError(`"${email}" doesn't look like an email address.`);
  return runD1<Company>(
    `SELECT o.id AS orgId, o.name AS name, m.role AS role, ` +
      `coalesce(t.tier, 'shared') AS tier, coalesce(t.database_binding, 'HYPERDRIVE') AS database ` +
      `FROM member m JOIN "user" u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId ` +
      `LEFT JOIN tenant t ON t.org_id = o.id ` +
      `WHERE lower(u.email) = lower(?) ORDER BY m.createdAt`,
    target,
    [email],
  );
}

/** One company by ID, with where its data lives, or undefined. */
export function companyById(orgId: string, target: Target): Omit<Company, "role"> | undefined {
  if (!ID.test(orgId)) throw new AuthDbError(`"${orgId}" doesn't look like a company ID.`);
  return runD1<Omit<Company, "role">>(
    `SELECT o.id AS orgId, o.name AS name, coalesce(t.tier, 'shared') AS tier, ` +
      `coalesce(t.database_binding, 'HYPERDRIVE') AS database ` +
      `FROM organization o LEFT JOIN tenant t ON t.org_id = o.id WHERE o.id = ?`,
    target,
    [orgId],
  )[0];
}

/**
 * Pick one company: by --org, or the only company of --email. A person in
 * several companies is shown the list and asked to choose with --org.
 */
export function pickCompany(target: Target, { org, email }: { org?: string; email?: string }, usage: string): Omit<Company, "role"> {
  if (org) {
    const company = companyById(org, target);
    if (!company) throw new AuthDbError(`No company ${org} in the ${D1_LABEL[target]} sign-in database.`);
    return company;
  }
  if (!email) throw new AuthDbError(usage);
  const companies = companiesOf(email, target);
  if (companies.length === 0) {
    throw new AuthDbError(`No company found for ${email} in the ${D1_LABEL[target]} sign-in database. Sign in once to this step's server first.`);
  }
  if (companies.length > 1) {
    const list = companies.map((c) => `  ${c.orgId}  ${c.name} (${c.role}, ${c.tier})`).join("\n");
    throw new AuthDbError(`${email} belongs to more than one company. Run again with --org and one of these IDs:\n${list}`);
  }
  return companies[0]!;
}
