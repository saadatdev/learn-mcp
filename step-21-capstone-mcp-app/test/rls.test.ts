import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { ownerClient } from "./owner-db";

// Ways around row-level security that the policies themselves don't close
// (book lesson 19.10), checked in the catalog as the owner:
//  - a SECURITY DEFINER function runs with its owner's rights, and the owner
//    has BYPASSRLS on Neon, so one the connector may call can return every
//    company's rows;
//  - a view runs with its owner's rights too, unless it is security_invoker;
//  - a materialized view is a stored copy with no row-level security at all;
//  - TRUNCATE ignores row-level security (test/roles.test.ts: neither role has it).
// Each check also runs once against a planted object, inside a transaction
// that is rolled back, to show the check would see one.

const CONNECTOR = "mcp_connector";

/** Schemas the connector may use, other than Postgres's own. */
const REACHABLE = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND has_schema_privilege($1, n.oid, 'USAGE')`;

const DEFINER_FUNCTIONS_SQL = `
  SELECT p.oid::regprocedure::text AS name
    FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND ${REACHABLE} AND has_function_privilege($1, p.oid, 'EXECUTE')
   ORDER BY 1`;

const OWNER_RIGHTS_VIEWS_SQL = `
  SELECT c.oid::regclass::text AS name
    FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
   WHERE c.relkind = 'v' AND ${REACHABLE} AND has_table_privilege($1, c.oid, 'SELECT')
     AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(c.reloptions, '{}')) AS o(opt)
                      WHERE lower(o.opt) IN ('security_invoker=true', 'security_invoker=on', 'security_invoker=1', 'security_invoker=yes'))
   ORDER BY 1`;

const MATERIALIZED_VIEWS_SQL = `
  SELECT c.oid::regclass::text AS name
    FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
   WHERE c.relkind = 'm' AND ${REACHABLE} AND has_table_privilege($1, c.oid, 'SELECT')
   ORDER BY 1`;

async function findings(client: Client): Promise<Record<string, string[]>> {
  const names = async (sql: string) => (await client.query<{ name: string }>(sql, [CONNECTOR])).rows.map((r) => r.name);
  return {
    securityDefinerFunctions: await names(DEFINER_FUNCTIONS_SQL),
    viewsWithOwnerRights: await names(OWNER_RIGHTS_VIEWS_SQL),
    materializedViews: await names(MATERIALIZED_VIEWS_SQL),
  };
}

async function withOwner<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = await ownerClient();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

describe("no way around row-level security for the connector (lesson 19.10)", () => {
  it("can call no SECURITY DEFINER function, read no view that runs with its owner's rights, and no materialized view", async () => {
    expect(await withOwner(findings)).toEqual({ securityDefinerFunctions: [], viewsWithOwnerRights: [], materializedViews: [] });
  });

  it("would see each of them if someone added one (the check itself works)", async () => {
    const planted = await withOwner(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(`CREATE FUNCTION missionhours.planted_all_grants() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM missionhours.grants'`);
        await client.query(`GRANT EXECUTE ON FUNCTION missionhours.planted_all_grants() TO ${CONNECTOR}`);
        await client.query("CREATE VIEW missionhours.planted_view AS SELECT org_id, name FROM missionhours.grants");
        await client.query("CREATE VIEW missionhours.planted_safe_view WITH (security_invoker = true) AS SELECT org_id, name FROM missionhours.grants");
        await client.query("CREATE MATERIALIZED VIEW missionhours.planted_matview AS SELECT org_id, count(*) FROM missionhours.grants GROUP BY org_id");
        await client.query(`GRANT SELECT ON missionhours.planted_view, missionhours.planted_safe_view, missionhours.planted_matview TO ${CONNECTOR}`);
        return await findings(client);
      } finally {
        await client.query("ROLLBACK");
      }
    });
    expect(planted).toEqual({
      securityDefinerFunctions: ["missionhours.planted_all_grants()"],
      viewsWithOwnerRights: ["missionhours.planted_view"], // not planted_safe_view: security_invoker applies the caller's policies
      materializedViews: ["missionhours.planted_matview"],
    });
  });

  it("doesn't let the connector call a new function unless someone grants it (migration 0001's revokes and default privileges)", async () => {
    const callable = await withOwner(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(`CREATE FUNCTION missionhours.planted_new_function() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM missionhours.grants'`);
        const { rows } = await client.query<{ ok: boolean }>(
          "SELECT has_function_privilege($1, 'missionhours.planted_new_function()', 'EXECUTE') AS ok",
          [CONNECTOR],
        );
        return rows[0]!.ok;
      } finally {
        await client.query("ROLLBACK");
      }
    });
    expect(callable).toBe(false);
  });
});
