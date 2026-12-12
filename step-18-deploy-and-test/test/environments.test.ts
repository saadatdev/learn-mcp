import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ENVIRONMENTS, type Environment, WORKERS_DEV_SUBDOMAIN, defineEnvironment, environmentFor } from "../environments";
import pkg from "../package.json";
import { TENANT_DATABASES } from "../scripts/lib/tenant-databases";
import { resourceName, serverName, stage } from "../src/environment";
import { eventsDlq, eventsQueue, isEventsQueue } from "../src/events/messages";
import { importDlq, importQueue } from "../src/imports/messages";

// Step 18: production and staging are separate environments built from one
// cloudflare.config.ts (environments.ts holds every name and ID). These tests
// prove they share nothing a staging test could overwrite: no Worker, origin,
// D1, KV namespace, Hyperdrive config, Neon branch, queue, Workflow or metrics
// dataset. They also check that the scripts and npm commands point at the
// same IDs as the config, so they can't drift apart.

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
    "hyperdrive.enterprise.name": e.hyperdrive.enterprise.name,
    "hyperdrive.enterprise.id": e.hyperdrive.enterprise.id,
    "queues.orderImports": e.queues.orderImports,
    "queues.orderImportsDlq": e.queues.orderImportsDlq,
    "queues.events": e.queues.events,
    "queues.eventsDlq": e.queues.eventsDlq,
    workflow: e.workflow,
    metricsDataset: e.metricsDataset,
  };
}

describe("production and staging share nothing", () => {
  it("has no resource name or ID in common, anywhere", () => {
    const prod = Object.entries(identities(production));
    const stagingValues = new Set(Object.values(identities(staging)));
    // A list of the shared ones, so a failure names exactly what is shared.
    expect(prod.filter(([, value]) => stagingValues.has(value)).map(([label]) => label)).toEqual([]);
  });

  it("uses a different Neon branch for each tenant database (production step-18, staging step-18-dev)", () => {
    expect(production.hyperdrive.shared.branch).toBe("step-18");
    expect(production.hyperdrive.enterprise.branch).toBe("step-18");
    expect(staging.hyperdrive.shared.branch).toBe("step-18-dev");
    expect(staging.hyperdrive.enterprise.branch).toBe("step-18-dev");
    // Same projects, different branches: a branch is its own copy of the data and its own connector password.
    expect(staging.hyperdrive.shared.project).toBe(production.hyperdrive.shared.project);
    expect(staging.neonStage).toBe("dev");
    expect(production.neonStage).toBe("step");
  });

  it("names every resource after its own Worker, so no later step or other environment can share one", () => {
    for (const e of [production, staging]) {
      const named = [e.d1.name, e.kv.name, e.hyperdrive.shared.name, e.hyperdrive.enterprise.name, ...Object.values(e.queues), e.workflow];
      for (const name of named) expect(name.startsWith(e.worker)).toBe(true);
      expect(e.metricsDataset.startsWith(e.worker.replaceAll("-", "_"))).toBe(true);
      expect(e.worker).toMatch(/^learn-mcp-step-18(-staging)?$/);
    }
    // Staging's names are not a prefix trick on production's: production's prefix
    // matches staging's names, so exact names (not startsWith) must be used in code.
    expect(staging.queues.events.startsWith(production.worker)).toBe(true);
  });

  it("serves each environment on its own workers.dev origin, over https", () => {
    expect(production.origin).toBe(`https://learn-mcp-step-18.${WORKERS_DEV_SUBDOMAIN}.workers.dev`);
    expect(staging.origin).toBe(`https://learn-mcp-step-18-staging.${WORKERS_DEV_SUBDOMAIN}.workers.dev`);
    expect(production.customDomain).toBeUndefined();
    expect(staging.customDomain).toBeUndefined();
  });

  it("moves the origin (and so every token's audience) to a custom domain when one is set", () => {
    const ids = { d1: "d1", kv: "kv", hyperdriveShared: "hs", hyperdriveEnterprise: "he" };
    const withDomain = defineEnvironment("learn-mcp-step-18", "mcp.stockroom.example", "step", ids);
    expect(withDomain.origin).toBe("https://mcp.stockroom.example");
    expect(withDomain.customDomain).toBe("mcp.stockroom.example");
    // The resources stay the same: only where clients connect changes.
    expect(withDomain.queues).toEqual(production.queues);
    expect(defineEnvironment("learn-mcp-step-18", undefined, "step", ids).origin).toBe(production.origin);
  });
});

