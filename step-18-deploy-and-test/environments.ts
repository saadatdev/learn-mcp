// Step 18: the two deployed environments of this server, as plain data.
//
// cloudflare.config.ts reads this file to build each mode's Worker
// (`--mode production` or `--mode staging`), and test/environments.test.ts
// reads it to prove that the two share NOTHING: no Worker, D1, KV namespace,
// Hyperdrive config, Neon branch, queue, Workflow or metrics dataset. A staging
// test can then never write to production's data or settings.
//
// No value here is a secret. A resource ID gives no access without your
// Cloudflare login, and the Neon branches are reached only through Hyperdrive
// (whose configs hold the mcp_connector password, never this file).
// Secrets are set per Worker with `cf deploy --secrets-file` (HANDOFF.md).

export type EnvironmentName = "production" | "staging";

/** One tenant database's Hyperdrive config (verify-full, Neon's CA, caching off) and the Neon branch behind it. */
export type HyperdriveConfig = { name: string; id: string; project: string; branch: string };

export type Environment = {
  /** The Worker's name: its workers.dev host and the prefix of every resource below. */
  worker: string;
  /**
   * The Worker's public origin. Better Auth issues tokens for <origin>/mcp, so
   * a token from one environment is refused by the other (another audience).
   */
  origin: string;
  /**
   * A custom domain for this environment, or undefined to serve only on
   * workers.dev. Setting it attaches the domain on the next `cf deploy` and
   * moves `origin` to it, which changes every token's audience: each client
   * must reconnect (RELEASE.md, "Adding a custom domain").
   */
  customDomain: string | undefined;
  /** Which Neon branches the Node scripts use for it: "step" (step-18) or "dev" (step-18-dev). */
  neonStage: "step" | "dev";
  d1: { name: string; id: string };
  kv: { name: string; id: string };
  hyperdrive: { shared: HyperdriveConfig; enterprise: HyperdriveConfig };
  queues: { orderImports: string; orderImportsDlq: string; events: string; eventsDlq: string };
  workflow: string;
  /** The Analytics Engine dataset (underscores, so SQL needs no quotes). */
  metricsDataset: string;
};

/** Your account's workers.dev subdomain (dashboard, Workers & Pages, right-hand side). */
export const WORKERS_DEV_SUBDOMAIN = "saadat-mcp";

/** The Neon projects: one shared database for every shared-tier company, one dedicated database. */
const SHARED_PROJECT = "stockroom-shared-3";
const ENTERPRISE_PROJECT = "stockroom-enterprise-2";

/** One environment's names and IDs. Exported for the tests (a custom domain moves the origin). */
export function defineEnvironment(
  worker: string,
  customDomain: string | undefined,
  neonStage: "step" | "dev",
  ids: { d1: string; kv: string; hyperdriveShared: string; hyperdriveEnterprise: string },
): Environment {
  const branch = neonStage === "step" ? "step-18" : "step-18-dev";
  return {
    worker,
    origin: customDomain ? `https://${customDomain}` : `https://${worker}.${WORKERS_DEV_SUBDOMAIN}.workers.dev`,
    customDomain,
    neonStage,
    d1: { name: `${worker}-auth`, id: ids.d1 },
    kv: { name: `${worker}-cache`, id: ids.kv },
    hyperdrive: {
      shared: { name: worker, id: ids.hyperdriveShared, project: SHARED_PROJECT, branch },
      enterprise: { name: `${worker}-enterprise`, id: ids.hyperdriveEnterprise, project: ENTERPRISE_PROJECT, branch },
    },
    // Every queue and the Workflow start with the Worker's name. The code builds
    // the same names from RESOURCE_PREFIX (src/environment.ts), so each Worker
    // consumes only its own queues.
    queues: {
      orderImports: `${worker}-order-imports`,
      orderImportsDlq: `${worker}-order-imports-dlq`,
      events: `${worker}-events`,
      eventsDlq: `${worker}-events-dlq`,
    },
    workflow: `${worker}-sales-report`,
    metricsDataset: `${worker.replaceAll("-", "_")}_tool_calls`,
  };
}

export const ENVIRONMENTS: Record<EnvironmentName, Environment> = {
  // What paying customers connect to. Neon: the step-18 branches.
  production: defineEnvironment("learn-mcp-step-18", undefined, "step", {
    d1: "4f543f5c-9cb2-4908-a9a8-7b913bf38be9",
    kv: "f2afd0b2304840d099c88c55eeac8c17",
    hyperdriveShared: "d056c05c622c42f7882e9831fab1980e",
    hyperdriveEnterprise: "d3e54e1681004b399e7718edb5b10b8d",
  }),
  // Every release goes here first. Neon: the step-18-dev branches (which
  // `npm run dev` also uses), never production's.
  staging: defineEnvironment("learn-mcp-step-18-staging", undefined, "dev", {
    d1: "a6a4ff8b-d9c5-4857-b152-465e70406ff2",
    kv: "257df89bd3ae4ff5af990f652b34e224",
    hyperdriveShared: "bc5a675bcbf143dcbb7f29d8c2ac51c9",
    hyperdriveEnterprise: "9ed5a3772da348a983548728f61c8b6c",
  }),
};

/**
 * The environment a `cf` mode builds. Only `--mode staging` builds staging.
 * Everything else builds production's shape: `cf build` and `cf deploy`
 * without --mode ("production"), `cf dev` ("development", with local
 * simulations and the dev branches, see scripts/dev.ts) and Vitest ("test",
 * all local). Production is never built from staging's IDs, or staging from
 * production's. A bare `cf deploy` would deploy production, so the npm scripts
 * always pass --mode, and `npm run deploy` means staging (package.json).
 */
export function environmentFor(mode: string | undefined): EnvironmentName {
  return mode === "staging" ? "staging" : "production";
}
