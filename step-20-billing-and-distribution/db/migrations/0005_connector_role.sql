-- 0005: a least-privilege role for the Worker (book lessons 19.8 to 19.10).
--
-- Until now the Worker connected as neondb_owner, the role that owns every
-- table. On Neon that role belongs to neon_superuser and has BYPASSRLS, so the
-- row-level security policies step 6 adds would never apply to it. From here
-- on there are two roles:
--
--   neondb_owner   runs the migrations and the seed scripts. Owns the schema.
--   mcp_connector  the only role the Worker uses (through Hyperdrive). It can
--                  read the business tables and add orders, and nothing else:
--                  no schema changes, no UPDATE, DELETE or TRUNCATE, and no
--                  BYPASSRLS, so every policy applies to it.
--
-- The role is created here, in SQL, on purpose. A role made in the Neon
-- console or API joins neon_superuser and gets BYPASSRLS, which skips every
-- policy. A role made with CREATE ROLE gets only what this file gives it.
--
-- No password here: this file is committed and replayed on the test branch.
-- `npm run db:connector -- dev|step` sets it from .env.neon after migrating,
-- and the tests set a fresh random one on every run.

-- Roles belong to a Neon branch, not to a schema, so on the test branch the
-- role survives the schema wipe before each run: create it only if missing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    CREATE ROLE mcp_connector WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- Even if the role already existed, make sure it can't skip the policies.
ALTER ROLE mcp_connector WITH NOBYPASSRLS;

COMMENT ON ROLE mcp_connector IS
  'The Worker''s database role: reads business tables, inserts orders, no schema rights, no BYPASSRLS.';

-- Reach the two schemas the tools read. USAGE lets it name objects inside a
-- schema; it doesn't let it create anything there (that would be CREATE).
GRANT USAGE ON SCHEMA public, staging TO mcp_connector;

-- Read what the tools read: the 3NF tables, and the old flat table that
-- compare_designs puts beside them. Not the 1NF/2NF staging tables, which only
-- the migrations use, and not schema_migrations.
GRANT SELECT ON public.categories, public.customers, public.products, public.orders, public.order_items,
                staging.flat_sales
  TO mcp_connector;

-- Write only what create_order writes: a new order and its lines.
GRANT INSERT ON public.orders, public.order_items TO mcp_connector;

-- Row-level security does not apply to TRUNCATE, so it could empty a table for
-- every company at once. No role the server or scripts use may run it: the
-- connector was never granted it, and the owner gives up its own right here.
REVOKE TRUNCATE ON public.categories, public.customers, public.products, public.orders, public.order_items,
                   staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.products_2nf,
                   staging.order_lines_2nf
  FROM CURRENT_USER, mcp_connector;
