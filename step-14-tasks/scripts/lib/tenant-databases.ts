// Every tenant database this server routes to, for the Node scripts
// (migrations, connector passwords, Hyperdrive, dev, activity, seeding).
// The Worker has its own list of bindings in src/db/router.ts; the two must
// name the same bindings (test/router.test.ts checks).
//
// Each database exists twice: "dev" (what `npm run dev` uses) and "step" (what
// the deployed Worker uses). The connection strings and passwords are only
// ever read from .env.neon by variable NAME; this file holds no secrets.
//
// To add a dedicated (enterprise) customer: create its Neon project or branch,
// add its variables to .env.neon, add an entry here and a binding in
// cloudflare.config.ts and src/db/router.ts, run `npm run db:migrate:all`, then
// `npm run db:connector`, `npm run hyperdrive:create`, and finally
// `npm run tenant:set-tier` for the company.

export type Stage = "dev" | "step";

export type TenantDatabase = {
  /** Short name used on the command line: --database <name>. */
  name: string;
  /** The Hyperdrive binding in cloudflare.config.ts, as stored in the tenant registry. */
  binding: string;
  /** The Hyperdrive config's name in Cloudflare. */
  hyperdriveName: string;
  /** Neon branch names, for messages. */
  branch: Record<Stage, string>;
  /** .env.neon variable holding the OWNER's direct connection string. */
  ownerUrl: Record<Stage, string>;
  /** .env.neon variable holding the connector role's password. */
  connectorPassword: Record<Stage, string>;
};

export const TENANT_DATABASES: TenantDatabase[] = [
  {
    name: "shared",
    binding: "HYPERDRIVE",
    hyperdriveName: "learn-mcp-step-14",
    branch: { dev: "step-14-dev", step: "step-14" },
    ownerUrl: { dev: "MIGRATE_URL_DEV", step: "MIGRATE_URL_STEP" },
    connectorPassword: { dev: "CONNECTOR_PASSWORD_DEV", step: "CONNECTOR_PASSWORD_STEP" },
  },
  {
    name: "enterprise",
    binding: "HYPERDRIVE_ENTERPRISE",
    hyperdriveName: "learn-mcp-step-14-enterprise",
    branch: { dev: "step-14-dev", step: "step-14" },
    ownerUrl: { dev: "MIGRATE_URL_ENTERPRISE_DEV", step: "MIGRATE_URL_ENTERPRISE" },
    connectorPassword: { dev: "CONNECTOR_PASSWORD_ENTERPRISE_DEV", step: "CONNECTOR_PASSWORD_ENTERPRISE" },
  },
];

export class TenantDatabaseError extends Error {}

export function isStage(value: string | undefined): value is Stage {
  return value === "dev" || value === "step";
}

/** The databases a command should touch: all of them, or the one named with --database. */
export function selectDatabases(args: string[]): TenantDatabase[] {
  const at = args.indexOf("--database");
  if (at === -1) return TENANT_DATABASES;
  const name = args[at + 1];
  const found = TENANT_DATABASES.find((db) => db.name === name);
  if (!found) {
    throw new TenantDatabaseError(`--database must be one of: ${TENANT_DATABASES.map((db) => db.name).join(", ")}.`);
  }
  return [found];
}

/** The database a registry binding name points at. */
export function databaseForBinding(binding: string): TenantDatabase {
  const found = TENANT_DATABASES.find((db) => db.binding === binding);
  if (!found) throw new TenantDatabaseError(`No tenant database uses the binding ${binding}.`);
  return found;
}

/** The owner's connection string for one database and stage, from .env.neon. */
export function ownerUrlOf(db: TenantDatabase, stage: Stage): string {
  const variable = db.ownerUrl[stage];
  const url = process.env[variable];
  if (!url) {
    throw new TenantDatabaseError(
      `${variable} is not set in .env.neon (the ${db.branch[stage]} branch's DIRECT connection string). See .env.neon.example.`,
    );
  }
  if (new URL(url).hostname.includes("-pooler.")) {
    throw new TenantDatabaseError(`${variable} is a pooled connection string. Use the direct one (connection pooling off).`);
  }
  return url;
}
