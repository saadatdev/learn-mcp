import { Client } from "pg";
import { AuthDbError, BINDING, D1_LABEL, ID, isTarget, neonStage, pickCompany, runD1 } from "./lib/auth-db.ts";
import { TENANT_DATABASES, TenantDatabaseError, databaseForBinding, ownerUrlOf, type Stage } from "./lib/tenant-databases.ts";

// Put a company on a tier, by writing its row in the tenant registry (the D1
// `tenant` table). This is an operator's job, never a tool's: nothing the
// model sends can move a company to another database.
//
//   npm run tenant:set-tier -- <dev|staging|step> --email you@example.com --tier enterprise
//   npm run tenant:set-tier -- <dev|staging|step> --org <company id> --tier enterprise [--database enterprise]
//   npm run tenant:set-tier -- <dev|staging|step> --org <company id> --tier shared
//
//   dev      writes the LOCAL D1 (npm run dev)      and checks the dev branches
//   staging  writes the STAGING D1 (step 18)        and checks the dev branches
//   step     writes the PRODUCTION D1               and checks the step branches
//
// It does NOT copy data between databases. Moving a company that already has
// business rows would strand them in the old database, so the script checks
// the company's current database first and refuses if it holds any of the
// company's rows. Promote a company before seeding it (or move its rows by
// hand first; see TENANCY.md, "Moves to enterprise").
//
// The next /mcp request from that company goes to the new database: the
// tenant module reads the registry on every request.

const USAGE =
  "Usage: npm run tenant:set-tier -- <dev|staging|step> (--email you@example.com | --org <company id>) --tier <shared|enterprise> [--database <name>]";

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

/** How many of the company's rows a database holds, across the business tables (as its owner, read only). */
async function rowsIn(binding: string, stage: Stage, orgId: string): Promise<number> {
  const db = databaseForBinding(binding);
  const client = new Client({ connectionString: ownerUrlOf(db, stage), application_name: "learn-mcp-step-18-set-tier", enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    const { rows } = await client.query<{ n: number }>(
      `SELECT ((SELECT count(*) FROM public.customers WHERE org_id = $1) + (SELECT count(*) FROM public.products WHERE org_id = $1)
             + (SELECT count(*) FROM public.orders WHERE org_id = $1)
             -- Step 10: a playbook set before the move would be left behind too.
             + (SELECT count(*) FROM public.company_playbooks WHERE org_id = $1))::int AS n`,
      [orgId],
    );
    return rows[0]!.n;
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

async function main(): Promise<void> {
  const [target, ...args] = process.argv.slice(2);
  if (!isTarget(target)) throw new AuthDbError(USAGE);
  // Staging shares the dev Neon branches; it has its own D1 (scripts/lib/auth-db.ts).
  const stage = neonStage(target);
  const tier = option(args, "--tier");
  if (tier !== "shared" && tier !== "enterprise") throw new AuthDbError(USAGE);

  // Which binding: the shared one, or a dedicated database (the first, unless --database names one).
  const dedicated = TENANT_DATABASES.filter((db) => db.binding !== "HYPERDRIVE");
  const name = option(args, "--database");
  const destination =
    tier === "shared"
      ? TENANT_DATABASES.find((db) => db.binding === "HYPERDRIVE")!
      : name
        ? dedicated.find((db) => db.name === name)
        : dedicated[0];
  if (!destination) throw new AuthDbError(`--database must name a dedicated database: ${dedicated.map((db) => db.name).join(", ")}.`);
  if (!BINDING.test(destination.binding)) throw new AuthDbError(`Unexpected binding name ${destination.binding}.`);

  const company = pickCompany(target, { org: option(args, "--org"), email: option(args, "--email") }, USAGE);
  if (!ID.test(company.orgId)) throw new AuthDbError(`Unexpected company ID ${company.orgId}.`);
  console.log(`"${company.name}" (${company.orgId}) is ${company.tier} tier (${company.database}) in the ${D1_LABEL[target]} registry.`);
  if (company.database === destination.binding) {
    console.log(`Nothing to do: it already uses ${destination.binding}.`);
    return;
  }

  // Never strand data: the company must have no rows where it lives now.
  const stranded = await rowsIn(company.database, stage, company.orgId);
  if (stranded > 0) {
    throw new AuthDbError(
      `${company.orgId} has ${stranded} row(s) in ${databaseForBinding(company.database).branch[stage]}. ` +
        "Move them to the new database first (this script doesn't copy data), then run it again.",
    );
  }

  if (tier === "shared") {
    runD1("DELETE FROM tenant WHERE org_id = ?", target, [company.orgId]);
  } else {
    runD1(
      "INSERT INTO tenant (org_id, tier, database_binding) VALUES (?, 'enterprise', ?) " +
        "ON CONFLICT (org_id) DO UPDATE SET tier = excluded.tier, database_binding = excluded.database_binding",
      target,
      [company.orgId, destination.binding],
    );
  }
  console.log(`Done: ${company.orgId} is now ${tier} tier, data in ${destination.name} (${destination.branch[stage]}, binding ${destination.binding}).`);
  console.log(`Its next request goes there. Seed it with: npm run db:seed -- ${target} --org ${company.orgId}`);
}

main().catch((error: unknown) => {
  const known = error instanceof AuthDbError || error instanceof TenantDatabaseError;
  console.error(known ? `set-tier stopped: ${(error as Error).message}` : error);
  process.exitCode = 1;
});
