-- Row-level security (book lessons 19.8 to 19.10).
--
-- Until now each company's rows were kept apart by the queries alone: every
-- one says "<alias>.org_id = $1". One query that forgets would leak. From here
-- the database enforces it too: a row is visible, and may be written, only if
-- its org_id equals the company set for the current transaction, which
-- forTenant() sets from the verified token with
--
--   SELECT set_config('app.tenant_id', <company>, true)   -- true: this transaction only
--
-- Every table that has an org_id column gets, in the same words:
--
--   ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;  -- the policies apply...
--   ALTER TABLE <t> FORCE ROW LEVEL SECURITY;   -- ...to the table's owner too
--   CREATE POLICY tenant_isolation ON <t>
--     USING      (org_id = current_setting('app.tenant_id', true))  -- which rows it can see (and update or delete)
--     WITH CHECK (org_id = current_setting('app.tenant_id', true)); -- which rows it may write
--
-- Choices, and why:
--  * One policy for ALL commands and, with no TO clause, for every role
--    (PUBLIC), not only mcp_connector: a policy written for one role protects
--    nothing against the next role someone adds.
--  * current_setting(..., true) returns NULL (or '' after an earlier
--    transaction-local setting ended) when no company is set. org_id is never
--    NULL or '' (the tables' CHECKs), so with no company a query sees no rows
--    and can write none. Forgetting the company fails closed.
--  * WITH CHECK is spelled out. Leaving it off would be safe too (Postgres
--    then checks new rows with USING), but WITH CHECK (true) would let a
--    company write rows into another's, and the data matrix test checks for it.
--  * FORCE makes the policies apply to the tables' owner as well. On Neon the
--    owner role (neondb_owner) also has BYPASSRLS, which skips policies
--    entirely, so in practice they restrict mcp_connector. The owner's scripts
--    (the seed, the anomalies demo) set the company anyway, so they would keep
--    working on a database where the owner didn't bypass.
--  * Row-level security doesn't apply to TRUNCATE, which empties a table
--    without looking at rows. Migration 0005 revoked it from both roles.
--
-- A later migration that writes business rows must set the company itself,
-- per company, the same way, or rely on the owner's BYPASSRLS knowingly.

DO $$
DECLARE
  t text;
BEGIN
  -- Every table with an org_id column, in the order the migrations made them.
  FOREACH t IN ARRAY ARRAY[
    'staging.flat_sales',
    'staging.sales_1nf',
    'staging.orders_2nf',
    'staging.products_2nf',
    'staging.order_lines_2nf',
    'public.categories',
    'public.customers',
    'public.products',
    'public.orders',
    'public.order_items'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END
$$;

-- Lesson 19.10's other ways around row-level security, closed for the future.
-- A SECURITY DEFINER function runs with its owner's rights (here: BYPASSRLS),
-- so any function the connector may call could hand it every company's rows.
-- Postgres lets everyone (PUBLIC) call new functions by default; this stops
-- that for functions the owner creates from now on, and for any already in
-- the two schemas (there are none today). Views and materialized views need no
-- change: tables and views are never granted to PUBLIC by default, and the
-- connector has no default privileges, so it can read only what 0005 granted.
-- test/rls.test.ts checks all three.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC;
