-- Per-company sales playbook (step 10, prompt 5).
--
-- One row per company: its monthly revenue target, its product terms and its
-- sign-off steps. The server renders this row into the company's own skill,
-- company-playbook (src/company/playbook.ts), served only to that company's
-- users through Skills over MCP. A company with no row has no playbook yet.
--
-- The text here is written by a company admin through update_company_playbook,
-- and a skill steers the model, so the text is kept as plain data:
--  * every entry is one line of at most 200 characters (checked by the tool);
--  * no backticks or control characters, so an entry can't close the data
--    block it is rendered into (checked here too, in case a script writes);
--  * at most 10 product terms and 8 sign-off steps.
--
-- Business data, so it follows the rules of every other business table
-- (migrations 0006 and 0007): org_id is the key, row-level security is enabled
-- AND forced with the tenant_isolation policy on app.tenant_id, and the
-- connector may read, insert and update, never delete or truncate.
--
-- This migration runs on every tenant database (npm run db:migrate:all), so an
-- enterprise company's playbook lives in its own database.

CREATE TABLE public.company_playbooks (
  org_id                 text           PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- In PKR; NULL means "no target set".
  monthly_revenue_target numeric(14, 2) CHECK (monthly_revenue_target IS NULL OR monthly_revenue_target >= 0),
  product_terms          text[]         NOT NULL DEFAULT '{}',
  sign_off_steps         text[]         NOT NULL DEFAULT '{}',
  updated_at             timestamptz    NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who last changed it (an ID, not a name or email).
  updated_by             text           NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  CONSTRAINT product_terms_shape CHECK (
    cardinality(product_terms) <= 10
    AND length(array_to_string(product_terms, '')) <= 2000
    AND array_to_string(product_terms, '') !~ '[`[:cntrl:]]'
  ),
  CONSTRAINT sign_off_steps_shape CHECK (
    cardinality(sign_off_steps) <= 8
    AND length(array_to_string(sign_off_steps, '')) <= 1600
    AND array_to_string(sign_off_steps, '') !~ '[`[:cntrl:]]'
  )
);

COMMENT ON TABLE public.company_playbooks IS
  'One row per company: monthly revenue target, product terms, sign-off steps. Rendered into the company-playbook skill as data.';

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbooks
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_playbooks TO mcp_connector;
REVOKE TRUNCATE ON public.company_playbooks FROM neondb_owner, mcp_connector;
