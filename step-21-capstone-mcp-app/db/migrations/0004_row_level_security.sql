-- 0004: row-level security on every Mission Hours table, and the connector's grants.
--
-- A row is visible, and may be written, only if its org_id equals the company
-- set for the current transaction, which forTenant() (src/db/client.ts) sets
-- from the verified token with
--
--   SELECT set_config('app.tenant_id', <company>, true)   -- true: this transaction only
--
-- Every table gets, in the same words:
--   ENABLE ROW LEVEL SECURITY   the policies apply...
--   FORCE ROW LEVEL SECURITY    ...to the table's owner too
--   one policy, tenant_isolation, for ALL commands and every role (no TO clause):
--     USING      (org_id = current_setting('app.tenant_id', true))   which rows it can see
--     WITH CHECK (org_id = current_setting('app.tenant_id', true))   which rows it may write
-- With no company set, current_setting(..., true) is NULL or '', org_id never
-- is, so a query sees nothing and can write nothing: forgetting fails closed.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'org_settings', 'sites', 'programs', 'terms', 'classes',
    'class_enrolment', 'program_reach', 'demographic_counts',
    'funders', 'grants', 'grant_deadlines', 'grant_payments',
    'budget_lines', 'budget_actuals', 'unanswered_questions'
  ] LOOP
    EXECUTE format('ALTER TABLE missionhours.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE missionhours.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON missionhours.%I
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
    -- Row-level security doesn't apply to TRUNCATE, which empties a table for
    -- every company at once: neither role may run it.
    EXECUTE format('REVOKE TRUNCATE ON missionhours.%I FROM CURRENT_USER, mcp_connector', t);
  END LOOP;
END
$$;

-- v1 is READ-ONLY on program, grant and budget data (the client asked for no
-- writing back). The connector may read every table...
GRANT SELECT ON missionhours.org_settings, missionhours.sites, missionhours.programs, missionhours.terms,
                missionhours.classes, missionhours.class_enrolment, missionhours.program_reach,
                missionhours.demographic_counts, missionhours.funders, missionhours.grants,
                missionhours.grant_deadlines, missionhours.grant_payments, missionhours.budget_lines,
                missionhours.budget_actuals, missionhours.unanswered_questions
  TO mcp_connector;

-- ...and write exactly one thing: a new unanswered question (note_unanswered).
-- INSERT only: no UPDATE or DELETE, so the Worker can never change or erase one.
-- The identity column needs no sequence grant: GENERATED ... AS IDENTITY numbers
-- the row with the table owner's rights.
GRANT INSERT (org_id, asked_by, question, reason, topic) ON missionhours.unanswered_questions TO mcp_connector;

-- And the existing functions in the schema (none today) stay closed to PUBLIC.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA missionhours FROM PUBLIC;
