/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

// Every database call from the Worker goes through forTenant() in
// src/db/client.ts, which sets the company for the transaction. A tool that
// opened its own connection would run with no company set: row-level security
// would then show it nothing (the data matrix notices), and if it set the
// company itself it could set the wrong one. So only src/db/client.ts may
// import the driver, read the Hyperdrive binding or make a client.

// Every source file, as text (Vite reads them when the tests are built).
const SOURCES = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

const DB_MODULE = "../src/db/client.ts";

const RULES: Array<[what: string, pattern: RegExp]> = [
  ["imports the pg driver", /from\s+["']pg["']|require\(["']pg["']\)/],
  ["reads the Hyperdrive binding", /\bHYPERDRIVE\b/],
  ["makes its own database client", /\bnewClient\s*\(|new\s+Client\s*\(/],
];

describe("only forTenant() talks to the database", () => {
  it("found the source files", () => {
    expect(Object.keys(SOURCES)).toContain(DB_MODULE);
    expect(Object.keys(SOURCES).length).toBeGreaterThan(10);
  });

  it("no file but src/db/client.ts imports pg, reads HYPERDRIVE or makes a client", () => {
    const offences = Object.entries(SOURCES)
      .filter(([file]) => file !== DB_MODULE)
      .flatMap(([file, text]) => RULES.filter(([, pattern]) => pattern.test(text)).map(([what]) => `${file.slice(3)} ${what}`));
    expect(offences).toEqual([]);
  });

  it("every tool that imports from src/db/client.ts takes only forTenant (and its types)", () => {
    const imports = Object.entries(SOURCES)
      .filter(([file]) => file.startsWith("../src/tools/") || file.startsWith("../src/sales/"))
      .flatMap(([file, text]) =>
        [...text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']\.\.\/db\/client["']/g)].map(([, names]) => [file, names!] as const),
      );
    const allowed = new Set(["forTenant", "type TenantQuery", "type CatalogQuery", "TenantQuery", "CatalogQuery"]);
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
