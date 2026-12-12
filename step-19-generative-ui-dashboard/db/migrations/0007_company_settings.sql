-- Per-company settings (step 7, prompt 5).
--
-- One row per company: its reporting currency, the month its fiscal year
-- starts, and the order total above which a sale counts as "large". A company
-- with no row uses the defaults below, so a new company needs no setup.
--
-- Business data, so it lives in Neon beside the sales tables, under the same
-- rules as every other business table (migration 0006):
--  * org_id is the key, so a company has at most one row and can't see or
--    write another's;
--  * row-level security is enabled AND forced, with the one tenant_isolation
--    policy on app.tenant_id;
--  * the connector may read, insert and update, never delete or truncate.
--
-- Reads are cached in Workers KV under org:<orgId>:settings
-- (src/tenant/cache.ts); update_company_settings writes here first and then
-- clears that entry, so Neon stays the source of truth.
--
-- This migration runs on every tenant database (npm run db:migrate:all), so an
-- enterprise company's settings live in its own database like the rest of its data.

CREATE TABLE public.company_settings (
  org_id            text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  currency          text        NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start smallint    NOT NULL DEFAULT 7 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold   numeric(14, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who last changed it (an ID, not a name or email).
  updated_by        text        NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$')
);

COMMENT ON TABLE public.company_settings IS
  'One row per company: currency, fiscal year start month, large-sale threshold. No row means the defaults.';

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: read, create the row, change it. No DELETE (a company
-- goes back to the defaults by setting them) and no TRUNCATE (which ignores
-- row-level security).
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO mcp_connector;
REVOKE TRUNCATE ON public.company_settings FROM neondb_owner, mcp_connector;
