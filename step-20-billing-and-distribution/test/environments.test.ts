import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ENVIRONMENTS, type Environment, WORKERS_DEV_SUBDOMAIN, defineEnvironment, environmentFor } from "../environments";
import pkg from "../package.json";
import { TENANT_DATABASES } from "../scripts/lib/tenant-databases";
import { resourceName, serverName, stage } from "../src/environment";
import { eventsDlq, eventsQueue, isEventsQueue } from "../src/events/messages";
import { importDlq, importQueue } from "../src/imports/messages";

// Step 18 proved its two environments (production and staging) shared
// nothing. Step 20 keeps ONE environment, production (learn-mcp-step-20):
// these tests prove its names and IDs are this step's own (none of step 18's
// or step 19's),
// that `--mode staging` is refused instead of quietly building production,
// and that the scripts and npm commands point at the same IDs as the config.

const { production } = ENVIRONMENTS;

/** Every resource identity the environment owns, labelled, as plain strings. */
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

/** Step 18's and step 19's resource IDs (their environments.ts), which step 20 must never reuse. */
const EARLIER_IDS = [
  // step 19
  "2774014a-616e-47ed-99a9-4620f9ac9002",
  "149aae43810e4a75972d04d0821dfc24",
  "a55f85e4c99d4326882feb94a607b582",
  "7820b51ff08b4ec590bc7dd72be86e31",
  // step 18
  "4f543f5c-9cb2-4908-a9a8-7b913bf38be9",
  "f2afd0b2304840d099c88c55eeac8c17",
  "d056c05c622c42f7882e9831fab1980e",
  "d3e54e1681004b399e7718edb5b10b8d",
  "a6a4ff8b-d9c5-4857-b152-465e70406ff2",
  "257df89bd3ae4ff5af990f652b34e224",
  "bc5a675bcbf143dcbb7f29d8c2ac51c9",
  "9ed5a3772da348a983548728f61c8b6c",
];

describe("step 20's one environment", () => {
  it("has exactly one environment, production", () => {
    expect(Object.keys(ENVIRONMENTS)).toEqual(["production"]);
  });

  it("reuses no resource name or ID from step 18 or step 19", () => {
    const shared = Object.entries(identities(production)).filter(
      ([, value]) => EARLIER_IDS.includes(value) || /step[-_]1[89]/.test(value),
    );
    expect(shared.map(([label]) => label)).toEqual([]);
  });

  it("uses the step-20 Neon branches of stockroom-shared-3 and stockroom-enterprise-3", () => {
    expect(production.hyperdrive.shared.branch).toBe("step-20");
    expect(production.hyperdrive.enterprise.branch).toBe("step-20");
    expect(production.hyperdrive.shared.project).toBe("stockroom-shared-3");
    expect(production.hyperdrive.enterprise.project).toBe("stockroom-enterprise-3");
    expect(production.neonStage).toBe("step");
  });

  it("names every resource after its own Worker, so no other step can share one", () => {
    const e = production;
    const named = [e.d1.name, e.kv.name, e.hyperdrive.shared.name, e.hyperdrive.enterprise.name, ...Object.values(e.queues), e.workflow];
    for (const name of named) expect(name.startsWith(e.worker)).toBe(true);
    expect(e.metricsDataset.startsWith(e.worker.replaceAll("-", "_"))).toBe(true);
    expect(e.worker).toBe("learn-mcp-step-20");
  });

  it("serves on its own workers.dev origin, over https", () => {
    expect(production.origin).toBe(`https://learn-mcp-step-20.${WORKERS_DEV_SUBDOMAIN}.workers.dev`);
    expect(production.customDomain).toBeUndefined();
  });

  it("moves the origin (and so every token's audience) to a custom domain when one is set", () => {
    const ids = { d1: "d1", kv: "kv", hyperdriveShared: "hs", hyperdriveEnterprise: "he" };
    const withDomain = defineEnvironment("learn-mcp-step-20", "mcp.stockroom.example", "step", ids);
    expect(withDomain.origin).toBe("https://mcp.stockroom.example");
    expect(withDomain.customDomain).toBe("mcp.stockroom.example");
    // The resources stay the same: only where clients connect changes.
    expect(withDomain.queues).toEqual(production.queues);
    expect(defineEnvironment("learn-mcp-step-20", undefined, "step", ids).origin).toBe(production.origin);
  });
});

describe("which environment a cf mode builds", () => {
  it("builds production for every mode, and refuses --mode staging", () => {
    for (const mode of ["production", "development", "test", undefined, "Staging", "staging ", "prod"]) {
      expect(environmentFor(mode)).toBe("production");
    }
    expect(() => environmentFor("staging")).toThrow(/one environment/);
  });
});

describe("the scripts and npm commands use the config's IDs", () => {
  it("migrates this step's own D1, locally and remotely", () => {
    expect(pkg.scripts["auth:migrate:remote"]).toContain(production.d1.id);
    expect(pkg.scripts["auth:migrate:remote"]).not.toContain("--local");
    expect(pkg.scripts["auth:migrate:local"]).toContain(production.d1.id);
    expect(pkg.scripts["auth:migrate:local"]).toContain("--local");
  });

  it("builds and deploys production, with no staging scripts left", () => {
    expect(pkg.scripts["build:production"]).toBe("npm run build && cf build");
    expect(pkg.scripts.deploy).toBe("npm run build:production && cf deploy --prebuilt");
    expect(Object.keys(pkg.scripts).filter((name) => name.includes("staging"))).toEqual([]);
    expect(Object.values(pkg.scripts).filter((command) => command.includes("--mode staging"))).toEqual([]);
  });

  it("creates the Hyperdrive configs on the step-20 branches, and npm run dev uses step-20-dev", () => {
    for (const db of TENANT_DATABASES) {
      const key = db.binding === "HYPERDRIVE" ? "shared" : "enterprise";
      expect(db.hyperdriveName).toBe(production.hyperdrive[key].name);
      expect(db.branch.step).toBe(production.hyperdrive[key].branch);
      expect(db.branch.dev).toBe("step-20-dev");
    }
  });
});

describe("the Worker under test knows its environment", () => {
  it("is production-shaped in Vitest (mode test), with names from RESOURCE_PREFIX", () => {
    expect(env.STAGE).toBe("production");
    expect(stage()).toBe("production");
    expect(env.RESOURCE_PREFIX).toBe(production.worker);
    expect(serverName()).toBe("learn-mcp-step-20");
    expect(resourceName("x")).toBe("learn-mcp-step-20-x");
  });

  it("builds exactly the queue names cloudflare.config.ts declares for it", () => {
    expect(importQueue()).toBe(production.queues.orderImports);
    expect(importDlq()).toBe(production.queues.orderImportsDlq);
    expect(eventsQueue()).toBe(production.queues.events);
    expect(eventsDlq()).toBe(production.queues.eventsDlq);
  });

  it("recognises only its own events queues: not step 18's or 19's, not a staging one", () => {
    expect(isEventsQueue(production.queues.events)).toBe(true);
    expect(isEventsQueue(production.queues.eventsDlq)).toBe(true);
    expect(isEventsQueue("learn-mcp-step-18-events")).toBe(false);
    expect(isEventsQueue("learn-mcp-step-19-events")).toBe(false);
    expect(isEventsQueue("learn-mcp-step-18-staging-events")).toBe(false);
    expect(isEventsQueue("learn-mcp-step-20-staging-events")).toBe(false);
    expect(isEventsQueue("events")).toBe(false);
  });
});