describe("which environment a cf mode builds", () => {
  it("builds staging only for --mode staging, and production's shape for everything else", () => {
    expect(environmentFor("staging")).toBe("staging");
    for (const mode of ["production", "development", "test", undefined, "Staging", "staging ", "prod"]) {
      expect(environmentFor(mode)).toBe("production");
    }
  });
});

describe("the scripts and npm commands use the config's IDs", () => {
  it("migrates each environment's own D1", () => {
    expect(pkg.scripts["auth:migrate:production"]).toContain(production.d1.id);
    expect(pkg.scripts["auth:migrate:staging"]).toContain(staging.d1.id);
    expect(pkg.scripts["auth:migrate:staging"]).not.toContain(production.d1.id);
    // Local is production's shape, simulated: never a remote database.
    expect(pkg.scripts["auth:migrate:local"]).toContain("--local");
  });

  it("builds and deploys each environment with an explicit --mode, and a bare deploy means staging", () => {
    expect(pkg.scripts["build:staging"]).toContain("cf build --mode staging");
    expect(pkg.scripts["build:production"]).toContain("cf build --mode production");
    expect(pkg.scripts["deploy:staging"]).toBe("npm run build:staging && cf deploy --prebuilt");
    expect(pkg.scripts["deploy:production"]).toBe("npm run build:production && cf deploy --prebuilt");
    expect(pkg.scripts.deploy).toBe("npm run deploy:staging");
  });

  it("creates each environment's Hyperdrive configs on its own branches", () => {
    for (const db of TENANT_DATABASES) {
      const key = db.binding === "HYPERDRIVE" ? "shared" : "enterprise";
      expect(db.hyperdriveName.step).toBe(production.hyperdrive[key].name);
      expect(db.hyperdriveName.dev).toBe(staging.hyperdrive[key].name);
      expect(db.branch.step).toBe(production.hyperdrive[key].branch);
      expect(db.branch.dev).toBe(staging.hyperdrive[key].branch);
    }
  });
});

describe("the Worker under test knows its environment", () => {
  it("is production-shaped in Vitest (mode test), with names from RESOURCE_PREFIX", () => {
    expect(env.STAGE).toBe("production");
    expect(stage()).toBe("production");
    expect(env.RESOURCE_PREFIX).toBe(production.worker);
    expect(serverName()).toBe("learn-mcp-step-18");
    expect(resourceName("x")).toBe("learn-mcp-step-18-x");
  });

  it("builds exactly the queue names cloudflare.config.ts declares for it", () => {
    expect(importQueue()).toBe(production.queues.orderImports);
    expect(importDlq()).toBe(production.queues.orderImportsDlq);
    expect(eventsQueue()).toBe(production.queues.events);
    expect(eventsDlq()).toBe(production.queues.eventsDlq);
  });

  it("recognises only its own events queues: not staging's, not an earlier step's", () => {
    expect(isEventsQueue(production.queues.events)).toBe(true);
    expect(isEventsQueue(production.queues.eventsDlq)).toBe(true);
    expect(isEventsQueue(staging.queues.events)).toBe(false);
    expect(isEventsQueue(staging.queues.eventsDlq)).toBe(false);
    expect(isEventsQueue("learn-mcp-step-17-events")).toBe(false);
    expect(isEventsQueue("events")).toBe(false);
  });
});
