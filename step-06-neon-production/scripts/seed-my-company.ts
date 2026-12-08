import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Client } from "pg";
import { describeTarget } from "./lib/migrations.ts";
import { SeedError, copyDemoCompany } from "./lib/seed.ts";

// npm run db:seed -- <dev|step> --email you@example.com
// npm run db:seed -- <dev|step> --org <company id>
//
// Copies the demo company's sample sales into your own company, so your
// signed-in account sees them in the tools. Each Neon branch is paired with
// the sign-in database that the server using it reads:
//   dev   step-06-dev (MIGRATE_URL_DEV)   with the LOCAL D1 used by npm run dev
//   step  step-06     (MIGRATE_URL_STEP)  with the DEPLOYED D1 (learn-mcp-step-06-auth)
// Sign in once first (through Claude, ChatGPT or the MCP Inspector): your
// personal company is created at your first sign-in.

const TARGETS = {
  dev: { variable: "MIGRATE_URL_DEV", d1Flag: "--local", d1Label: "local" },
  step: { variable: "MIGRATE_URL_STEP", d1Flag: "--remote", d1Label: "deployed" },
} as const;

const AUTH_DATABASE = "learn-mcp-step-06-auth";
const WRANGLER = "node_modules/wrangler/bin/wrangler.js";
// Strict on purpose: the email goes into a SQL string for wrangler (see below),
// so it may not contain quotes, spaces or anything else unusual.
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

const USAGE = "Usage: npm run db:seed -- <dev|step> --email you@example.com   (or --org <company id>)";

type Company = { orgId: string; name: string; role: string };

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

/** Ask the sign-in database (D1) which companies this email belongs to. */
function companiesOf(email: string, d1Flag: string): Company[] {
  if (!EMAIL.test(email)) throw new SeedError(`"${email}" doesn't look like an email address.`);
  if (!existsSync(WRANGLER)) throw new SeedError("Wrangler isn't installed here. Run npm install in the step folder first.");
  // wrangler d1 execute has no bound parameters, so the email is written into
  // the SQL. The EMAIL pattern above allows no quotes, so it can't break out.
  const sql =
    `SELECT o.id AS orgId, o.name AS name, m.role AS role FROM member m ` +
    `JOIN "user" u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId ` +
    `WHERE lower(u.email) = lower('${email}') ORDER BY m.createdAt`;
  // Run wrangler with this Node directly (no shell), so nothing in the
  // arguments is ever interpreted by a shell.
  const output = execFileSync(process.execPath, [WRANGLER, "d1", "execute", AUTH_DATABASE, d1Flag, "--json", "--command", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [result] = JSON.parse(output) as Array<{ results: Company[] }>;
  return result?.results ?? [];
}

async function main(): Promise<void> {
  const [targetName, ...args] = process.argv.slice(2);
  const target = TARGETS[targetName as keyof typeof TARGETS];
  if (!target) throw new SeedError(USAGE);

  const connectionString = process.env[target.variable];
  if (!connectionString) throw new SeedError(`${target.variable} is not set in .env.neon.`);

  let orgId = option(args, "--org");
  const email = option(args, "--email");
  if (!orgId) {
    if (!email) throw new SeedError(USAGE);
    const companies = companiesOf(email, target.d1Flag);
    if (companies.length === 0) {
      throw new SeedError(`No company found for ${email} in the ${target.d1Label} sign-in database. Sign in once to this step's server first.`);
    }
    if (companies.length > 1) {
      const list = companies.map((c) => `  ${c.orgId}  ${c.name} (${c.role})`).join("\n");
      throw new SeedError(`${email} belongs to more than one company. Run again with --org and one of these IDs:\n${list}`);
    }
    orgId = companies[0]!.orgId;
    console.log(`${email} belongs to "${companies[0]!.name}" (${orgId}).`);
  }

  console.log(`Copying the demo company's sales into ${orgId} on ${describeTarget(connectionString)} (${targetName})...`);
  const client = new Client({ connectionString, application_name: "learn-mcp-step-06-seed", enableChannelBinding: true });
  client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
  await client.connect();
  try {
    // All five tables or none: a failure halfway leaves the company empty.
    await client.query("BEGIN");
    const counts = await copyDemoCompany(client, orgId);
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
  if (error instanceof SeedError) console.error(`Seed stopped: ${error.message}`);
  else console.error(error);
  process.exitCode = 1;
});
