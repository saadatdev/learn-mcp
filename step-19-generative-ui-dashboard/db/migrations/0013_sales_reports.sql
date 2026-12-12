-- Step 13: year-end sales reports, built by a Cloudflare Workflow.
--
-- start_sales_report records one row here, then starts one instance of the
-- learn-mcp-step-13-sales-report Workflow whose instance ID IS report_id. The
-- Workflow reads the year's orders in pages, computes the totals, saves them
-- here (stage awaiting_approval), waits for an admin's approval and publishes.
-- get_report_status, approve_report and cancel_sales_report always find the
-- run through this row first, under row-level security, so a run ID from
-- another company (or a guessed one) leads nowhere: the Workflow instance is
-- only reached after the row says the run is the caller's company's.
--
-- Each Workflow step is retried on failure, so every write here is safe to
-- repeat: the key is (org_id, report_id), saving the report is an UPDATE of
-- that one row guarded by its stage, and publishing only moves a report that
-- is still awaiting approval. A retry can never make a second report.

CREATE TABLE public.reports (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The Workflow instance ID, chosen by start_sales_report (a random UUID).
  report_id   uuid        NOT NULL,
  -- The Better Auth user ID of the person who started the run (an ID, not a name).
  -- The Workflow re-checks THIS user's membership before each step.
  started_by  text        NOT NULL CHECK (started_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The calendar year the report covers (1 January to 31 December).
  year        integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  --   starting           recorded, the Workflow instance is starting
  --   reading            reading the year's orders, page by page
  --   awaiting_approval  the report is saved; the run waits for an admin's approval
  --   published          approved and published (approved_by says who)
  --   refused            stopped: someone lost the right to run, approve or publish it (reason says why)
  --   expired            no approval arrived in time
  --   cancelled          cancelled by the person who started it or an admin
  --   failed             stopped: a step kept failing, or the run couldn't start (reason says why)
  stage       text        NOT NULL DEFAULT 'starting'
                          CHECK (stage IN ('starting', 'reading', 'awaiting_approval', 'published',
                                           'refused', 'expired', 'cancelled', 'failed')),
  pages_read  integer     NOT NULL DEFAULT 0 CHECK (pages_read BETWEEN 0 AND 1000),
  orders_read integer     NOT NULL DEFAULT 0 CHECK (orders_read >= 0),
  -- The finished report: totals, the twelve months, top products and customers.
  -- Small by design (about 3 KB), so the status tool can return it whole.
  summary     jsonb       CHECK (summary IS NULL OR (jsonb_typeof(summary) = 'object' AND octet_length(summary::text) <= 20000)),
  -- The admin whose approval published it.
  approved_by text        CHECK (approved_by IS NULL OR approved_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  reason      text        CHECK (reason IS NULL OR length(reason) <= 500),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (org_id, report_id),
  -- A published report always has its numbers and its approver.
  CHECK (stage <> 'published' OR (summary IS NOT NULL AND approved_by IS NOT NULL))
);

COMMENT ON TABLE public.reports IS
  'Step 13: one row per year-end sales report run. Built by the learn-mcp-step-13-sales-report Workflow; report_id is its instance ID.';

-- get_report_status with no ID finds the newest run, a user's own or (admins) the company's.
CREATE INDEX reports_org_created ON public.reports (org_id, created_at DESC);

-- Row-level security, forced, the same policy as every business table.
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.reports
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector: read and add reports; change only a run's progress and
-- result, never its company, who started it or its year. No DELETE, no TRUNCATE.
GRANT SELECT, INSERT ON public.reports TO mcp_connector;
GRANT UPDATE (stage, pages_read, orders_read, summary, approved_by, reason, updated_at, finished_at) ON public.reports TO mcp_connector;
REVOKE TRUNCATE ON public.reports FROM neondb_owner, mcp_connector;
