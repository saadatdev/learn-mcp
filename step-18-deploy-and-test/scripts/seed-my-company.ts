import { Client } from "pg";
import { AuthDbError, D1_LABEL, isTarget, neonStage, pickCompany } from "./lib/auth-db.ts";
import { describeTarget } from "./lib/migrations.ts";
import { SeedError, copyDemoCompany } from "./lib/seed.ts";
import { TenantDatabaseError, databaseForBinding, ownerUrlOf } from "./lib/tenant-databases.ts";

// npm run db:seed -- <dev|staging|step> --email you@example.com
// npm run db:seed -- <dev|staging|step> --org <company id>
//
// Copies the demo company's sample sales into your own company, so your
// signed-in account sees them in the tools. The company's data goes to the
// database the tenant registry names for it: the shared database (step-18 or
// step-18-dev) for a shared-tier company, or its dedicated database
// (step-18 or step-18-dev of the stockroom-enterprise-2 project) for an enterprise one. So register a company's
// tier (npm run tenant:set-tier) BEFORE seeding it.
//   dev      the dev branches, with the LOCAL D1 used by npm run dev
//   staging  the dev branches, with the STAGING D1 (learn-mcp-step-18-staging-auth)
//   step     the step branches, with the PRODUCTION D1 (learn-mcp-step-18-auth)
// Sign in once first (through Claude, ChatGPT or the MCP Inspector): your
// personal company is created at your first sign-in.

const USAGE = "Usage: npm run db:seed -- <dev|staging|step> --email you@example.com   (or --org <company id>)";

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

async function main(): Promise<void> {
  const [target, ...args] = process.argv.slice(2);
  if (!isTarget(target)) throw new SeedError(USAGE);
  // Staging shares the dev Neon branches; it has its own D1 (scripts/lib/auth-db.ts).
  const stage = neonStage(target);

  const company = pickCompany(target, { org: option(args, "--org"), email: option(args, "--email") }, USAGE);
  const db = databaseForBinding(company.database);
  const connectionString = ownerUrlOf(db, stage);
  console.log(`"${company.name}" (${company.orgId}) is ${company.tier} tier in the ${D1_LABEL[target]} registry: its data lives in ${db.name} (${db.branch[stage]}).`);

  console.log(`Copying the demo company's sales into ${company.orgId} on ${describeTarget(connectionString)}...`);
  const client = new Client({ connectionString, application_name: "learn-mcp-step-18-seed", enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    // All five tables or none: a failure halfway leaves the company empty.
    await client.query("BEGIN");
    const counts = await copyDemoCompany(client, company.orgId);
    await client.query("COMMIT");
    console.table(counts);
    console.log("Done. Your signed-in account now sees this data in the tools.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  if (error instanceof SeedError || error instanceof AuthDbError || error instanceof TenantDatabaseError) console.error(`Seed stopped: ${error.message}`);
  else console.error(error);
  process.exitCode = 1;
});
