import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ENVIRONMENTS, type Environment, NEON_BRANCH, WORKERS_DEV_SUBDOMAIN, defineEnvironment, environmentFor } from "../environments";
import pkg from "../package.json";
import { TENANT_DATABASES } from "../scripts/lib/tenant-databases";
import { resourceName, serverName, stage } from "../src/environment";

// Mission Hours runs in two environments that share nothing:
//   production  learn-mcp-step-21          Neon step-21
//   staging     learn-mcp-step-21-staging  Neon step-21-dev
// These tests prove each has its own names and IDs (none of step 20's or
// earlier, none of the other environment's), that `--mode staging` builds
// staging and everything else production, and that the scripts and npm
// commands point at the same IDs as the config.

const { production, staging } = ENVIRONMENTS;

/** Every resource identity an environment owns, labelled, as plain strings. */
function identities(e: Environment): Record<string, string> {
  return {
    worker: e.worker,
    origin: e.origin,
    "d1.name": e.d1.name,
    "d1.id": e.d1.id,
    "kv.name": e.kv.name,
    "kv.id": e.kv.id,
    "hyperdrive.shared.name": e.hyperdrive.shared.name,
    "hyperdrive.shared.id": e.hyperdrive.shared.id,
    metricsDataset: e.metricsDataset,
  };
}

describe("two environments that share nothing", () => {
  it("has exactly production and staging", () => {
    expect(Object.keys(ENVIRONMENTS).sort()).toEqual(["production", "staging"]);
  });

  it("no name or ID is used by both", () => {
    const prod = Object.values(identities(production));
    const shared = Object.entries(identities(staging)).filter(([, value]) => prod.includes(value));
    expect(shared.map(([label]) => label)).toEqual([]);
  });

  it("reuses nothing from an earlier step", () => {
    for (const e of [production, staging]) {
      const earlier = Object.entries(identities(e)).filter(([, value]) => /step[-_](0\d|1\d|20)\b/.test(value));
      expect(earlier.map(([label]) => label), e.worker).toEqual([]);
    }
  });

  it("uses the step-21 branches of stockroom-shared-3: production step-21, staging step-21-dev", () => {
    expect(production.hyperdrive.shared).toMatchObject({ project: "stockroom-shared-3", branch: "step-21" });
    expect(staging.hyperdrive.shared).toMatchObject({ project: "stockroom-shared-3", branch: "step-21-dev" });
    expect(production.neonStage).toBe("step");
    expect(staging.neonStage).toBe("dev");
    expect(NEON_BRANCH).toEqual({ step: "step-21", dev: "step-21-dev" });
  });

  it("binds only what the design needs: one D1, one KV, one Hyperdrive (no queues, Durable Objects, Workflows or AI)", () => {
    for (const e of [production, staging]) {
      expect(Object.keys(e.hyperdrive)).toEqual(["shared"]);
      expect(e).not.toHaveProperty("queues");
      expect(e).not.toHaveProperty("workflow");
    }
  });

  it("names every resource after its own Worker", () => {
    for (const e of [production, staging]) {
      for (const name of [e.d1.name, e.kv.name, e.hyperdrive.shared.name]) expect(name.startsWith(e.worker), name).toBe(true);
      expect(e.metricsDataset.startsWith(e.worker.replaceAll("-", "_"))).toBe(true);
    }
    expect(production.worker).toBe("learn-mcp-step-21");
    expect(staging.worker).toBe("learn-mcp-step-21-staging");
  });

  it("serves each on its own workers.dev origin, over https", () => {
    expect(production.origin).toBe(`https://learn-mcp-step-21.${WORKERS_DEV_SUBDOMAIN}.workers.dev`);
    expect(staging.origin).toBe(`https://learn-mcp-step-21-staging.${WORKERS_DEV_SUBDOMAIN}.workers.dev`);
    expect(production.customDomain).toBeUndefined();
  });

  it("moves the origin (and so every token's audience) to a custom domain when one is set", () => {
    const ids = { d1: "d1", kv: "kv", hyperdrive: "hd" };
    const withDomain = defineEnvironment("learn-mcp-step-21", "mcp.missionhours.example", "step", ids);
    expect(withDomain.origin).toBe("https://mcp.missionhours.example");
    expect(withDomain.customDomain).toBe("mcp.missionhours.example");
    expect(defineEnvironment("learn-mcp-step-21", undefined, "step", ids).origin).toBe(production.origin);
  });
});

describe("which environment a cf mode builds", () => {
  it("builds staging only for --mode staging, and production for everything else", () => {
    expect(environmentFor("staging")).toBe("staging");
    for (const mode of ["production", "development", "test", undefined, "Staging", "staging ", "prod"]) {
      expect(environmentFor(mode), String(mode)).toBe("production");
    }
  });
});

describe("the scripts and npm commands use the config's IDs", () => {
  it("migrates each environment's own D1, and the local one with --local", () => {
    expect(pkg.scripts["auth:migrate:production"]).toContain(production.d1.id);
    expect(pkg.scripts["auth:migrate:production"]).not.toContain("--local");
    expect(pkg.scripts["auth:migrate:staging"]).toContain(staging.d1.id);
    expect(pkg.scripts["auth:migrate:staging"]).not.toContain("--local");
    expect(pkg.scripts["auth:migrate:local"]).toContain(production.d1.id);
    expect(pkg.scripts["auth:migrate:local"]).toContain("--local");
  });

  it("deploys staging by default; production is its own command", () => {
    expect(pkg.scripts["build:staging"]).toContain("--mode staging");
    expect(pkg.scripts["build:production"]).toContain("--mode production");
    expect(pkg.scripts.deploy).toBe("npm run deploy:staging");
    expect(pkg.scripts["deploy:production"]).toContain("build:production");
  });

  it("the scripts' tenant database uses each environment's Hyperdrive config and branch", () => {
    expect(TENANT_DATABASES).toHaveLength(1);
    const [db] = TENANT_DATABASES;
    expect(db!.hyperdriveName).toEqual({ step: production.hyperdrive.shared.name, dev: staging.hyperdrive.shared.name });
    expect(db!.branch).toEqual({ step: "step-21", dev: "step-21-dev" });
  });
});

describe("the Worker under test knows its environment", () => {
  it("is production-shaped in Vitest (mode test), with names from RESOURCE_PREFIX", () => {
    expect(env.STAGE).toBe("production");
    expect(stage()).toBe("production");
    expect(env.RESOURCE_PREFIX).toBe(production.worker);
    expect(serverName()).toBe("learn-mcp-step-21");
    expect(resourceName("x")).toBe("learn-mcp-step-21-x");
  });
});
