import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { todayIn } from "../src/domain/fiscal.ts";
import { AuthDbError, D1_LABEL, EMAIL, type Target, isTarget, neonStage, runD1 } from "./lib/auth-db.ts";
import { describeTarget } from "./lib/migrations.ts";
import { ORG_PROFILE, SAMPLE_ORGS, type SampleOrg, sampleData } from "./lib/sample-data.ts";
import { seedCompany } from "./lib/seed.ts";
import { TENANT_DATABASES, TenantDatabaseError, ownerUrlOf } from "./lib/tenant-databases.ts";

// Load one sample nonprofit for a signed-in person, so the demo has data:
//
//   npm run db:seed -- step --email you@example.com --org harbor
//   npm run db:seed -- dev  --email you@example.com --org riverside --role staff
//
// Targets: dev (local D1 + Neon step-21-dev), staging (staging D1 + step-21-dev)
// and step (production D1 + Neon step-21). The person must have signed in to
// that server once, so their user row exists.
//
// It does two things:
//  1. In the sign-in database (D1): finds or creates the organization "Harbor
//     Writers" (or "Riverside Readers") and makes the person a member:
//     director (Better Auth role owner) by default, or staff (member) with
//     --role staff. Reconnect the connector and pick that company to use it.
//  2. In Neon, as the branch owner: replaces that company's sample rows
//     (scripts/lib/sample-data.ts, all fiction) in one transaction, every
//     statement scoped to that company by org_id.
//
// SAMPLE DATA ONLY: no child, no funder contact, no real organisation.
// The connection string comes from .env.neon by name and is never printed.

const USAGE =
  "Usage: npm run db:seed -- <dev|staging|step> --email <you@example.com> --org <harbor|riverside> [--role director|staff]";

class SeedError extends Error {}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
}

/** Find or create the sample organization, and make the person a member with the role asked for. */
function ensureMembership(target: Target, email: string, org: SampleOrg, role: "owner" | "member"): { orgId: string; created: boolean } {
  const users = runD1<{ id: string }>(`SELECT id FROM "user" WHERE lower(email) = lower(?)`, target, [email]);
  if (users.length === 0) {
    throw new SeedError(`No user ${email} in the ${D1_LABEL[target]} sign-in database. Connect to this server and sign in once first.`);
  }
  const userId = users[0]!.id;
  const profile = ORG_PROFILE[org];
  const now = new Date().toISOString();

  let created = false;
  let orgId = runD1<{ id: string }>(`SELECT id FROM organization WHERE slug = ?`, target, [profile.slug])[0]?.id;
  if (!orgId) {
    orgId = randomUUID().replaceAll("-", "");
    runD1(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`, target, [orgId, profile.name, profile.slug, now]);
    created = true;
  }
  const member = runD1<{ id: string }>(`SELECT id FROM member WHERE organizationId = ? AND userId = ?`, target, [orgId, userId])[0];
  if (member) {
    runD1(`UPDATE member SET role = ? WHERE id = ?`, target, [role, member.id]);
  } else {
    runD1(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`, target, [
      randomUUID().replaceAll("-", ""),
      orgId,
      userId,
      role,
      now,
    ]);
  }
  return { orgId, created };
}

async function main(): Promise<void> {
  const [target, ...args] = process.argv.slice(2);
  if (!isTarget(target)) throw new SeedError(USAGE);
  const email = option(args, "email");
  const org = option(args, "org");
  const roleName = option(args, "role") ?? "director";
  if (!email || !EMAIL.test(email)) throw new SeedError(`--email must be the address you signed in with.\n${USAGE}`);
  if (!org || !SAMPLE_ORGS.includes(org as SampleOrg)) throw new SeedError(`--org must be harbor or riverside.\n${USAGE}`);
  if (roleName !== "director" && roleName !== "staff") throw new SeedError(`--role must be director or staff.\n${USAGE}`);
  const sample = org as SampleOrg;

  // 1. Sign-in database.
  const { orgId, created } = ensureMembership(target, email, sample, roleName === "director" ? "owner" : "member");
  console.log(
    `${D1_LABEL[target]} sign-in database: ${created ? "created" : "found"} ${ORG_PROFILE[sample].name} (${orgId}); ${email} is ${roleName}.`,
  );

  // 2. Neon. Mission Hours has one tenant database, the shared one.
  const db = TENANT_DATABASES[0]!;
  const stage = neonStage(target);
  const connectionString = ownerUrlOf(db, stage);
  const today = todayIn("America/New_York");
  const data = sampleData(sample, orgId, today);
  console.log(`Seeding ${db.branch[stage]} as the owner: ${describeTarget(connectionString)} (sample data as of ${today})`);
  const client = new Client({ connectionString, application_name: "learn-mcp-step-21-seed", enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    const summary = await seedCompany(client, orgId, data);
    for (const [table, count] of Object.entries(summary)) console.log(`  ${table}: ${count}`);
  } finally {
    await client.end();
  }
  console.log(`Done. Reconnect the connector and choose ${ORG_PROFILE[sample].name} when asked for a company.`);
}

main().catch((error: unknown) => {
  const known = error instanceof SeedError || error instanceof AuthDbError || error instanceof TenantDatabaseError;
  console.error(known ? `Seed stopped: ${(error as Error).message}` : error);
  process.exitCode = 1;
});
