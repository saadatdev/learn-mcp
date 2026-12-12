// Step 20: the ONE deployed environment of this server, as plain data.
//
// Step 18 ran two environments (staging and production) from one config. Step
// 19 keeps only production, learn-mcp-step-20 on workers.dev: the dashboard
// step needs a live server to try in Claude and ChatGPT, not a release
// pipeline, and one Worker keeps the free-plan resources in check. The
// environment machinery stays (a second environment is one more entry here),
// so step 18's lessons still apply.
//
// cloudflare.config.ts reads this file to build the Worker, and
// test/environments.test.ts reads it to prove the names and IDs are this
// step's own, and that the scripts and npm commands use the same ones.
//
// No value here is a secret. A resource ID gives no access without your
// Cloudflare login, and the Neon branches are reached only through Hyperdrive
// (whose configs hold the mcp_connector password, never this file).
// Secrets are set on the Worker with `cf deploy --secrets-file` or
// `cf workers secrets update`, run by you in your own terminal.

export type EnvironmentName = "production";

/** One tenant database's Hyperdrive config (verify-full, Neon's CA, caching off) and the Neon branch behind it. */
export type HyperdriveConfig = { name: string; id: string; project: string; branch: string };

export type Environment = {
  /** The Worker's name: its workers.dev host and the prefix of every resource below. */
  worker: string;
  /** The Worker's public origin. Better Auth issues tokens for <origin>/mcp. */
  origin: string;
  /**
   * A custom domain, or undefined to serve only on workers.dev. Setting it
   * attaches the domain on the next `cf deploy` and moves `origin` to it,
   * which changes every token's audience: each client must reconnect.
   */
  customDomain: string | undefined;
  /** Which Neon branches the Node scripts use for it: "step" (step-20). `npm run dev` uses "dev" (step-20-dev). */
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
const ENTERPRISE_PROJECT = "stockroom-enterprise-3";

/** This step's Neon branches: "step" is what the deployed Worker uses, "dev" what `npm run dev` uses. */
export const NEON_BRANCH = { step: "step-20", dev: "step-20-dev" } as const;

/** One environment's names and IDs. Exported for the tests (a custom domain moves the origin). */
export function defineEnvironment(
  worker: string,
  customDomain: string | undefined,
  neonStage: "step" | "dev",
  ids: { d1: string; kv: string; hyperdriveShared: string; hyperdriveEnterprise: string },
): Environment {
  const branch = NEON_BRANCH[neonStage];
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
    // the same names from RESOURCE_PREFIX (src/environment.ts), so the Worker
    // consumes only its own queues, never an earlier step's.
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
  // What Claude, ChatGPT and paying customers connect to. Neon: the step-20 branches.
  production: defineEnvironment("learn-mcp-step-20", undefined, "step", {
    d1: "1d58329b-5416-412e-960f-cd0fa5469569",
    kv: "30f87aadd0034b98822f30a0622449a9",
    hyperdriveShared: "75abb777e6794df99992fdd0b7257c0f",
    hyperdriveEnterprise: "4161c72cbb7a44c496ce65ed156f2684",
  }),
};

/**
 * The environment a `cf` mode builds. Step 20 has only production, so
 * `cf build`, `cf deploy`, `cf dev` ("development", with local simulations and
 * the dev branches, see scripts/dev.ts) and Vitest ("test") all build it.
 * `--mode staging` is refused rather than quietly deploying production under a
 * staging label: step 20 has no staging resources.
 */
export function environmentFor(mode: string | undefined): EnvironmentName {
  if (mode === "staging") {
    throw new Error("Step 20 has one environment (production, learn-mcp-step-20): there is no staging mode. Drop --mode staging.");
  }
  return "production";
}
