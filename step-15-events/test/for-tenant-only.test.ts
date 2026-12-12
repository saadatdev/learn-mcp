/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

// Every database call from the Worker goes through forTenant() in
// src/db/client.ts, which sets the company for the transaction. A tool that
// opened its own connection would run with no company set: row-level security
// would then show it nothing (the data matrix notices), and if it set the
// company itself it could set the wrong one. So only src/db/client.ts may
// import the driver or make a client, and only the tenant router
// (src/db/router.ts) may read a Hyperdrive binding, so the choice of database
// (the shared one or a company's own) is made in exactly one place.

// Every source file, as text (Vite reads them when the tests are built).
const SOURCES = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

const DB_MODULE = "../src/db/client.ts";
const ROUTER = "../src/db/router.ts";
const CACHE = "../src/tenant/cache.ts";
const EMBED = "../src/search/embed.ts";
const USER_STATE = "../src/state/user-state-client.ts";
const IMPORT_PRODUCER = "../src/imports/start.ts";
const REPORT_RUNS = "../src/reports/runs.ts";
const EVENT_HUB = "../src/events/hub.ts";
const OUTBOX = "../src/events/outbox.ts";

const RULES: Array<[what: string, pattern: RegExp, allowedIn: string]> = [
  ["imports the pg driver", /from\s+["']pg["']|require\(["']pg["']\)/, DB_MODULE],
  // A read of any Hyperdrive binding (env.HYPERDRIVE, env.HYPERDRIVE_ENTERPRISE),
  // or any computed env[...] lookup that could reach one. The binding's NAME as
  // data (the tenant registry's "HYPERDRIVE") is not a read.
  ["reads a Hyperdrive binding", /\benv\s*\.\s*HYPERDRIVE\w*|\benv\s*\[/, ROUTER],
  ["makes its own database client", /\bnewClient\s*\(|new\s+Client\s*\(/, DB_MODULE],
  // Step 7: the per-company KV cache. Only the cache module touches it, and it
  // builds every key with tenantKey(), so no other code can pick a key.
  ["touches the KV cache", /\benv\s*\.\s*CACHE\b/, CACHE],
  // Step 8: Workers AI. Only embed() calls it, so every vector is checked for
  // 1,024 numbers and records which model made it.
  ["calls Workers AI", /\benv\s*\.\s*AI\b/, EMBED],
  // Step 11: the UserState Durable Objects (exports.UserState from step 13, the
  // USER_STATE binding before). Only userState() reaches them,
  // and it names every object with tenantObjectName() from the verified tenant,
  // so no tool can choose (or be told by the model) which object to use.
  ["reaches a Durable Object binding", /\benv\s*\.\s*USER_STATE\b|\bexports\s*\.\s*UserState\b|\b(?:getByName|idFromName|idFromString|newUniqueId)\s*\(/, USER_STATE],
  // Step 12: the order-imports queue. Only the producer sends to it, and it wraps
  // every message in the tenant envelope (envelopeFor) of the verified request.
  ["sends to the order-imports queue", /\benv\s*\.\s*ORDER_IMPORTS\b|\.sendBatch\s*\(/, IMPORT_PRODUCER],
  // Step 13: the sales-report Workflow. Only runs.ts starts, reads, signals or stops a
  // run, and it reaches an instance only through a report row findReport() returned
  // for the caller's company, so no tool can act on a run ID it was merely given.
  ["reaches the sales-report Workflow", /\benv\s*\.\s*SALES_REPORTS\b|\.sendEvent\s*\(|\.terminate\s*\(/, REPORT_RUNS],
  // Step 15: the events queue. Only the company's EventHub relay sends to it, and
  // only for that company's own subscriptions, with the subscriber's envelope.
  ["sends to the events queue", /\benv\s*\.\s*EVENTS\b/, EVENT_HUB],
  // Step 15: the outbox. Only outbox.ts writes an event, through insertEvent(),
  // which takes the company's advisory lock first so seq order is safe to poll.
  ["writes to the events outbox", /\bINSERT\s+INTO\s+(?:public\.)?events\b/i, OUTBOX],
];

describe("only forTenant() talks to the database", () => {
  it("found the source files", () => {
    expect(Object.keys(SOURCES)).toContain(DB_MODULE);
    expect(Object.keys(SOURCES)).toContain(ROUTER);
    expect(Object.keys(SOURCES).length).toBeGreaterThan(10);
  });

  it("only src/db/client.ts imports pg or makes a client, only the router reads a Hyperdrive binding, only the cache module touches KV", () => {
    const offences = Object.entries(SOURCES).flatMap(([file, text]) =>
      RULES.filter(([, pattern, allowedIn]) => file !== allowedIn && pattern.test(text)).map(([what]) => `${file.slice(3)} ${what}`),
    );
    expect(offences).toEqual([]);
  });

  it("the step 15 rules are live: each one matches the one file it allows", () => {
    for (const [what, pattern, allowedIn] of RULES.filter(([, , allowed]) => allowed === EVENT_HUB || allowed === OUTBOX)) {
      expect(pattern.test(SOURCES[allowedIn] ?? ""), `${allowedIn} ${what}`).toBe(true);
    }
  });

  it("every tool that imports from src/db/client.ts takes only forTenant (and its types)", () => {
    const imports = Object.entries(SOURCES)
      .filter(([file]) => ["../src/tools/", "../src/sales/", "../src/company/"].some((dir) => file.startsWith(dir)))
      .flatMap(([file, text]) =>
        [...text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']\.\.\/db\/client["']/g)].map(([, names]) => [file, names!] as const),
      );
    const allowed = new Set(["forTenant", "type TenantQuery", "type CatalogQuery", "TenantQuery", "CatalogQuery", "type TenantRoute", "TenantRoute"]);
    const other = imports.flatMap(([file, names]) =>
      names
        .split(",")
        .map((n) => n.trim())
        .filter((n) => n && !allowed.has(n))
        .map((n) => `${file.slice(3)} imports ${n}`),
    );
    expect(imports.length).toBeGreaterThan(0);
    expect(other).toEqual([]);
  });
});
