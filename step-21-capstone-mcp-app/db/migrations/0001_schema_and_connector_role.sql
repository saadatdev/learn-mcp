-- 0001: Mission Hours gets a schema of its own, and the Worker's least-privilege role.
--
-- Mission Hours is a new product, not the next version of the sales server, so
-- its tables live in their own Postgres schema, `missionhours`, with their own
-- migration history (missionhours.schema_migrations, kept by the runner in
-- scripts/lib/migrations.ts). Why a schema and not public:
--
--  * The step-21 Neon branches started as copies of step 20, whose public
--    schema holds the sales tables and public.schema_migrations (16 rows).
--    A separate schema lets this product start at migration 0001 without
--    dropping anything on those branches.
--  * The Worker's transactions set search_path to this schema only
--    (src/db/client.ts), so no query can reach a leftover public table by
--    accident, and the connector loses its old rights on them below.
--
-- Two roles, as in every step since 6:
--   neondb_owner   runs these migrations and the seed script. Owns the schema.
--   mcp_connector  the only role the Worker uses (through Hyperdrive): it may
--                  read the program, grant and budget tables and add a row to
--                  unanswered_questions. No schema changes, no UPDATE, DELETE
--                  or TRUNCATE, and no BYPASSRLS, so every policy applies to it.
--
-- The role is created in SQL on purpose: a role made in the Neon console joins
-- neon_superuser and gets BYPASSRLS. No password here (this file is committed):
-- `npm run db:connector -- dev|step` sets it from .env.neon, and the tests set a
-- fresh random one on every run.

CREATE SCHEMA IF NOT EXISTS missionhours;

COMMENT ON SCHEMA missionhours IS
  'Mission Hours: programs, classes, grants and budgets of small youth nonprofits. One company (nonprofit) per org_id, kept apart by row-level security.';

-- Roles belong to the Neon branch, not to a schema, so on the test branch the
-- role survives the wipe before each run: create it only if it is missing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    CREATE ROLE mcp_connector WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- Even if the role already existed (a branch copied from step 20), make sure it can't skip the policies.
ALTER ROLE mcp_connector WITH NOBYPASSRLS;

COMMENT ON ROLE mcp_connector IS
  'The Worker''s database role: reads Mission Hours tables, logs unanswered questions, no schema rights, no BYPASSRLS.';

-- Least privilege on a branch copied from step 20: the connector loses every
-- right it had on the old sales tables (public and staging schemas). Nothing
-- is dropped; the tables just stop being reachable from the Worker. On a fresh
-- database (the tests) these schemas have no tables and this changes nothing.
DO $$
DECLARE
  s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['public', 'staging'] LOOP
    IF EXISTS (SELECT FROM pg_namespace WHERE nspname = s) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM mcp_connector', s);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM mcp_connector', s);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM mcp_connector', s);
    END IF;
  END LOOP;
  IF EXISTS (SELECT FROM pg_namespace WHERE nspname = 'staging') THEN
    REVOKE USAGE ON SCHEMA staging FROM mcp_connector;
  END IF;
END
$$;

-- The connector may name objects in this schema (USAGE), never create them (CREATE).
GRANT USAGE ON SCHEMA missionhours TO mcp_connector;

-- Book lesson 19.10: a SECURITY DEFINER function runs with its owner's rights
-- (BYPASSRLS on Neon), so any function the connector could call might hand it
-- every company's rows. Postgres lets PUBLIC call new functions by default;
-- stop that for every function the owner creates from now on.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA missionhours REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
