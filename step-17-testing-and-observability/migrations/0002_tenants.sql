-- 0002: the tenant registry (step 7, TENANCY.md section 2).
--
-- One row per company that does NOT use the default: which isolation tier it
-- is on and which database binding holds its data. The tenant module reads it
-- on every /mcp request, in the same query that re-checks membership, and the
-- tenant router opens that database. A company with no row is shared tier.
--
-- It lives here, beside Better Auth's organization table, because the router
-- needs it BEFORE it knows which business database to open (Neon calls this
-- the catalog, kept apart from the tenant databases). It holds no business data.
--
-- Rows are written by an operator (`npm run tenant:set-tier`), never by a
-- tool, so nothing the model sends can move a company to another database.

CREATE TABLE "tenant" (
  "org_id"           TEXT NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier"             TEXT NOT NULL CHECK ("tier" IN ('shared', 'enterprise')),
  -- The Hyperdrive binding name in wrangler.jsonc (HYPERDRIVE, HYPERDRIVE_ENTERPRISE, ...).
  "database_binding" TEXT NOT NULL CHECK ("database_binding" GLOB 'HYPERDRIVE*'),
  "created_at"       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Shared companies use the shared database; enterprise ones never do.
  CHECK (("tier" = 'shared') = ("database_binding" = 'HYPERDRIVE'))
);
