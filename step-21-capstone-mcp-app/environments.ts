// Step 21: Mission Hours' two deployed environments, as plain data.
//
//   production  learn-mcp-step-21          Neon branch step-21      what the client connects to
//   staging     learn-mcp-step-21-staging  Neon branch step-21-dev  where every release is tried first
//
// Same code, same shape (step 18's pattern): each has its own D1 sign-in
// database, KV cache, Hyperdrive config and metrics dataset, so nothing a
// staging test does can touch production. Mission Hours has no enterprise
// tier, queues, Workflows or Durable Objects (NOTES.md says why), so there is
// one Hyperdrive config per environment and nothing else to name.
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

export type EnvironmentName = "production" | "staging";

/** One Hyperdrive config (verify-full, Neon's CA, caching off) and the Neon branch behind it. */
export type HyperdriveConfig = { name: string; id: string; project: string; branch: string };

export type Environment = {
  /** The Worker's name: its workers.dev host and the prefix of every resource below. */
  worker: string;
  /** The Worker's public origin. Better Auth issues tokens for <origin>/mcp. */
  origin: string;
  /** A custom domain, or undefined to serve only on workers.dev (RELEASE.md, "Adding a custom domain"). */
  customDomain: string | undefined;
  /** Which Neon branch the Worker and the Node scripts use for it: "step" (step-21) or "dev" (step-21-dev). */
  neonStage: "step" | "dev";
  d1: { name: string; id: string };
  kv: { name: string; id: string };
  hyperdrive: { shared: HyperdriveConfig };
  /** The Analytics Engine dataset (underscores, so SQL needs no quotes). */
  metricsDataset: string;
};

/** Your account's workers.dev subdomain (dashboard, Workers & Pages, right-hand side). */
export const WORKERS_DEV_SUBDOMAIN = "saadat-mcp";

/** The Neon project with the step-21 branches. (The enterprise project's step-21 branches are not used: no dedicated tier in v1.) */
const SHARED_PROJECT = "stockroom-shared-3";

/** This step's Neon branches: "step" is production's, "dev" is staging's and `npm run dev`'s. */
export const NEON_BRANCH = { step: "step-21", dev: "step-21-dev" } as const;

/** One environment's names and IDs. Exported for the tests (a custom domain moves the origin). */
export function defineEnvironment(
  worker: string,
  customDomain: string | undefined,
  neonStage: "step" | "dev",
  ids: { d1: string; kv: string; hyperdrive: string },
): Environment {
  return {
    worker,
    origin: customDomain ? `https://${customDomain}` : `https://${worker}.${WORKERS_DEV_SUBDOMAIN}.workers.dev`,
    customDomain,
    neonStage,
    d1: { name: `${worker}-auth`, id: ids.d1 },
    kv: { name: `${worker}-cache`, id: ids.kv },
    hyperdrive: { shared: { name: worker, id: ids.hyperdrive, project: SHARED_PROJECT, branch: NEON_BRANCH[neonStage] } },
    metricsDataset: `${worker.replaceAll("-", "_")}_tool_calls`,
  };
}

export const ENVIRONMENTS: Record<EnvironmentName, Environment> = {
  // What the client's staff connect to in Claude (and ChatGPT). Neon: step-21.
  production: defineEnvironment("learn-mcp-step-21", undefined, "step", {
    d1: "3014516b-5686-4aca-bc2b-bfb0ff70f352",
    kv: "57d726fa7d92478984b7df1c58dec332",
    hyperdrive: "01e678749281411194cb5303a7a74cc6",
  }),
  // Where CI deploys first and the smoke test and evals run. Neon: step-21-dev.
  staging: defineEnvironment("learn-mcp-step-21-staging", undefined, "dev", {
    d1: "5eb9bfea-0939-4b4f-a072-3c5125045669",
    kv: "349fa2b8483242e199907ffd568636bd",
    hyperdrive: "72a676ad850b45fcaced5a3ac9e7fe71",
  }),
};

/**
 * The environment a `cf` mode builds: `--mode staging` builds staging;
 * everything else (`cf build`, `cf deploy`, `cf dev` ("development") and
 * Vitest ("test")) builds production's shape.
 */
export function environmentFor(mode: string | undefined): EnvironmentName {
  return mode === "staging" ? "staging" : "production";
}
